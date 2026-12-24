import { describe, it, expect, afterEach } from 'vitest';
import * as net from 'node:net';
import { deserializeKV, FESL_SUBSYSTEMS, FESL_TXN, THEATER_SUBSYSTEMS } from '@mohpa/shared';
import { FeslConnection } from '../src/network/connection.js';
import { FeslRouter } from '../src/fesl/router.js';
import { TheaterRouter } from '../src/theater/router.js';
import { LobbyManager } from '../src/theater/lobby-manager.js';
import { RedisSessionStore } from '../src/session/redis-session-store.js';
import { ApiClient } from '../src/api-client/api-client.js';
import { GpcmServer } from '../src/gamespy/gpcm-server.js';
import { PeerchatServer } from '../src/gamespy/peerchat-server.js';
import { saveGsPreauth } from '../src/gamespy/ticket-store.js';
import { redactSensitive } from '../src/utils/redact.js';

function readUntil(socket: net.Socket, marker: string, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.includes(marker)) {
        clearTimeout(timer);
        socket.off('data', onData);
        resolve(buf);
      }
    };
    socket.on('data', onData);
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('FESL & GameSpy Security Regression Suite', () => {
  let gpcm: GpcmServer | null = null;
  let peerchat: PeerchatServer | null = null;

  afterEach(async () => {
    await gpcm?.stop();
    gpcm = null;
    await peerchat?.stop();
    peerchat = null;
  });

  it('blocks prototype pollution and sparse-array OOM in deserializeKV', () => {
    const parsed = deserializeKV(
      '__proto__.polluted=yes\nconstructor.prototype.evil=1\nk.999999999=1\nsafe=ok\n'
    );
    expect(({} as any).polluted).toBeUndefined();
    expect(({} as any).evil).toBeUndefined();
    expect(parsed.safe).toBe('ok');
    expect(parsed.k).toBeUndefined();
  });

  it('blocks cross-account persona impersonation in acct.LoginPersona', async () => {
    const sessionStore = new RedisSessionStore('redis://127.0.0.1:19999');
    const apiClient = new ApiClient();
    apiClient.getPersonas = async (userId) =>
      String(userId) === '1' ? [{ personaId: 101, userId: 1, name: 'MyOwnSoldier', gameSlug: 'mohpa' }] : [];

    const router = new FeslRouter(sessionStore, apiClient);
    const sock = new net.Socket();
    sock.write = () => true;
    const conn = new FeslConnection({ id: 'sec_conn_1', socket: sock, serverPort: 18020, isTls: true });
    conn.attachSession({
      lkey: 'attacker_lkey_1234',
      userId: 1,
      username: 'Attacker',
      clientType: 'client',
      ip: '127.0.0.1',
      gameSlug: 'mohpa',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600000,
    });

    let res: any = null;
    router.once('handled', (_c, _req, payload) => {
      res = payload;
    });

    await router.handlePacket(conn, {
      subsystem: FESL_SUBSYSTEMS.ACCT,
      subtype: 1,
      packetLength: 40,
      payload: { TXN: FESL_TXN.LOGIN_PERSONA, name: 'VictimSoldier' },
    });

    expect(res.errorContainer).toBeDefined();
    expect(res.lkey).toBeUndefined();
    await sessionStore.close();
  });

  it('blocks unauthenticated/non-host Theater KICK and CGAM', async () => {
    const sessionStore = new RedisSessionStore('redis://127.0.0.1:19999');
    const apiClient = new ApiClient();
    const lobby = new LobbyManager(apiClient);
    const router = new TheaterRouter(sessionStore, apiClient, lobby);

    const makeConn = (id: string) => {
      const sock = new net.Socket();
      sock.write = () => true;
      return new FeslConnection({ id, socket: sock, serverPort: 18275, isTls: false });
    };

    const hostConn = makeConn('host_1');
    const attackerConn = makeConn('attacker_1');
    const victimConn = makeConn('victim_1');

    const game = await lobby.createGame({ name: 'Protected Server', port: 13200, hostConnection: hostConn });
    await lobby.enterGame(game.gid, victimConn, { pid: 555, name: 'Victim' });

    // Unauthenticated KICK rejected
    let unauthRes: any = null;
    router.once('handled', (_c, _req, payload) => (unauthRes = payload));
    await router.handlePacket(attackerConn, {
      subsystem: THEATER_SUBSYSTEMS.KICK,
      subtype: 1,
      packetLength: 30,
      payload: { TID: '1', GID: game.gid, PID: 555 },
    });
    expect(unauthRes.errorContainer).toBeDefined();
    expect(game.players.has(555)).toBe(true);

    // Authenticated non-host KICK rejected
    attackerConn.attachSession({
      lkey: 'atk_lkey_9999',
      userId: 2,
      personaId: 202,
      username: 'Attacker',
      personaName: 'Attacker',
      clientType: 'client',
      ip: '127.0.0.1',
      gameSlug: 'mohpa',
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600000,
    });
    let nonHostKick: any = null;
    router.once('handled', (_c, _req, payload) => (nonHostKick = payload));
    await router.handlePacket(attackerConn, {
      subsystem: THEATER_SUBSYSTEMS.KICK,
      subtype: 2,
      packetLength: 30,
      payload: { TID: '2', GID: game.gid, PID: 555 },
    });
    expect(nonHostKick.errorContainer).toBeDefined();
    expect(game.players.has(555)).toBe(true);

    // Client session cannot invoke CGAM
    let clientCgam: any = null;
    router.once('handled', (_c, _req, payload) => (clientCgam = payload));
    await router.handlePacket(attackerConn, {
      subsystem: THEATER_SUBSYSTEMS.CGAM,
      subtype: 3,
      packetLength: 30,
      payload: { TID: '3', NAME: 'Spoofed', IP: '127.0.0.1', PORT: 13200 },
    });
    expect(clientCgam.errorContainer).toBeDefined();

    await sessionStore.close();
  });

  it('rejects GPCM login when proof response is invalid or missing', async () => {
    const ticket = 'deadbeef00112233445566778899aabb';
    saveGsPreauth({
      ticket,
      challenge: 'real-partner-challenge-secret',
      lkey: 'secret-lkey-should-not-leak',
      userId: 'user-1',
      username: 'ValidUser',
    });

    const port = 44100 + Math.floor(Math.random() * 1000);
    gpcm = new GpcmServer();
    await gpcm.start('127.0.0.1', port);

    const client = net.connect({ host: '127.0.0.1', port });
    await readUntil(client, '\\final\\');
    client.write(`\\login\\\\authtoken\\${ticket}\\challenge\\cli123\\response\\00000000000000000000000000000000\\id\\1\\final\\`);
    const reply = await readUntil(client, '\\final\\');
    expect(reply).toContain('\\err\\260');
    expect(reply).not.toContain('secret-lkey-should-not-leak');
    client.destroy();
  });

  it('rejects Peerchat LOGINPREAUTH with invalid token', async () => {
    const port = 45100 + Math.floor(Math.random() * 1000);
    peerchat = new PeerchatServer();
    await peerchat.start('127.0.0.1', port);

    const client = net.connect({ host: '127.0.0.1', port });
    client.write('LOGINPREAUTH bogus-invalid-token\r\n');
    const reply = await readUntil(client, '\n');
    expect(reply).toContain('708');
    expect(reply).not.toContain('707');
    client.destroy();
  });

  it('redacts GameSpyPreAuth ticket & challenge, secretKey, and telemetryToken', () => {
    const preauth = redactSensitive({
      TXN: 'GameSpyPreAuth',
      ticket: 'secret-ticket-abc',
      challenge: 'secret-challenge-xyz',
    });
    expect(preauth.ticket).toBe('[REDACTED]');
    expect(preauth.challenge).toBe('[REDACTED]');

    const cgam = redactSensitive({
      SECRETKEY: 'CS-SRV-SECRET',
      telemetryToken: 'cs_telem_1234',
      NAME: 'PublicServer',
    });
    expect(cgam.SECRETKEY).toBe('[REDACTED]');
    expect(cgam.telemetryToken).toBe('[REDACTED]');
    expect(cgam.NAME).toBe('PublicServer');
  });
});

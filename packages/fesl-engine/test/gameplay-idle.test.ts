import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FeslEngineServer } from '../src/server.js';
import { saveGsPreauth } from '../src/gamespy/ticket-store.js';
import { gpClientResponse } from '../src/gamespy/gp-proof.js';
import { buildGstatsPersistReply } from '../src/gamespy/gstats-server.js';

const playerIp = '198.51.100.27';

// Node's native socket timers do not use Vitest's clock. Route just the idle
// deadline through the fake clock so a full match takes milliseconds.
function testSocket(ip = playerIp) {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: ip });
  const writes: string[] = [];
  socket.write = (data) => { writes.push(data.toString()); return true; };
  let timer: NodeJS.Timeout | undefined;
  socket.setTimeout = (ms) => {
    clearTimeout(timer);
    if (ms > 0) timer = setTimeout(() => socket.emit('timeout'), ms);
    return socket;
  };
  socket.once('close', () => clearTimeout(timer));
  return { socket, writes, send: (data: string | Buffer) => socket.emit('data', Buffer.from(data)) };
}

describe('MOHPA gameplay idle timeouts', () => {
  let engine: FeslEngineServer;

  beforeEach(async () => {
    vi.useFakeTimers();
    engine = new FeslEngineServer();
    await engine.tcpServer.start([]);
  });

  afterEach(async () => {
    await engine.stop();
    vi.useRealTimers();
  });

  function openConnection(port = 18020) {
    const { socket } = testSocket();
    engine.tcpServer['handleNewConnection'](socket, port, port === 18020);
    return engine.tcpServer.getConnections().at(-1)!;
  }

  function login(lkey: string) {
    const ticket = 'synthetic-ticket-' + lkey;
    const challenge = 'synthetic-challenge';
    saveGsPreauth({ ticket, challenge, userId: 27, username: 'TestPilot', lkey });
    const gp = testSocket();
    engine.gpcmServer['handleConnection'](gp.socket);
    const nonce = gp.writes[0].split('\\challenge\\')[1].split('\\')[0];
    const proof = gpClientResponse(challenge, ticket, 'client', nonce);
    gp.send('\\login\\\\authtoken\\' + ticket + '\\challenge\\client\\response\\' + proof + '\\final\\');
    expect(gp.writes[1]).toContain('\\lc\\2');
    gp.send('\\status\\1\\statstring\\Playing\\final\\');
    return gp;
  }

  function openChat(ip = playerIp) {
    const chat = testSocket(ip);
    engine.peerchatServer['handleConnection'](chat.socket);
    // The original client registers with USER/NICK, without LOGINPREAUTH.
    chat.send('USER TestPilot 0 * :TestPilot\r\nNICK TestPilot\r\n');
    expect(chat.writes[0]).toContain(' 001 ');
    return chat;
  }

  function openStats(ip = playerIp) {
    const stats = testSocket(ip);
    engine.gstatsServer['handleConnection'](stats.socket);
    stats.send(buildGstatsPersistReply('\\auth\\\\gamename\\mohpa\\response\\test\\id\\1'));
    expect(stats.writes).toHaveLength(2);
    return stats;
  }

  it('keeps quiet gameplay connections usable, then reaps them after presence ends', async () => {
    const stats = openStats(); // Stats can connect before the user logs in.
    const fesl = openConnection();
    const session = await engine.sessionStore.createSession({
      userId: 27, username: 'TestPilot', clientType: 'client', gameSlug: 'mohpa', ip: playerIp,
    });
    fesl.attachSession(session);
    const gp = login(session.lkey);
    const chat = openChat();
    const other = openConnection();
    other.attachSession({ ...session, lkey: 'different-session' });

    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect({
      presence: !gp.socket.destroyed, chat: !chat.socket.destroyed,
      stats: !stats.socket.destroyed, fesl: !!engine.tcpServer.getConnection(fesl.id),
      unrelated: !!engine.tcpServer.getConnection(other.id),
    }).toEqual({ presence: true, chat: true, stats: true, fesl: true, unrelated: false });

    gp.send('\\ka\\\\final\\');
    expect(gp.writes.at(-1)).toContain('\\ka\\');
    chat.send('PING :live\r\n');
    expect(chat.writes.at(-1)).toContain('PONG :live');
    gp.socket.destroy();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(chat.socket.destroyed).toBe(true);
    expect(stats.socket.destroyed).toBe(true);
    expect(engine.tcpServer.getConnectionCount()).toBe(0);
  });

  it('still drops incomplete handshakes and unrelated idle peers', async () => {
    login('online-session');
    const gp = testSocket();
    const chat = testSocket();
    const stats = testSocket();
    engine.gpcmServer['handleConnection'](gp.socket);
    engine.peerchatServerAlt['handleConnection'](chat.socket);
    engine.gstatsServer['handleConnection'](stats.socket);
    openConnection();
    const otherChat = openChat('203.0.113.8');
    const otherStats = openStats('203.0.113.8');
    await vi.advanceTimersByTimeAsync(150_000);
    for (const peer of [gp, chat, stats, otherChat, otherStats]) expect(peer.socket.destroyed).toBe(true);
    expect(engine.tcpServer.getConnectionCount()).toBe(0);
  });

  it('does not keep expired sessions or Theater alive through a matching presence login', async () => {
    const session = await engine.sessionStore.createSession({
      userId: 27, username: 'TestPilot', clientType: 'client', gameSlug: 'mohpa', ip: playerIp,
      ttlSecs: 180,
    });
    const fesl = openConnection();
    const theater = openConnection(18275);
    fesl.attachSession(session);
    theater.attachSession(session);
    login(session.lkey);
    await vi.advanceTimersByTimeAsync(150_000);
    expect(engine.tcpServer.getConnection(fesl.id)).toBe(fesl);
    expect(engine.tcpServer.getConnection(theater.id)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(engine.tcpServer.getConnectionCount()).toBe(0);
  });

  it('keeps chat behind a shared address until the last player logs out', async () => {
    const first = login('first-session');
    const second = login('second-session');
    const chat = openChat('::ffff:' + playerIp);
    first.send('\\logout\\\\final\\');
    await vi.advanceTimersByTimeAsync(150_000);
    expect(chat.socket.destroyed).toBe(false);
    second.send('\\logout\\\\final\\');
    await vi.advanceTimersByTimeAsync(150_000);
    expect(chat.socket.destroyed).toBe(true);
  });

  it('keeps a trusted dedicated stats connection between match updates', async () => {
    const stats = openStats('127.0.0.1');
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(stats.socket.destroyed).toBe(false);
  });
});

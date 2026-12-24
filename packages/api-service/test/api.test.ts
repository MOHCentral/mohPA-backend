import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { FastifyInstance } from 'fastify';
import { MemoryDbClient } from '@mohpa/db';
import { buildServer } from '../src/server.js';

describe('mohPA API Service Integration Tests', () => {
  let app: FastifyInstance;
  let db: MemoryDbClient;
  let authToken: string;
  let adminToken: string;
  let userId: string;
  let adminId: string;
  let personaId: string;
  let serverSecret: string;
  let serverId: string;

  beforeAll(async () => {
    db = new MemoryDbClient();
    app = await buildServer({
      db,
      jwtSecret: 'test-jwt-secret-12345',
      internalApiKey: 'test-internal-key-67890'
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Health & Root', () => {
    it('GET /health returns OK', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.status).toBe('OK');
    });

    it('GET / returns API metadata', async () => {
      const res = await app.inject({ method: 'GET', url: '/' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.name).toBe('mohPA API Service');
    });
  });

  describe('Auth Routes (/api/v1/auth)', () => {
    it('POST /api/v1/auth/register creates user and returns JWT', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          username: 'TestCommander',
          email: 'commander@mohpa.net',
          password: 'SecretPassword123',
          countryCode: 'US',
          dob: '1990-01-01'
        }
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.token).toBeDefined();
      expect(body.user.username).toBe('TestCommander');
      authToken = body.token;
      userId = body.user.id;
    });

    it('POST /api/v1/auth/login authenticates user', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: {
          identifier: 'commander@mohpa.net',
          password: 'SecretPassword123'
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.token).toBeDefined();
    });

    it('GET /api/v1/auth/me returns profile and entitlements', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${authToken}` }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.user.username).toBe('TestCommander');
    });

    it('PUT /api/v1/auth/me updates demographic details', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${authToken}` },
        payload: { countryCode: 'DE' }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.user.countryCode).toBe('DE');
    });
  });

  describe('Personas Routes (/api/v1/personas)', () => {
    it('POST /api/v1/personas creates a persona for game', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/personas',
        headers: { authorization: `Bearer ${authToken}` },
        payload: {
          gameSlug: 'mohpa',
          name: 'Col_Voss'
        }
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.persona.name).toBe('Col_Voss');
      expect(body.persona.gameSlug).toBe('mohpa');
      personaId = body.persona.id;
    });

    it('GET /api/v1/personas lists user personas with stats', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/personas',
        headers: { authorization: `Bearer ${authToken}` }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.personas.length).toBeGreaterThan(0);
      expect(body.personas[0].name).toBe('Col_Voss');
    });

    it('GET /api/v1/personas/:id/stats gets persona stats', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/personas/${personaId}/stats`
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.persona.id).toBe(personaId);
      expect(body.stats).toBeDefined();
    });
  });

  describe('Entitlements Routes (/api/v1/entitlements)', () => {
    it('POST /api/v1/entitlements/grant grants game license', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/entitlements/grant',
        headers: { authorization: `Bearer ${authToken}` },
        payload: { gameSlug: 'mohpa' }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.entitlement.gameSlug).toBe('mohpa');
    });

    it('GET /api/v1/entitlements lists user entitlements', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/entitlements',
        headers: { authorization: `Bearer ${authToken}` }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.entitlements.length).toBeGreaterThan(0);
    });
  });

  describe('Servers Routes (/api/v1/servers)', () => {
    it('POST /api/v1/servers/register rejects unauthenticated callers and allows internal/admin', async () => {
      const unauthRes = await app.inject({
        method: 'POST',
        url: '/api/v1/servers/register',
        payload: {
          name: 'Unauthorized Server',
          gameSlug: 'mohpa',
          ipAddress: '10.0.0.1',
          port: 13200,
          maxPlayers: 64
        }
      });
      expect(unauthRes.statusCode).toBe(401);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/servers/register',
        headers: { 'x-internal-key': 'test-internal-key-67890' },
        payload: {
          name: 'Pacific Theater Official Server',
          gameSlug: 'mohpa',
          ipAddress: '10.0.0.1',
          port: 13200,
          maxPlayers: 64
        }
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.server.id).toBeDefined();
      expect(body.secretKey).toBeDefined();
      serverSecret = body.secretKey;
      serverId = body.server.id;
    });

    it('POST /api/v1/servers/heartbeat updates server status', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/servers/heartbeat',
        headers: { 'x-server-secret': serverSecret },
        payload: {
          currentPlayers: 48,
          mapName: 'Henderson Airfield',
          gameMode: 'Invader'
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });

    it('GET /api/v1/servers lists online servers', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/servers?game_slug=mohpa'
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.servers.length).toBeGreaterThan(0);
      expect(body.servers[0].mapName).toBe('Henderson Airfield');
      expect(body.servers[0].secretKey).toBeUndefined();
    });

    it('GET /api/v1/servers/:id returns server detail', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/servers/${serverId}`
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.server.name).toBe('Pacific Theater Official Server');
      expect(body.server.secretKey).toBeUndefined();
    });
  });

  describe('Stats Routes (/api/v1/stats)', () => {
    it('GET /api/v1/stats/leaderboard/:game_slug returns leaderboard including registered users', async () => {
      // Register a second user who has not created a persona yet
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          username: 'RecruitPlayer',
          email: 'recruit@mohpa.net',
          password: 'Password123!',
          countryCode: 'CA',
          dob: '1998-08-08'
        }
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/stats/leaderboard/mohpa?sort=score'
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.gameSlug).toBe('mohpa');
      expect(Array.isArray(body.leaderboard)).toBe(true);
      expect(body.leaderboard.some((p: any) => p.name === 'RecruitPlayer')).toBe(true);
      expect(body.leaderboard.some((p: any) => p.name === 'Col_Voss')).toBe(true);
    });

    it('GET /api/v1/stats/players/:name resolves player stats', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/stats/players/Col_Voss?game_slug=mohpa'
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.persona.name).toBe('Col_Voss');
    });

    it('GET /api/v1/stats/players/:name resolves registered user even without explicit persona', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/stats/players/RecruitPlayer?game_slug=mohpa'
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.persona.name).toBe('RecruitPlayer');
      expect(body.stats.score).toBe(0);
    });
  });

  describe('Internal IPC Routes (/internal)', () => {
    it('POST /internal/auth/validate validates user credentials', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/auth/validate',
        headers: { 'x-internal-key': 'test-internal-key-67890' },
        payload: {
          identifier: 'TestCommander',
          password: 'SecretPassword123',
          gameSlug: 'mohpa'
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.valid).toBe(true);
      expect(body.user.username).toBe('TestCommander');
      expect(body.personas.length).toBeGreaterThan(0);
    });

    it('GET /internal/personas/list returns user personas', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/internal/personas/list?userId=${userId}&gameSlug=mohpa`,
        headers: { 'x-internal-key': 'test-internal-key-67890' }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.personas).toHaveLength(1);
    });

    it('POST /internal/stats/report ingests match telemetry', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/stats/report',
        headers: { 'x-internal-key': 'test-internal-key-67890' },
        payload: {
          personaId,
          score: 2500,
          kills: 18,
          deaths: 4,
          wins: 1,
          timePlayedSeconds: 900,
          match: {
            serverId,
            gameSlug: 'mohpa',
            mapName: 'Henderson Airfield',
            gameMode: 'Invader',
            durationSeconds: 900,
            winnerTeam: 1
          }
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.updatedStats.score).toBe(2500);
      expect(body.recordedMatch.mapName).toBe('Henderson Airfield');
    });

    it('records a snapshot once and adds a second match', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/personas',
        headers: { authorization: `Bearer ${authToken}` },
        payload: { gameSlug: 'mohpa', name: 'Sgt_Irons' }
      });
      expect(created.statusCode).toBe(201);
      const soldierId = JSON.parse(created.body).persona.id;
      const headers = { 'x-internal-key': 'test-internal-key-67890' };
      const payload = {
        statsMatchKey: 'mohpa:1:2',
        match: {
          gameSlug: 'mohpa',
          mapName: 'unknown',
          gameMode: 'Invader',
          durationSeconds: 60,
          details: { players: [{ name: 'Sgt_Irons' }, { name: 'GhostSoldier' }] }
        },
        players: [{
          personaId: soldierId,
          kills: 3,
          deaths: 0,
          score: 0,
          timePlayedSeconds: 60,
          customStats: { totalNumKills: 3, totalPlayTime_Invader: 60 }
        }]
      };

      const first = await app.inject({ method: 'POST', url: '/internal/stats/report', headers, payload });
      const again = await app.inject({ method: 'POST', url: '/internal/stats/report', headers, payload });
      const second = await app.inject({
        method: 'POST',
        url: '/internal/stats/report',
        headers,
        payload: { ...payload, statsMatchKey: 'mohpa:1:3', players: [{ ...payload.players[0], kills: 4, customStats: { totalNumKills: 4, totalPlayTime_Invader: 10 } }] }
      });

      expect(first.statusCode).toBe(200);
      expect(JSON.parse(again.body).duplicate).toBe(true);
      expect(second.statusCode).toBe(200);
      const statsRes = await app.inject({ method: 'GET', url: `/api/v1/personas/${soldierId}/stats` });
      const stats = JSON.parse(statsRes.body).stats;
      expect(stats.kills).toBe(7);
      expect(stats.customStats.totalNumKills).toBe(7);
      expect(stats.customStats.totalPlayTime_Invader).toBe(70);

      const missing = await app.inject({
        method: 'GET',
        url: '/internal/personas/lookup?name=GhostSoldier&gameSlug=mohpa',
        headers
      });
      expect(missing.statusCode).toBe(404);

      const profile = await app.inject({
        method: 'POST',
        url: '/internal/personas/gs-profile',
        headers,
        payload: { name: 'Sgt_Irons', gameSlug: 'mohpa', gsProfileId: 4242 }
      });
      expect(JSON.parse(profile.body).stored).toBe(true);
      const byPid = await app.inject({
        method: 'GET',
        url: '/internal/personas/lookup?gsProfileId=4242&gameSlug=mohpa',
        headers
      });
      const lookedUp = JSON.parse(byPid.body);
      expect(lookedUp.name).toBe('Sgt_Irons');
      expect(lookedUp.stats.kills).toBe(7);
    });

    it('GET /internal/servers/lookup finds server by secretKey or IP/Port', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/internal/servers/lookup?secretKey=${serverSecret}`,
        headers: { 'x-internal-key': 'test-internal-key-67890' }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.server.id).toBe(serverId);
    });

    it('POST /internal/events/packet ingests live inspector packet event', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/internal/events/packet',
        headers: { 'x-internal-key': 'test-internal-key-67890' },
        payload: {
          protocol: 'FESL',
          direction: 'INCOMING',
          clientIp: '127.0.0.1',
          clientPort: 54321,
          subsystemOrCommand: 'fsys',
          subtypeOrTxn: 'Hello',
          length: 45,
          payload: { TXN: 'Hello', clientType: 'client' }
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.received).toBe(true);
    });
  });

  describe('Admin Routes (/api/v1/admin)', () => {
    beforeAll(async () => {
      // Create admin user
      const adminUser = await db.query(
        `INSERT INTO users (username, email, password_hash, is_admin)
         VALUES ('RootAdmin', 'admin@mohpa.net', 'hash', TRUE)
         RETURNING *`
      );
      adminId = adminUser.rows[0].id;

      adminToken = app.jwt.sign({
        id: adminId,
        username: 'RootAdmin',
        email: 'admin@mohpa.net',
        isAdmin: true
      });
    });

    it('GET /api/v1/admin/sessions returns active sessions & inspector stats', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/sessions',
        headers: { authorization: `Bearer ${adminToken}` }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.inspector).toBeDefined();
    });

    it('POST /api/v1/admin/bans bans a user and logs audit', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/bans',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          userId,
          reason: 'Cheating violation'
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });

    it('DELETE /api/v1/admin/bans/:id unbans user', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/bans/${userId}`,
        headers: { authorization: `Bearer ${adminToken}` }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });

    it('POST /api/v1/admin/kick dispatches kick command', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/kick',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: {
          userId,
          reason: 'AFK timeout'
        }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
    });

    it('GET /api/v1/admin/audit-logs returns recorded actions', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/audit-logs',
        headers: { authorization: `Bearer ${adminToken}` }
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.logs.length).toBeGreaterThan(0);
    });
  });
});

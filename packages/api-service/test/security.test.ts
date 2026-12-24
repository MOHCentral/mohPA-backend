import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { FastifyInstance } from 'fastify';
import { MemoryDbClient } from '@mohpa/db';
import { isDisallowedQueryIp, isExpectedQueryReplySource } from '@mohpa/shared';
import { buildServer } from '../src/server.js';

describe('API Service Security Regression Suite', () => {
  let app: FastifyInstance;
  let db: MemoryDbClient;
  const INTERNAL_KEY = 'sec-test-internal-key-99999';
  const JWT_SECRET = 'sec-test-jwt-secret-99999';

  let userToken: string;
  let userId: string;
  let adminToken: string;
  let adminId: string;

  beforeAll(async () => {
    db = new MemoryDbClient();
    app = await buildServer({
      db,
      jwtSecret: JWT_SECRET,
      internalApiKey: INTERNAL_KEY,
    });
    await app.ready();

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        username: 'SecPlayer',
        email: 'secplayer@mohpa.net',
        password: 'UniquePassword123!',
        countryCode: 'US',
        dob: '1995-05-05',
      },
    });
    expect(reg.statusCode).toBe(201);
    const regBody = JSON.parse(reg.body);
    userToken = regBody.token;
    userId = regBody.user.id;

    const adminRow = await db.query(
      `INSERT INTO users (username, email, password_hash, is_admin)
       VALUES ('SecAdmin', 'secadmin@mohpa.net', '$2a$10$abcdefghijklmnopqrstuv', TRUE)
       RETURNING *`
    );
    adminId = adminRow.rows[0].id;
    adminToken = app.jwt.sign({
      id: adminId,
      username: 'SecAdmin',
      email: 'secadmin@mohpa.net',
      isAdmin: true,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects unauthenticated and non-admin POST /api/v1/servers/register', async () => {
    const anon = await app.inject({
      method: 'POST',
      url: '/api/v1/servers/register',
      payload: { name: 'Fake', gameSlug: 'mohpa', ipAddress: '127.0.0.1', port: 13200 },
    });
    expect(anon.statusCode).toBe(401);

    const regular = await app.inject({
      method: 'POST',
      url: '/api/v1/servers/register',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { name: 'Fake', gameSlug: 'mohpa', ipAddress: '127.0.0.1', port: 13200 },
    });
    expect(regular.statusCode).toBe(403);
  });

  it('prevents heartbeat from tampering career persona_stats or causing prototype DoS via details.region', async () => {
    const pRes = await app.inject({
      method: 'POST',
      url: '/api/v1/personas',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { gameSlug: 'mohpa', name: 'VictimSoldier' },
    });
    expect(pRes.statusCode).toBe(201);
    const personaId = JSON.parse(pRes.body).persona.id;

    const srvRes = await app.inject({
      method: 'POST',
      url: '/api/v1/servers/register',
      headers: { 'x-internal-key': INTERNAL_KEY },
      payload: {
        name: 'Verified Test Server',
        gameSlug: 'mohpa',
        ipAddress: '127.0.0.1',
        port: 13299,
        skipQuery: true,
      },
    });
    expect(srvRes.statusCode).toBe(201);
    const { secretKey } = JSON.parse(srvRes.body);

    const hbRes = await app.inject({
      method: 'POST',
      url: '/api/v1/servers/heartbeat',
      headers: { 'x-server-secret': secretKey },
      payload: {
        currentPlayers: 1,
        details: {
          region: 'constructor',
          players: [{ name: 'VictimSoldier', score: 999999, kills: 999999, deaths: 999999 }],
        },
      },
    });
    expect(hbRes.statusCode).toBe(200);

    // Public server list must not 500 on details.region = "constructor"
    const listRes = await app.inject({ method: 'GET', url: '/api/v1/servers' });
    expect(listRes.statusCode).toBe(200);

    // Career persona_stats must remain untouched (0)
    const statsRes = await app.inject({ method: 'GET', url: `/api/v1/personas/${personaId}/stats` });
    expect(statsRes.statusCode).toBe(200);
    expect(JSON.parse(statsRes.body).stats.kills).toBe(0);
  });

  it('handles prototype property sort parameter safely in GET /api/v1/stats/leaderboard/mohpa', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/stats/leaderboard/mohpa?sort=constructor',
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects unknown gameSlug on persona creation (prevents persona quota bypass)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/personas',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { gameSlug: 'fake-slug-bypass', name: 'QuotaCheater' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('prevents mass assignment and passwordHash leak on PUT /internal/users/:id', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/internal/users/${userId}`,
      headers: { 'x-internal-key': INTERNAL_KEY },
      payload: {
        countryCode: 'NL',
        isAdmin: true,
        isBanned: true,
        passwordHash: 'overwritten-hash',
      },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.countryCode).toBe('NL');
    expect(body.isAdmin).toBe(false);
    expect(body.isBanned).toBe(false);
    expect(body.passwordHash).toBeUndefined();
  });

  it('immediately revokes access for banned users and does not leak ban status before password verification', async () => {
    await app.userRepo.setBanned(userId, true);

    // Existing valid JWT must be rejected immediately
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${userToken}` },
    });
    expect(meRes.statusCode).toBe(403);

    // Wrong password for banned user must return 401 (not 403)
    const wrongPassLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'SecPlayer', password: 'WrongPassword!' },
    });
    expect(wrongPassLogin.statusCode).toBe(401);

    // Overlong password (>72 bytes) rejected on registration
    const longPass = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        username: 'LongPassUser',
        email: 'long@mohpa.net',
        password: 'A'.repeat(80),
      },
    });
    expect(longPass.statusCode).toBe(400);

    await app.userRepo.setBanned(userId, false);
  });

  it('issues single-use WS tickets only to live admins and immediately blocks demoted admins', async () => {
    const userTicket = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/ws-ticket',
      headers: { authorization: `Bearer ${userToken}` },
    });
    expect(userTicket.statusCode).toBe(403);

    const adminTicket = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/ws-ticket',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminTicket.statusCode).toBe(200);
    expect(JSON.parse(adminTicket.body).ticket).toMatch(/^[0-9a-f]{48}$/);

    // Demote admin in DB; old adminToken must immediately fail
    await app.userRepo.update(adminId, { isAdmin: false });
    const demotedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/admin/sessions',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(demotedRes.statusCode).toBe(403);
    await app.userRepo.update(adminId, { isAdmin: true });
  });

  it('blocks expanded IPv4-mapped IPv6 loopback/private addresses in SSRF validator', () => {
    expect(isDisallowedQueryIp('127.0.0.1')).toBe(true);
    expect(isDisallowedQueryIp('::ffff:127.0.0.1')).toBe(true);
    expect(isDisallowedQueryIp('0:0:0:0:0:ffff:127.0.0.1')).toBe(true);
    expect(isDisallowedQueryIp('::ffff:7f00:1')).toBe(true);
    expect(isDisallowedQueryIp('169.254.169.254')).toBe(true);
    expect(isDisallowedQueryIp('178.105.150.25')).toBe(false);
  });

  it('allows Docker bridge gateway UDP replies only for co-located PUBLIC_IP targets', () => {
    expect(isExpectedQueryReplySource('185.203.133.2', '185.203.133.2', ['178.105.150.25'])).toBe(true);
    expect(isExpectedQueryReplySource('185.203.133.2', '172.18.0.1', ['178.105.150.25'])).toBe(false);
    expect(isExpectedQueryReplySource('185.203.133.2', '1.2.3.4', ['178.105.150.25'])).toBe(false);
    expect(isExpectedQueryReplySource('178.105.150.25', '172.18.0.1', ['178.105.150.25'])).toBe(true);
    expect(isExpectedQueryReplySource('178.105.150.25', '1.2.3.4', ['178.105.150.25'])).toBe(false);
  });
});

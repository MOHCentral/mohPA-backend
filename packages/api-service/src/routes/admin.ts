/**
 * mohPA Admin & Moderation REST Routes (/api/v1/admin)
 */

import { FastifyPluginAsync } from 'fastify';
import { getGameConfig, resolveServerGeoAsync } from '@mohpa/shared';
import crypto from 'crypto';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function clampInt(value: unknown, defaultVal: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return defaultVal;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

export const adminRoutes: FastifyPluginAsync = async (fastify) => {
  // Enforce admin authentication across all admin routes
  fastify.addHook('preHandler', fastify.authenticateAdmin);

  // Issue a short-lived single-use ticket for authenticating /ws/inspector without JWTs in URLs
  fastify.post('/ws-ticket', async (request, reply) => {
    const actorId = String((request.user as any).id);
    const ticket = fastify.issueInspectorTicket(actorId);
    return reply.send({ ticket, expiresInSeconds: 30 });
  });

  // Active Sessions & Inspector stats
  fastify.get('/sessions', async (request, reply) => {
    const inspectorStats = fastify.inspectorHub.getStats();
    const onlineServers = await fastify.serverRepo.listServers({ isOnline: true });

    return reply.send({
      inspector: inspectorStats,
      onlineServersCount: onlineServers.length,
      onlineServers: onlineServers.map(({ secretKey: _secretKey, ...server }) => server),
    });
  });

  // Issue Ban
  fastify.post('/bans', async (request, reply) => {
    const actorId = (request.user as any).id;
    const { userId, reason } = request.body as any || {};

    if (!isValidUuid(userId)) {
      return reply.code(400).send({ error: 'A valid UUID userId is required' });
    }

    const user = await fastify.userRepo.findById(userId);
    if (!user) {
      return reply.code(404).send({ error: 'User not found' });
    }

    await fastify.userRepo.setBanned(userId, true);
    await fastify.statsRepo.logAudit({
      actorId,
      action: 'BAN_USER',
      targetType: 'USER',
      targetId: userId,
      details: { reason: reason || 'Banned by administrator', username: user.username }
    });

    return reply.send({
      success: true,
      message: `User ${user.username} has been banned`,
      userId
    });
  });

  // Revoke Ban
  fastify.delete('/bans/:id', async (request, reply) => {
    const actorId = (request.user as any).id;
    const { id } = request.params as any;
    if (!isValidUuid(id)) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }

    const user = await fastify.userRepo.findById(id);
    if (!user) {
      return reply.code(404).send({ error: 'User not found' });
    }

    await fastify.userRepo.setBanned(id, false);
    await fastify.statsRepo.logAudit({
      actorId,
      action: 'UNBAN_USER',
      targetType: 'USER',
      targetId: id,
      details: { username: user.username }
    });

    return reply.send({
      success: true,
      message: `User ${user.username} has been unbanned`,
      userId: id
    });
  });

  // Disconnect / Kick Player
  fastify.post('/kick', async (request, reply) => {
    const actorId = (request.user as any).id;
    const { userId, personaId, reason } = request.body as any || {};

    if (!userId && !personaId) {
      return reply.code(400).send({ error: 'userId or personaId is required' });
    }
    if (userId && !isValidUuid(userId)) {
      return reply.code(400).send({ error: 'Invalid userId' });
    }
    if (personaId && !isValidUuid(personaId)) {
      return reply.code(400).send({ error: 'Invalid personaId' });
    }

    // Broadcast kick event on inspector WebSocket
    fastify.inspectorHub.broadcastPacket({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      protocol: 'THEATER',
      direction: 'OUTGOING',
      clientIp: '127.0.0.1',
      clientPort: 0,
      subsystemOrCommand: 'KICK',
      subtypeOrTxn: 'ADMIN_KICK',
      length: 0,
      payload: { userId, personaId, reason: reason || 'Kicked by administrator' }
    });

    await fastify.statsRepo.logAudit({
      actorId,
      action: 'KICK_PLAYER',
      targetType: userId ? 'USER' : 'PERSONA',
      targetId: userId || personaId,
      details: { reason: reason || 'Kicked by administrator' }
    });

    return reply.send({
      success: true,
      message: 'Kick command dispatched'
    });
  });

  // Create / Generate Server Authentication Key
  fastify.post('/server-keys', async (request, reply) => {
    const actorId = (request.user as any).id;
    const { serverName, gameSlug, ipAddress, port, isRanked, maxPlayers } = request.body as any || {};

    if (!serverName || !gameSlug || !ipAddress || !port) {
      return reply.code(400).send({ error: 'serverName, gameSlug, ipAddress, and port are required' });
    }

    const config = getGameConfig(String(gameSlug));
    if (!config) {
      return reply.code(400).send({ error: `Unknown game slug: ${gameSlug}` });
    }

    const numericPort = Number(port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      return reply.code(400).send({ error: 'port must be an integer between 1 and 65535' });
    }

    const secretKey = `CS-SRV-${crypto.randomBytes(16).toString('hex').toUpperCase()}`;
    const geo = await resolveServerGeoAsync({ ipAddress: String(ipAddress).trim() });

    const server = await fastify.serverRepo.register({
      name: String(serverName).trim().slice(0, 128),
      gameSlug: config.slug,
      ipAddress: String(ipAddress).trim(),
      port: numericPort,
      secretKey,
      isRanked: isRanked !== undefined ? Boolean(isRanked) : true,
      maxPlayers: clampInt(maxPlayers, 64, 1, 128),
      region: geo.region,
      country: geo.country,
      countryCode: geo.countryCode,
      city: geo.city,
    });

    await fastify.statsRepo.logAudit({
      actorId,
      action: 'CREATE_SERVER_KEY',
      targetType: 'SERVER',
      targetId: server.id,
      details: { serverName, gameSlug, ipAddress, port }
    });

    const { secretKey: _issuedSecret, ...publicServer } = server;
    return reply.code(201).send({
      server: publicServer,
      secretKey
    });
  });

  // Get Audit Logs
  fastify.get('/audit-logs', async (request, reply) => {
    const query = request.query as any || {};
    const limit = clampInt(query.limit, 50, 1, 200);
    const offset = clampInt(query.offset, 0, 0, 100000);

    const logs = await fastify.statsRepo.getAuditLogs(limit, offset);
    return reply.send({ logs, count: logs.length });
  });
};

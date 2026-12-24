/**
 * mohPA Game Servers REST Routes (/api/v1/servers)
 */

import * as dns from 'node:dns';
import * as net from 'node:net';
import { FastifyPluginAsync } from 'fastify';
import { getGameConfig, queryGameServer, resolveServerGeoAsync, ServerHistoryRange } from '@mohpa/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function clampInt(value: unknown, defaultVal: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return defaultVal;
  return Math.min(Math.max(Math.trunc(num), min), max);
}

function isDisallowedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice(7);
    return net.isIPv4(mapped) ? isDisallowedIp(mapped) : true;
  }
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(normalized)) {
    if (
      normalized === '::' ||
      normalized === '::1' ||
      normalized.startsWith('0:0:0:0:0:0:0:0') ||
      normalized.startsWith('0:0:0:0:0:0:0:1') ||
      normalized.includes('::ffff:')
    ) {
      return true;
    }
    const firstGroup = parseInt(normalized.split(':')[0] || '0', 16);
    if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

async function validatePublicHost(host: string): Promise<boolean> {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) return false;
  if (net.isIP(trimmed)) {
    return !isDisallowedIp(trimmed);
  }
  try {
    const addrs = await dns.promises.lookup(trimmed, { all: true });
    if (!addrs || addrs.length === 0) return false;
    return addrs.every((entry) => !isDisallowedIp(entry.address));
  } catch {
    return false;
  }
}

function toPublicServer<T extends { secretKey?: string }>(server: T): Omit<T, 'secretKey'> {
  const { secretKey: _secretKey, ...rest } = server;
  return rest;
}

export const serverRoutes: FastifyPluginAsync = async (fastify) => {
  // Public server browser list
  fastify.get('/', async (request, reply) => {
    const query = request.query as any || {};

    const filter = {
      gameSlug: query.game_slug || query.gameSlug,
      isOnline: query.is_online !== undefined ? query.is_online === 'true' || query.is_online === true : true,
      isRanked: query.is_ranked !== undefined ? query.is_ranked === 'true' || query.is_ranked === true : undefined,
      mapName: query.map_name || query.mapName,
      search: query.search || query.q,
      limit: clampInt(query.limit, 50, 1, 100),
      offset: clampInt(query.offset, 0, 0, 100000)
    };

    const rawServers = await fastify.serverRepo.listServers(filter);
    const servers = await Promise.all(
      rawServers.map(async (srv) => {
        const geo = await resolveServerGeoAsync({
          ipAddress: srv.ipAddress,
          region: srv.region || srv.details?.region,
          countryCode: srv.countryCode || srv.details?.countryCode,
          country: srv.country || srv.details?.country,
          city: srv.city || srv.details?.city,
        });
        const ping = srv.ping ?? srv.details?.ping ?? geo.estimatedPing;
        const tickRate = srv.tickRate ?? srv.details?.tickRate ?? (srv.details?.rules?.sv_fps ? Number(srv.details.rules.sv_fps) : 30);
        return toPublicServer({
          ...srv,
          region: geo.region,
          countryCode: geo.countryCode,
          country: geo.country,
          city: geo.city,
          ping,
          tickRate,
          details: {
            ...(srv.details || {}),
            region: geo.region,
            countryCode: geo.countryCode,
            country: geo.country,
            ...(geo.city ? { city: geo.city } : {}),
          },
        });
      })
    );

    return reply.send({
      servers,
      count: servers.length,
      limit: filter.limit,
      offset: filter.offset
    });
  });

  // Get server details with live scoreboard & metadata (supports ?refresh=true)
  fastify.get('/:id', async (request, reply) => {
    const { id } = request.params as any;
    if (!isValidUuid(id)) {
      return reply.code(400).send({ error: 'Invalid server ID' });
    }
    const query = (request.query as any) || {};
    let server = await fastify.serverRepo.findById(id);
    if (!server) {
      return reply.code(404).send({ error: 'Server not found' });
    }

    // Optional on-demand refresh via UDP query probe
    if (query.refresh === 'true') {
      const queryResult = await queryGameServer({
        host: server.ipAddress,
        port: server.port,
        queryPort: server.queryPort || undefined,
        gameSlug: server.gameSlug,
        timeoutMs: 1500,
      });

      if (queryResult.online) {
        const geo = await resolveServerGeoAsync({
          ipAddress: server.ipAddress,
          region: server.region || server.details?.region,
          countryCode: server.countryCode || server.details?.countryCode,
          country: server.country || server.details?.country,
          city: server.city || server.details?.city,
        });
        const tickRate = Number(
          queryResult.rules?.sv_fps ||
          queryResult.rules?.tickrate ||
          queryResult.rules?.fps ||
          server.tickRate ||
          server.details?.tickRate ||
          30
        );
        await fastify.serverRepo.updateServerQuery(server.id, {
          isOnline: true,
          name: queryResult.name || server.name,
          mapName: queryResult.mapName || server.mapName,
          gameMode: queryResult.gameMode || server.gameMode,
          currentPlayers: queryResult.currentPlayers,
          maxPlayers: queryResult.maxPlayers || server.maxPlayers,
          details: {
            ...(server.details || {}),
            players: queryResult.players,
            rules: queryResult.rules,
            ping: queryResult.ping,
            tickRate,
            region: geo.region,
            countryCode: geo.countryCode,
            country: geo.country,
            ...(geo.city ? { city: geo.city } : {}),
            queryProtocol: queryResult.protocol,
            queryPort: queryResult.queryPort,
            lastQueried: new Date().toISOString(),
          },
        });
        server = (await fastify.serverRepo.findById(id)) || server;
      }
    }

    const geo = await resolveServerGeoAsync({
      ipAddress: server.ipAddress,
      region: server.region || server.details?.region,
      countryCode: server.countryCode || server.details?.countryCode,
      country: server.country || server.details?.country,
      city: server.city || server.details?.city,
    });
    const enrichedServer = toPublicServer({
      ...server,
      region: geo.region,
      countryCode: geo.countryCode,
      country: geo.country,
      city: geo.city,
      ping: server.ping ?? server.details?.ping ?? geo.estimatedPing,
      tickRate: server.tickRate ?? server.details?.tickRate ?? (server.details?.rules?.sv_fps ? Number(server.details.rules.sv_fps) : 30),
      details: {
        ...(server.details || {}),
        region: geo.region,
        countryCode: geo.countryCode,
        country: geo.country,
        ...(geo.city ? { city: geo.city } : {}),
      },
    });

    return reply.send({
      server: enrichedServer,
      scoreboard: server.details?.players || [],
      rules: server.details?.rules || {}
    });
  });

  // Get advanced server history stats & charts (24h, 7d, 30d)
  fastify.get('/:id/history', async (request, reply) => {
    const { id } = request.params as any;
    if (!isValidUuid(id)) {
      return reply.code(400).send({ error: 'Invalid server ID' });
    }
    const query = (request.query as any) || {};
    const rangeParam = query.range || query.timeframe || '24h';
    const validRanges: ServerHistoryRange[] = ['24h', '7d', '30d'];
    const range: ServerHistoryRange = validRanges.includes(rangeParam) ? rangeParam : '24h';

    const server = await fastify.serverRepo.findById(id);
    if (!server) {
      return reply.code(404).send({ error: 'Server not found' });
    }

    if (query.seed === 'true') {
      let canSeed = process.env.NODE_ENV !== 'production' || fastify.isInternalRequest(request);
      if (!canSeed) {
        try {
          await request.jwtVerify();
          canSeed = Boolean((request.user as any)?.isAdmin);
        } catch {
          canSeed = false;
        }
      }
      if (canSeed) {
        await fastify.serverHistoryRepo.seedSampleHistory(id, range === '30d' ? 30 : range === '7d' ? 7 : 2);
      }
    }

    const history = await fastify.serverHistoryRepo.getServerHistory(id, range);
    if (!history) {
      return reply.code(404).send({ error: 'Server not found' });
    }

    const historyGeo = await resolveServerGeoAsync({
      ipAddress: history.server.ipAddress,
      region: history.server.region || history.server.details?.region,
      countryCode: history.server.countryCode || history.server.details?.countryCode,
      country: history.server.country || history.server.details?.country,
      city: history.server.city || history.server.details?.city,
    });

    return reply.send({
      ...history,
      server: toPublicServer({
        ...history.server,
        region: historyGeo.region,
        countryCode: historyGeo.countryCode,
        country: historyGeo.country,
        city: historyGeo.city,
      }),
    });
  });

  // On-demand UDP query probe for a specific server
  fastify.post('/:id/query', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { id } = request.params as any;
    if (!isValidUuid(id)) {
      return reply.code(400).send({ error: 'Invalid server ID' });
    }
    const { queryTimeoutMs } = (request.body as any) || {};

    const server = await fastify.serverRepo.findById(id);
    if (!server) {
      return reply.code(404).send({ error: 'Server not found' });
    }

    const queryResult = await queryGameServer({
      host: server.ipAddress,
      port: server.port,
      queryPort: server.queryPort || undefined,
      gameSlug: server.gameSlug,
      timeoutMs: clampInt(queryTimeoutMs, 2000, 100, 3000),
    });

    if (queryResult.online) {
      const geo = await resolveServerGeoAsync({
        ipAddress: server.ipAddress,
        region: server.region || server.details?.region,
        countryCode: server.countryCode || server.details?.countryCode,
        country: server.country || server.details?.country,
        city: server.city || server.details?.city,
      });
      const tickRate = Number(
        queryResult.rules?.sv_fps ||
        queryResult.rules?.tickrate ||
        queryResult.rules?.fps ||
        server.tickRate ||
        server.details?.tickRate ||
        30
      );
      const updatedDetails = {
        ...(server.details || {}),
        players: queryResult.players,
        rules: queryResult.rules,
        ping: queryResult.ping,
        tickRate,
        region: geo.region,
        countryCode: geo.countryCode,
        country: geo.country,
        ...(geo.city ? { city: geo.city } : {}),
        queryProtocol: queryResult.protocol,
        queryPort: queryResult.queryPort,
        lastQueried: new Date().toISOString(),
      };

      await fastify.serverRepo.updateServerQuery(server.id, {
        isOnline: true,
        name: queryResult.name || server.name,
        mapName: queryResult.mapName || server.mapName,
        gameMode: queryResult.gameMode || server.gameMode,
        currentPlayers: queryResult.currentPlayers,
        maxPlayers: queryResult.maxPlayers || server.maxPlayers,
        details: updatedDetails,
      });

      if (fastify.serverHistoryRepo) {
        await fastify.serverHistoryRepo.recordSnapshot(server.id, {
          playerCount: queryResult.currentPlayers,
          maxPlayers: queryResult.maxPlayers || server.maxPlayers,
          isOnline: true,
          mapName: queryResult.mapName || server.mapName,
          gameMode: queryResult.gameMode || server.gameMode,
        });
        if (queryResult.players && queryResult.players.length > 0) {
          await fastify.serverHistoryRepo.recordPlayerSessions(server.id, queryResult.players, 30);
        }
      }

      const updatedServer = await fastify.serverRepo.findById(id);
      return reply.send({
        success: true,
        online: true,
        server: updatedServer ? toPublicServer(updatedServer) : updatedServer,
        scoreboard: queryResult.players,
        rules: queryResult.rules,
        ping: queryResult.ping,
      });
    } else {
      await fastify.serverRepo.updateServerQuery(server.id, {
        isOnline: false,
        details: {
          ...(server.details || {}),
          queryError: queryResult.error || 'Server did not respond to UDP query probe',
          lastQueried: new Date().toISOString(),
        },
      });

      const updatedServer = await fastify.serverRepo.findById(id);
      return reply.send({
        success: false,
        online: false,
        error: queryResult.error || 'Server is offline or unreachable',
        server: updatedServer ? toPublicServer(updatedServer) : updatedServer,
      });
    }
  });

  // Register dedicated server (actively queries the server via UDP)
  fastify.post('/register', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const isInternal = fastify.isInternalRequest(request);
    const {
      name,
      gameSlug,
      ipAddress,
      port,
      queryPort,
      isRanked,
      maxPlayers,
      skipQuery,
      queryTimeoutMs,
      mapName: bodyMapName,
      gameMode: bodyGameMode,
      currentPlayers: bodyPlayers,
      region: bodyRegion,
      country: bodyCountry,
      countryCode: bodyCountryCode,
      city: bodyCity,
      ping: bodyPing,
      tickRate: bodyTickRate,
      details: bodyDetails,
    } = request.body as any || {};

    if (!name || !gameSlug || !ipAddress || !port) {
      return reply.code(400).send({ error: 'name, gameSlug, ipAddress, and port are required' });
    }

    const config = getGameConfig(gameSlug);
    if (!config) {
      return reply.code(400).send({ error: `Unknown game slug: ${gameSlug}` });
    }

    const targetIp = String(ipAddress).trim();
    const targetPort = Number(port);
    const targetQueryPort = queryPort ? Number(queryPort) : 0;

    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      return reply.code(400).send({ error: 'port must be an integer between 1 and 65535' });
    }
    if (!Number.isInteger(targetQueryPort) || targetQueryPort < 0 || targetQueryPort > 65535) {
      return reply.code(400).send({ error: 'queryPort must be an integer between 0 and 65535' });
    }

    const isProd = process.env.NODE_ENV === 'production';
    const effectiveSkipQuery = isInternal || !isProd ? Boolean(skipQuery) : false;

    if (!isInternal && isProd) {
      const allowedHost = await validatePublicHost(targetIp);
      if (!allowedHost) {
        return reply.code(400).send({ error: 'Invalid or disallowed server IP address' });
      }
    }

    const existing = await fastify.serverRepo.findByIpAndPort(targetIp, targetPort);
    if (existing && !isInternal) {
      return reply.code(409).send({
        error: 'Server is already registered',
        server: toPublicServer(existing),
      });
    }

    let queried = false;
    let serverName = String(name).trim();
    let mapName = '';
    let gameMode = '';
    let currentPlayers = 0;
    let resolvedMaxPlayers = maxPlayers ? Number(maxPlayers) : 64;
    let isOnline = false;
    let serverDetails: Record<string, any> = { ...(bodyDetails || {}) };

    if (!effectiveSkipQuery) {
      const queryResult = await queryGameServer({
        host: targetIp,
        port: targetPort,
        queryPort: targetQueryPort || undefined,
        gameSlug: config.slug,
        timeoutMs: clampInt(queryTimeoutMs, 1500, 100, 3000),
      });

      if (queryResult.online) {
        queried = true;
        isOnline = true;
        if (queryResult.name) {
          serverName = queryResult.name;
        }
        if (queryResult.mapName) {
          mapName = queryResult.mapName;
        }
        if (queryResult.gameMode) {
          gameMode = queryResult.gameMode;
        }
        currentPlayers = queryResult.currentPlayers || 0;
        if (queryResult.maxPlayers) {
          resolvedMaxPlayers = queryResult.maxPlayers;
        }
        serverDetails = {
          ...serverDetails,
          players: queryResult.players || [],
          rules: queryResult.rules || {},
          ping: queryResult.ping,
          queryProtocol: queryResult.protocol,
          queryPort: queryResult.queryPort,
          lastQueried: new Date().toISOString(),
        };
      } else {
        // Server did not answer query: enrolled as offline
        isOnline = false;
        serverDetails = {
          ...serverDetails,
          queryError: queryResult.error || 'Server did not respond to UDP query probe',
          lastQueried: new Date().toISOString(),
        };
      }
    } else {
      isOnline = true;
      if (bodyMapName) mapName = String(bodyMapName);
      if (bodyGameMode) gameMode = String(bodyGameMode);
      if (bodyPlayers !== undefined) currentPlayers = Number(bodyPlayers);
    }

    const geo = await resolveServerGeoAsync({
      ipAddress: targetIp,
      region: bodyRegion || serverDetails.region,
      countryCode: bodyCountryCode || serverDetails.countryCode,
      country: bodyCountry || serverDetails.country,
      city: bodyCity || serverDetails.city,
    });
    const region = geo.region;
    const countryCode = geo.countryCode;
    const country = geo.country;
    const city = geo.city;
    const tickRate = Number(
      bodyTickRate ||
      serverDetails.tickRate ||
      serverDetails.rules?.sv_fps ||
      serverDetails.rules?.tickrate ||
      serverDetails.rules?.fps ||
      30
    );
    const ping = bodyPing !== undefined ? Number(bodyPing) : serverDetails.ping;

    serverDetails.region = region;
    serverDetails.countryCode = countryCode;
    serverDetails.country = country;
    if (city) serverDetails.city = city;
    serverDetails.tickRate = tickRate;
    if (ping !== undefined) serverDetails.ping = ping;

    const server = await fastify.serverRepo.register({
      name: serverName,
      gameSlug: config.slug,
      ipAddress: targetIp,
      port: targetPort,
      queryPort: targetQueryPort,
      isRanked: isRanked !== undefined ? Boolean(isRanked) : true,
      isOnline,
      maxPlayers: resolvedMaxPlayers,
      currentPlayers,
      mapName,
      gameMode,
      region,
      country,
      countryCode,
      city,
      ping,
      tickRate,
      details: serverDetails,
    });

    return reply.code(201).send({
      server: toPublicServer(server),
      secretKey: server.secretKey,
      queried,
    });
  });

  // Dedicated server heartbeat update
  fastify.post('/heartbeat', async (request, reply) => {
    const secretKeyHeader = request.headers['x-server-secret'] as string;
    const body = request.body as any || {};
    const secretKey = secretKeyHeader || body.secretKey;

    if (!secretKey) {
      return reply.code(401).send({ error: 'Server secret key is required (X-Server-Secret header or secretKey in body)' });
    }

    const server = await fastify.serverRepo.findBySecretKey(secretKey);
    if (!server) {
      return reply.code(404).send({ error: 'Server not found or invalid secret key' });
    }

    const metadata: any = {};
    if (body.name) metadata.name = body.name;
    if (body.currentPlayers !== undefined) metadata.currentPlayers = Number(body.currentPlayers);
    if (body.maxPlayers !== undefined) metadata.maxPlayers = Number(body.maxPlayers);
    if (body.mapName) metadata.mapName = body.mapName;
    if (body.gameMode) metadata.gameMode = body.gameMode;
    if (body.subState) metadata.subState = body.subState;
    if (body.details) metadata.details = body.details;

    await fastify.serverRepo.updateHeartbeat(server.id, metadata);

    if (fastify.serverHistoryRepo) {
      await fastify.serverHistoryRepo.recordSnapshot(server.id, {
        playerCount: metadata.currentPlayers !== undefined ? Number(metadata.currentPlayers) : (server.currentPlayers || 0),
        maxPlayers: metadata.maxPlayers !== undefined ? Number(metadata.maxPlayers) : (server.maxPlayers || 64),
        isOnline: true,
        mapName: metadata.mapName || server.mapName || '',
        gameMode: metadata.gameMode || server.gameMode || '',
      });
      if (metadata.details?.players && Array.isArray(metadata.details.players)) {
        await fastify.serverHistoryRepo.recordPlayerSessions(server.id, metadata.details.players, 30);
      }
    }

    return reply.send({
      success: true,
      serverId: server.id,
      timestamp: new Date().toISOString()
    });
  });
};

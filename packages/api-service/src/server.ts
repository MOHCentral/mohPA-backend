/**
 * mohPA Fastify Server Setup
 */

import * as crypto from 'node:crypto';
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import dotenv from 'dotenv';

import {
  DbClient,
  UserRepository,
  PersonaRepository,
  EntitlementRepository,
  GameServerRepository,
  StatsRepository,
  ServerHistoryRepository,
  getDbClient
} from '@mohpa/db';

import { authRoutes } from './routes/auth.js';
import { personaRoutes } from './routes/personas.js';
import { entitlementRoutes } from './routes/entitlements.js';
import { serverRoutes } from './routes/servers.js';
import { statsRoutes } from './routes/stats.js';
import { adminRoutes } from './routes/admin.js';
import { internalRoutes } from './routes/internal.js';
import { newsRoutes } from './routes/news.js';
import { InspectorHub, getInspectorHub } from './websocket/inspector.js';

dotenv.config();

declare module 'fastify' {
  interface FastifyInstance {
    db: DbClient;
    userRepo: UserRepository;
    personaRepo: PersonaRepository;
    entitlementRepo: EntitlementRepository;
    serverRepo: GameServerRepository;
    statsRepo: StatsRepository;
    serverHistoryRepo: ServerHistoryRepository;
    inspectorHub: InspectorHub;
    turnstileSecret: string;
    turnstileRequired: boolean;
    issueInspectorTicket: (userId: string) => string;
    isInternalRequest: (request: FastifyRequest) => boolean;
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authenticateAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authenticateInternal: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export interface ServerOptions {
  db?: DbClient;
  jwtSecret?: string;
  internalApiKey?: string;
  turnstileSecret?: string;
  turnstileRequired?: boolean;
  logger?: boolean;
}

function safeEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_TICKETS = 500;

export async function buildServer(options: ServerOptions = {}): Promise<FastifyInstance> {
  const trustProxyHops = Number.isInteger(Number(process.env.TRUST_PROXY_HOPS)) && Number(process.env.TRUST_PROXY_HOPS) >= 0
    ? Number(process.env.TRUST_PROXY_HOPS)
    : 1;
  const server = Fastify({
    logger: options.logger
      ? {
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers["x-internal-key"]',
              'req.headers["x-internal-api-key"]',
              'req.headers["x-server-secret"]',
            ],
            censor: '[REDACTED]',
          },
        }
      : false,
    trustProxy: (_address: string, hop: number) => hop <= trustProxyHops,
    bodyLimit: 256 * 1024,
  });

  const isProd = process.env.NODE_ENV === 'production';
  const isTest = process.env.NODE_ENV === 'test';

  server.setErrorHandler((error, _request, reply) => {
    const errObj = error as { statusCode?: number; message?: string };
    const statusCode = typeof errObj?.statusCode === 'number' ? errObj.statusCode : 500;
    const message = typeof errObj?.message === 'string' ? errObj.message : 'Request error';
    if (statusCode >= 500) {
      server.log.error(error);
      return reply.code(statusCode).send({
        error: isProd ? 'Internal server error' : message || 'Internal server error',
      });
    }
    return reply.code(statusCode).send({
      error: message,
    });
  });
  const dbClient = options.db || (await getDbClient());

  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET || (isTest ? 'test-jwt-secret' : undefined);
  if (!jwtSecret) {
    throw new Error('JWT_SECRET must be set in environment variables');
  }

  const internalApiKey = options.internalApiKey || process.env.INTERNAL_API_KEY || (isTest ? 'test-internal-api-key' : undefined);
  if (!internalApiKey) {
    throw new Error('INTERNAL_API_KEY must be set in environment variables');
  }
  const turnstileSecret =
    options.turnstileSecret !== undefined
      ? options.turnstileSecret
      : process.env.NODE_ENV === 'test'
        ? ''
        : process.env.TURNSTILE_SECRET_KEY || '';
  const turnstileRequired =
    options.turnstileRequired !== undefined
      ? options.turnstileRequired
      : process.env.NODE_ENV === 'production';
  const inspectorHub = getInspectorHub();

  // Instantiate Repositories
  const userRepo = new UserRepository(dbClient);
  const personaRepo = new PersonaRepository(dbClient);
  const entitlementRepo = new EntitlementRepository(dbClient);
  const serverRepo = new GameServerRepository(dbClient);
  const statsRepo = new StatsRepository(dbClient);
  const serverHistoryRepo = new ServerHistoryRepository(dbClient);

  // Decorate server instance
  server.decorate('db', dbClient);
  server.decorate('userRepo', userRepo);
  server.decorate('personaRepo', personaRepo);
  server.decorate('entitlementRepo', entitlementRepo);
  server.decorate('serverRepo', serverRepo);
  server.decorate('statsRepo', statsRepo);
  server.decorate('serverHistoryRepo', serverHistoryRepo);
  server.decorate('inspectorHub', inspectorHub);
  server.decorate('turnstileSecret', turnstileSecret);
  server.decorate('turnstileRequired', turnstileRequired);

  const extraCorsOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Register Core Plugins
  await server.register(cors, {
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
        return;
      }
      if (/^https:\/\/([a-z0-9-]+\.)?mohpa\.net$/i.test(origin) || extraCorsOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      if (!isProd && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
  });

  await server.register(jwt, {
    secret: jwtSecret
  });

  await server.register(rateLimit, {
    max: 1000,
    timeWindow: '1 minute'
  });

  await server.register(websocket, {
    options: {
      maxPayload: 64 * 1024,
    },
  });

  const wsTickets = new Map<string, { userId: string; expiresAt: number }>();

  const issueInspectorTicket = (userId: string): string => {
    const now = Date.now();
    for (const [key, entry] of wsTickets.entries()) {
      if (now >= entry.expiresAt) {
        wsTickets.delete(key);
      }
    }
    if (wsTickets.size >= MAX_WS_TICKETS) {
      const oldest = wsTickets.keys().next().value;
      if (oldest) wsTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    wsTickets.set(ticket, { userId, expiresAt: now + WS_TICKET_TTL_MS });
    return ticket;
  };

  const consumeInspectorTicket = (ticket: string): string | null => {
    const entry = wsTickets.get(ticket);
    if (!entry) return null;
    wsTickets.delete(ticket);
    if (Date.now() >= entry.expiresAt) return null;
    return entry.userId;
  };

  server.decorate('issueInspectorTicket', issueInspectorTicket);

  const isInternalRequest = (request: FastifyRequest): boolean => {
    const rawKey = request.headers['x-internal-key'] || request.headers['x-internal-api-key'];
    const key = typeof rawKey === 'string' ? rawKey : '';
    return Boolean(key) && safeEqual(key, internalApiKey);
  };

  // Authentication Decorators (enforce live DB ban and role checks on every request)
  server.decorate('isInternalRequest', isInternalRequest);

  server.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ error: 'Unauthorized: Invalid or missing token' });
    }
    const tokenUser = request.user as any;
    if (!tokenUser?.id) {
      return reply.code(401).send({ error: 'Unauthorized: Invalid token payload' });
    }
    const liveUser = await userRepo.findById(String(tokenUser.id));
    if (!liveUser) {
      return reply.code(401).send({ error: 'Unauthorized: Account no longer exists' });
    }
    if (liveUser.isBanned) {
      return reply.code(403).send({ error: 'Forbidden: This account has been suspended' });
    }
    request.user = {
      ...tokenUser,
      id: liveUser.id,
      username: liveUser.username,
      email: liveUser.email,
      isAdmin: liveUser.isAdmin,
    };
  });

  server.decorate('authenticateAdmin', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await request.jwtVerify();
    } catch {
      return reply.code(401).send({ error: 'Unauthorized: Invalid or missing token' });
    }
    const tokenUser = request.user as any;
    if (!tokenUser?.id) {
      return reply.code(401).send({ error: 'Unauthorized: Invalid token payload' });
    }
    const liveUser = await userRepo.findById(String(tokenUser.id));
    if (!liveUser) {
      return reply.code(401).send({ error: 'Unauthorized: Account no longer exists' });
    }
    if (liveUser.isBanned) {
      return reply.code(403).send({ error: 'Forbidden: This account has been suspended' });
    }
    if (!liveUser.isAdmin) {
      return reply.code(403).send({ error: 'Forbidden: Admin privileges required' });
    }
    request.user = {
      ...tokenUser,
      id: liveUser.id,
      username: liveUser.username,
      email: liveUser.email,
      isAdmin: liveUser.isAdmin,
    };
  });

  server.decorate('authenticateInternal', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isInternalRequest(request)) {
      return reply.code(403).send({ error: 'Forbidden: Invalid internal API key' });
    }
  });

  // Health and System Check
  server.get('/health', async (_request, reply) => {
    let dbConnected = false;
    try {
      await dbClient.query('SELECT 1');
      dbConnected = true;
    } catch {
      dbConnected = false;
    }
    return reply.code(dbConnected ? 200 : 503).send({
      status: dbConnected ? 'OK' : 'DEGRADED',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      dbConnected,
    });
  });

  server.get('/', async () => {
    return {
      name: 'mohPA API Service',
      version: '1.0.0',
      docs: '/api/v1',
      endpoints: {
        auth: '/api/v1/auth',
        personas: '/api/v1/personas',
        entitlements: '/api/v1/entitlements',
        servers: '/api/v1/servers',
        stats: '/api/v1/stats',
        admin: '/api/v1/admin',
        inspectorWs: '/ws/inspector'
      }
    };
  });

  // Register REST Routes
  await server.register(authRoutes, { prefix: '/api/v1/auth' });
  await server.register(personaRoutes, { prefix: '/api/v1/personas' });
  await server.register(entitlementRoutes, { prefix: '/api/v1/entitlements' });
  await server.register(serverRoutes, { prefix: '/api/v1/servers' });
  await server.register(statsRoutes, { prefix: '/api/v1/stats' });
  await server.register(adminRoutes, { prefix: '/api/v1/admin' });
  await server.register(internalRoutes, { prefix: '/internal' });
  await server.register(newsRoutes);

  // Register WebSocket Inspector Route (internal key, Bearer admin JWT, or short-lived single-use ticket)
  server.get('/ws/inspector', { websocket: true }, async (socket, req) => {
    if (!isInternalRequest(req)) {
      const authHeader = req.headers.authorization;
      const queryTicket = (req.query as Record<string, unknown> | undefined)?.ticket;

      let verifiedUserId: string | null = null;

      if (typeof queryTicket === 'string' && queryTicket.trim()) {
        verifiedUserId = consumeInspectorTicket(queryTicket.trim());
        if (!verifiedUserId) {
          socket.close(1008, 'Unauthorized');
          return;
        }
      } else if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const bearerToken = authHeader.slice(7).trim();
        if (!bearerToken) {
          socket.close(1008, 'Unauthorized');
          return;
        }
        try {
          const payload = server.jwt.verify(bearerToken) as { id?: string; isAdmin?: boolean };
          if (!payload?.id || !payload?.isAdmin) {
            socket.close(1008, 'Forbidden');
            return;
          }
          verifiedUserId = String(payload.id);
        } catch {
          socket.close(1008, 'Unauthorized');
          return;
        }
      } else {
        socket.close(1008, 'Unauthorized');
        return;
      }

      const liveUser = await userRepo.findById(verifiedUserId);
      if (!liveUser || liveUser.isBanned || !liveUser.isAdmin) {
        socket.close(1008, 'Forbidden');
        return;
      }
    }

    inspectorHub.handleConnection(socket);
  });

  return server;
}

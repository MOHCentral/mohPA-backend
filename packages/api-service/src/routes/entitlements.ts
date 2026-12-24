/**
 * mohPA Entitlements & CD Keys REST Routes (/api/v1/entitlements)
 */

import { FastifyPluginAsync } from 'fastify';
import { getGameConfig } from '@mohpa/shared';

export const entitlementRoutes: FastifyPluginAsync = async (fastify) => {
  // Claim a CD Key
  fastify.post('/claim', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const userId = (request.user as any).id;
    const { cdKey, gameSlug } = request.body as any || {};

    if (!cdKey || typeof cdKey !== 'string') {
      return reply.code(400).send({ error: 'cdKey is required' });
    }

    let resolvedSlug: string | undefined;
    if (gameSlug) {
      const config = getGameConfig(String(gameSlug));
      if (!config) {
        return reply.code(400).send({ error: `Unknown game slug: ${gameSlug}` });
      }
      resolvedSlug = config.slug;
    }

    try {
      const entitlement = await fastify.entitlementRepo.claimKey(userId, cdKey, resolvedSlug);
      if (!entitlement) {
        return reply.code(400).send({ error: 'Invalid or unavailable CD key' });
      }
      return reply.send({ success: true, entitlement });
    } catch (err: any) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // List current user's entitlements
  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const userId = (request.user as any).id;
    const entitlements = await fastify.entitlementRepo.findByUserId(userId);
    return reply.send({ entitlements });
  });

  // Grant game license to self (restricted to admins in production)
  fastify.post('/grant', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const reqUser = request.user as any;
    if (process.env.NODE_ENV === 'production' && !reqUser?.isAdmin) {
      return reply.code(403).send({ error: 'Forbidden: Self-granting entitlements is disabled in production' });
    }
    const userId = reqUser.id;
    const { gameSlug } = request.body as any || {};

    if (!gameSlug || typeof gameSlug !== 'string') {
      return reply.code(400).send({ error: 'gameSlug is required' });
    }

    const config = getGameConfig(gameSlug);
    if (!config) {
      return reply.code(400).send({ error: `Unknown game slug: ${gameSlug}` });
    }

    const entitlement = await fastify.entitlementRepo.grantUserGame(userId, config.slug);
    return reply.send({ success: true, entitlement });
  });
};

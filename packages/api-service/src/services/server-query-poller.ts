/**
 * mohPA Dedicated Server UDP Query Poller
 * Periodically polls registered dedicated servers to keep maps, player counts,
 * scoreboards, and online status in sync with authentic game server binaries.
 */

import { GameServerRepository, ServerHistoryRepository } from '@mohpa/db';
import { queryGameServer, resolveServerGeoAsync } from '@mohpa/shared';

export class ServerQueryPoller {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private intervalMs: number;

  constructor(
    private serverRepo: GameServerRepository,
    private historyRepo?: ServerHistoryRepository,
    intervalMs = 30000
  ) {
    this.intervalMs = intervalMs;
  }

  /**
   * Starts periodic polling of registered servers.
   */
  public start(): void {
    if (this.isRunning) return;
    this.isRunning = true;

    // Schedule next run
    this.timer = setInterval(() => {
      this.pollAllServers().catch((err) => {
        console.error('[ServerQueryPoller] Error during server poll pass:', err);
      });
    }, this.intervalMs);

    // Initial poll after short delay (5s)
    setTimeout(() => {
      if (this.isRunning) {
        this.pollAllServers().catch(() => {});
      }
    }, 5000);
  }

  /**
   * Stops polling.
   */
  public stop(): void {
    this.isRunning = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Polls all registered servers and updates their state in database.
   */
  public async pollAllServers(): Promise<number> {
    try {
      const servers = await this.serverRepo.listServers({ limit: 500 });
      let updatedCount = 0;

      for (const server of servers) {
        try {
          const res = await queryGameServer({
            host: server.ipAddress,
            port: server.port,
            queryPort: server.queryPort || undefined,
            gameSlug: server.gameSlug,
            timeoutMs: 2000,
            allowPrivate: process.env.NODE_ENV !== 'production',
          });

          if (res.online) {
            const geo = await resolveServerGeoAsync({
              ipAddress: server.ipAddress,
              region: server.region || server.details?.region,
              countryCode: server.countryCode || server.details?.countryCode,
              country: server.country || server.details?.country,
              city: server.city || server.details?.city,
            });
            const tickRate = Number(
              res.rules?.sv_fps ||
              res.rules?.tickrate ||
              res.rules?.fps ||
              server.tickRate ||
              server.details?.tickRate ||
              30
            );
            await this.serverRepo.updateServerQuery(server.id, {
              isOnline: true,
              name: res.name || server.name,
              mapName: res.mapName || server.mapName,
              gameMode: res.gameMode || server.gameMode,
              currentPlayers: res.currentPlayers,
              maxPlayers: res.maxPlayers || server.maxPlayers,
              details: {
                ...(server.details || {}),
                players: res.players,
                rules: res.rules,
                ping: res.ping,
                tickRate,
                region: geo.region,
                countryCode: geo.countryCode,
                country: geo.country,
                ...(geo.city ? { city: geo.city } : {}),
                queryProtocol: res.protocol,
                queryPort: res.queryPort,
                lastQueried: new Date().toISOString(),
              },
            });

            if (this.historyRepo) {
              await this.historyRepo.recordSnapshot(server.id, {
                playerCount: res.currentPlayers,
                maxPlayers: res.maxPlayers || server.maxPlayers,
                isOnline: true,
                mapName: res.mapName || server.mapName,
                gameMode: res.gameMode || server.gameMode,
              });
              if (res.players && res.players.length > 0) {
                await this.historyRepo.recordPlayerSessions(
                  server.id,
                  res.players,
                  Math.round(this.intervalMs / 1000)
                );
              }
            }

            updatedCount++;
          } else {
            // Only set offline if last heartbeat/query is stale (> 90 seconds)
            const lastActive = server.lastHeartbeat ? new Date(server.lastHeartbeat).getTime() : 0;
            const isStale = Date.now() - lastActive > 90000;

            if (isStale && server.isOnline) {
              await this.serverRepo.setOnlineStatus(server.id, false);
              if (this.historyRepo) {
                await this.historyRepo.recordSnapshot(server.id, {
                  playerCount: 0,
                  maxPlayers: server.maxPlayers,
                  isOnline: false,
                  mapName: server.mapName,
                  gameMode: server.gameMode,
                });
              }
              updatedCount++;
            }
          }
        } catch {
          // Ignore individual server query errors
        }
      }

      return updatedCount;
    } catch {
      return 0;
    }
  }
}

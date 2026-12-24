/**
 * mohPA Game Profiles & Configuration
 */

import { GameConfig } from '../types/index.js';

export const GAME_PROFILES: Record<string, GameConfig> = {
  mohpa: {
    slug: 'mohpa',
    name: 'Medal of Honor: Pacific Assault',
    domainPartition: 'mohpa',
    subPartition: 'mohpa-server',
    defaultTheaterPort: 18275,
    defaultFeslPort: 18020,
    skus: ['MOHPA-PC', 'MOHPA-SERVER', 'MOHPA-DEMO-PC'],
    maxPersonasPerUser: 4,
    secretSalt: process.env.FESL_SECRET_SALT || '',
    pingSites: [
      { name: 'iad', addr: '127.0.0.1', port: 18275, type: 1 },
      { name: 'fra', addr: '127.0.0.1', port: 18275, type: 1 }
    ],
    supportedFeatures: {
      hasGameSpyPreAuth: true,
      hasTelemetry: true,
      hasNuLogin: false,
      hasSubAccounts: true,
      usesDoubleQuotes: true
    }
  }
};

/**
 * Resolves game configuration by slug or SKU identifier.
 * Returns undefined for unknown slugs/SKUs so callers can reject invalid inputs.
 */
export function getGameConfig(slugOrSku: string): GameConfig | undefined {
  if (!slugOrSku || typeof slugOrSku !== 'string') return undefined;
  const normalized = slugOrSku.toLowerCase().trim();
  if (!normalized) return undefined;

  // Try direct slug match (own property only)
  if (Object.prototype.hasOwnProperty.call(GAME_PROFILES, normalized)) {
    return GAME_PROFILES[normalized];
  }

  // Try SKU matching
  for (const config of Object.values(GAME_PROFILES)) {
    if (config.skus.some(s => s.toLowerCase() === normalized)) {
      return config;
    }
  }

  return undefined;
}

/**
 * Returns all configured game configurations.
 */
export function listGameConfigs(): GameConfig[] {
  return Object.values(GAME_PROFILES);
}

/**
 * Resolves domain partition string for a game.
 */
export function getPartitionForGame(slug: string, isDedicated: boolean = false): string {
  const config = getGameConfig(slug);
  if (!config) return 'mohpa';
  return isDedicated && config.subPartition ? config.subPartition : config.domainPartition;
}

/**
 * mohPA IP Geolocation & Server Region Resolver
 */

import * as dns from 'node:dns';
import * as net from 'node:net';

export interface LocationInfo {
  region: string;
  countryCode: string;
  country: string;
  city?: string;
  flag: string;
  name: string;
  estimatedPing: number;
}

export interface ServerGeoInput {
  ipAddress?: string | null;
  region?: string | null;
  countryCode?: string | null;
  country?: string | null;
  city?: string | null;
}

interface GeoCacheEntry {
  info: LocationInfo;
  expiresAt: number;
  isFallback: boolean;
}

const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours for resolved IPs
const GEO_NEGATIVE_CACHE_TTL_MS = 60 * 1000; // 60 seconds for transient lookup failures
const DEFAULT_LOOKUP_TIMEOUT_MS = 2500;

const FALLBACK_GEO_VALUES = new Set([
  '',
  'global',
  'global theater',
  'unknown',
  'location unknown',
  'n/a',
  'xx',
]);

const COUNTRY_TO_REGION: Record<string, string> = {
  DE: 'fra',
  NL: 'ams',
  GB: 'lon',
  FR: 'cdg',
  BE: 'bru',
  US: 'iad',
  CA: 'ca',
  BR: 'gru',
  JP: 'tyo',
  SG: 'sin',
  AU: 'syd',
};

/**
 * Returns true if a location field value is empty or a generic fallback placeholder
 * (such as "global", "GLOBAL", or "Global Theater") rather than resolved geo data.
 */
export function isFallbackGeoValue(value?: string | null): boolean {
  if (!value) return true;
  return FALLBACK_GEO_VALUES.has(value.trim().toLowerCase());
}

function normalizeHostOrIp(input: string): string {
  const clean = input.trim().toLowerCase();
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7);
    if (net.isIPv4(mapped)) {
      return mapped;
    }
  }
  return clean;
}

/**
 * Converts a 2-letter ISO country code into its Unicode flag emoji.
 */
export function countryCodeToFlag(countryCode?: string): string {
  if (!countryCode) return '🌐';
  const clean = countryCode.trim().toUpperCase();
  if (clean === 'LAN' || clean === 'LOCAL') return '🏠';
  if (clean === 'GLOBAL' || clean.length !== 2) return '🌐';
  const codePoints = clean.split('').map((c) => 127397 + c.charCodeAt(0));
  try {
    return String.fromCodePoint(...codePoints);
  } catch {
    return '🌐';
  }
}

export const REGION_PROFILES: Record<string, { name: string; countryCode: string; country: string; city: string; flag: string; estimatedPing: number }> = {
  fra: { name: 'EU Central (Frankfurt, DE)', countryCode: 'DE', country: 'Germany', city: 'Frankfurt', flag: '🇩🇪', estimatedPing: 24 },
  de: { name: 'EU Central (Frankfurt, DE)', countryCode: 'DE', country: 'Germany', city: 'Frankfurt', flag: '🇩🇪', estimatedPing: 24 },
  ams: { name: 'EU West (Amsterdam, NL)', countryCode: 'NL', country: 'Netherlands', city: 'Amsterdam', flag: '🇳🇱', estimatedPing: 22 },
  nl: { name: 'EU West (Amsterdam, NL)', countryCode: 'NL', country: 'Netherlands', city: 'Amsterdam', flag: '🇳🇱', estimatedPing: 22 },
  lon: { name: 'EU West (London, UK)', countryCode: 'GB', country: 'United Kingdom', city: 'London', flag: '🇬🇧', estimatedPing: 32 },
  gb: { name: 'EU West (London, UK)', countryCode: 'GB', country: 'United Kingdom', city: 'London', flag: '🇬🇧', estimatedPing: 32 },
  uk: { name: 'EU West (London, UK)', countryCode: 'GB', country: 'United Kingdom', city: 'London', flag: '🇬🇧', estimatedPing: 32 },
  cdg: { name: 'EU West (Paris, FR)', countryCode: 'FR', country: 'France', city: 'Paris', flag: '🇫🇷', estimatedPing: 25 },
  fr: { name: 'EU West (Paris, FR)', countryCode: 'FR', country: 'France', city: 'Paris', flag: '🇫🇷', estimatedPing: 25 },
  bru: { name: 'EU West (Brussels, BE)', countryCode: 'BE', country: 'Belgium', city: 'Brussels', flag: '🇧🇪', estimatedPing: 20 },
  be: { name: 'EU West (Brussels, BE)', countryCode: 'BE', country: 'Belgium', city: 'Brussels', flag: '🇧🇪', estimatedPing: 20 },
  iad: { name: 'US East (Virginia, US)', countryCode: 'US', country: 'United States', city: 'Ashburn', flag: '🇺🇸', estimatedPing: 28 },
  ord: { name: 'US Central (Chicago, US)', countryCode: 'US', country: 'United States', city: 'Chicago', flag: '🇺🇸', estimatedPing: 38 },
  sjc: { name: 'US West (California, US)', countryCode: 'US', country: 'United States', city: 'San Jose', flag: '🇺🇸', estimatedPing: 65 },
  us: { name: 'United States', countryCode: 'US', country: 'United States', city: 'Washington', flag: '🇺🇸', estimatedPing: 35 },
  yvr: { name: 'North America (Vancouver, CA)', countryCode: 'CA', country: 'Canada', city: 'Vancouver', flag: '🇨🇦', estimatedPing: 48 },
  ca: { name: 'North America (Canada)', countryCode: 'CA', country: 'Canada', city: 'Toronto', flag: '🇨🇦', estimatedPing: 45 },
  tyo: { name: 'Asia East (Tokyo, JP)', countryCode: 'JP', country: 'Japan', city: 'Tokyo', flag: '🇯🇵', estimatedPing: 135 },
  jp: { name: 'Asia East (Tokyo, JP)', countryCode: 'JP', country: 'Japan', city: 'Tokyo', flag: '🇯🇵', estimatedPing: 135 },
  sin: { name: 'Asia SE (Singapore, SG)', countryCode: 'SG', country: 'Singapore', city: 'Singapore', flag: '🇸🇬', estimatedPing: 155 },
  sg: { name: 'Asia SE (Singapore, SG)', countryCode: 'SG', country: 'Singapore', city: 'Singapore', flag: '🇸🇬', estimatedPing: 155 },
  syd: { name: 'Oceania (Sydney, AU)', countryCode: 'AU', country: 'Australia', city: 'Sydney', flag: '🇦🇺', estimatedPing: 190 },
  au: { name: 'Oceania (Sydney, AU)', countryCode: 'AU', country: 'Australia', city: 'Sydney', flag: '🇦🇺', estimatedPing: 190 },
  gru: { name: 'SA East (São Paulo, BR)', countryCode: 'BR', country: 'Brazil', city: 'São Paulo', flag: '🇧🇷', estimatedPing: 140 },
  br: { name: 'SA East (São Paulo, BR)', countryCode: 'BR', country: 'Brazil', city: 'São Paulo', flag: '🇧🇷', estimatedPing: 140 },
  lan: { name: 'Local Node (LAN)', countryCode: 'LOCAL', country: 'Local Network', city: 'LAN', flag: '🏠', estimatedPing: 5 },
};

/**
 * In-memory TTL cache for IP lookups to avoid redundant API queries.
 */
const MAX_GEO_CACHE_ENTRIES = 10000;
const geoCache = new Map<string, GeoCacheEntry>();
const inFlightLookups = new Map<string, Promise<LocationInfo>>();

function setCachedGeo(key: string, entry: GeoCacheEntry): void {
  if (!geoCache.has(key) && geoCache.size >= MAX_GEO_CACHE_ENTRIES) {
    const oldestKey = geoCache.keys().next().value;
    if (oldestKey !== undefined) {
      geoCache.delete(oldestKey);
    }
  }
  geoCache.set(key, entry);
}

function seedStaticEntries(): void {
  // Seed cache with known infrastructure nodes
  geoCache.set('178.105.150.25', {
    info: {
      region: 'fra',
      countryCode: 'DE',
      country: 'Germany',
      city: 'Falkenstein',
      flag: '🇩🇪',
      name: 'EU Central (Frankfurt, DE)',
      estimatedPing: 24,
    },
    expiresAt: Number.POSITIVE_INFINITY,
    isFallback: false,
  });
}

seedStaticEntries();

function getCachedGeo(key: string): GeoCacheEntry | undefined {
  const entry = geoCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    geoCache.delete(key);
    return undefined;
  }
  return entry;
}

/**
 * Resets the in-memory geo cache back to static seed entries (primarily for tests).
 */
export function resetGeoCache(): void {
  geoCache.clear();
  inFlightLookups.clear();
  seedStaticEntries();
}

/**
 * Checks if an IP is a private/local IP address.
 */
export function isPrivateIp(ip: string): boolean {
  if (!ip) return true;
  const clean = normalizeHostOrIp(ip);
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1' || clean === '::' || clean === '0.0.0.0') {
    return true;
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map((p) => parseInt(p, 10));
    if (parts.length === 4 && parts.every((p) => !isNaN(p))) {
      if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
      if (parts[0] === 192 && parts[1] === 168) return true;
      if (parts[0] === 169 && parts[1] === 254) return true;
    }
    return false;
  }
  if (net.isIPv6(clean)) {
    const firstGroup = parseInt(clean.split(':')[0] || '0', 16);
    if ((firstGroup & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((firstGroup & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((firstGroup & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }
  return false;
}

function buildLocationFromCountry(countryCodeRaw: string, countryRaw?: string, cityRaw?: string): LocationInfo {
  const countryCode = countryCodeRaw.trim().toUpperCase();
  const country = countryRaw?.trim() || countryCode;
  const city = cityRaw?.trim() || undefined;
  const flag = countryCodeToFlag(countryCode);
  const region = Object.prototype.hasOwnProperty.call(COUNTRY_TO_REGION, countryCode)
    ? COUNTRY_TO_REGION[countryCode]
    : countryCode.toLowerCase();
  const profile = Object.prototype.hasOwnProperty.call(REGION_PROFILES, region)
    ? REGION_PROFILES[region]
    : Object.prototype.hasOwnProperty.call(REGION_PROFILES, countryCode.toLowerCase())
      ? REGION_PROFILES[countryCode.toLowerCase()]
      : undefined;

  return {
    region,
    countryCode,
    country,
    ...(city ? { city } : {}),
    flag,
    name: city ? `${country} (${city})` : country,
    estimatedPing: profile?.estimatedPing ?? 45,
  };
}

/**
 * Synchronously resolves an IP address or region code into LocationInfo.
 */
export function resolveIpLocation(ipOrRegion?: string): LocationInfo {
  if (!ipOrRegion) {
    return {
      region: 'global',
      countryCode: 'GLOBAL',
      country: 'Global Theater',
      flag: '🌐',
      name: 'Global Theater',
      estimatedPing: 45,
    };
  }

  const clean = normalizeHostOrIp(ipOrRegion);

  // 1. Direct cache match
  const cached = getCachedGeo(clean);
  if (cached) {
    return cached.info;
  }

  // 2. Profile / Region key match (own property only — prevents prototype lookup DoS)
  if (Object.prototype.hasOwnProperty.call(REGION_PROFILES, clean)) {
    const p = REGION_PROFILES[clean];
    return {
      region: clean.length === 3 ? clean : p.countryCode.toLowerCase(),
      countryCode: p.countryCode,
      country: p.country,
      city: p.city,
      flag: p.flag,
      name: p.name,
      estimatedPing: p.estimatedPing,
    };
  }

  // 3. Private / LAN check
  if (isPrivateIp(clean)) {
    return {
      region: 'lan',
      countryCode: 'LOCAL',
      country: 'Local Network',
      city: 'LAN',
      flag: '🏠',
      name: 'Local Node (LAN)',
      estimatedPing: 5,
    };
  }

  // 4. Check known Hetzner / European IP prefixes
  if (clean.startsWith('178.105.') || clean.startsWith('188.40.') || clean.startsWith('144.76.') || clean.startsWith('116.203.') || clean.startsWith('159.69.')) {
    return {
      region: 'fra',
      countryCode: 'DE',
      country: 'Germany',
      city: 'Frankfurt / FSN',
      flag: '🇩🇪',
      name: 'EU Central (Frankfurt, DE)',
      estimatedPing: 24,
    };
  }

  // 5. Check if it's a 2-letter country code
  if (/^[a-z]{2}$/.test(clean)) {
    const code = clean.toUpperCase();
    const flag = countryCodeToFlag(code);
    return {
      region: clean,
      countryCode: code,
      country: code,
      flag,
      name: `Theater [${code}]`,
      estimatedPing: 45,
    };
  }

  // Fallback for unrecognized public IP
  return {
    region: 'global',
    countryCode: 'GLOBAL',
    country: 'Global Theater',
    flag: '🌐',
    name: 'Global Theater',
    estimatedPing: 45,
  };
}

interface ParsedGeoProviderResult {
  countryCode: string;
  country?: string;
  city?: string;
}

function isValidIsoCountryCode(code?: unknown): code is string {
  if (typeof code !== 'string') return false;
  const upper = code.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(upper) && upper !== 'XX' && upper !== 'T1';
}

async function fetchJsonWithTimeout(url: string, timeoutMs: number): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function queryGeoProviders(ip: string, timeoutMs: number): Promise<ParsedGeoProviderResult | null> {
  const encodedIp = encodeURIComponent(ip);
  const providers: Array<{
    url: string;
    parse: (data: any) => ParsedGeoProviderResult | null;
  }> = [
    {
      // Primary: Free HTTPS MaxMind GeoLite2 API
      url: `https://get.geojs.io/v1/ip/geo/${encodedIp}.json`,
      parse: (data) => {
        if (!data || !isValidIsoCountryCode(data.country_code)) return null;
        return {
          countryCode: data.country_code.trim().toUpperCase(),
          country: typeof data.country === 'string' ? data.country.trim() : undefined,
          city: typeof data.city === 'string' ? data.city.trim() : undefined,
        };
      },
    },
    {
      // Secondary: Free HTTPS ipwho.is API
      url: `https://ipwho.is/${encodedIp}`,
      parse: (data) => {
        if (!data || data.success !== true || !isValidIsoCountryCode(data.country_code)) return null;
        return {
          countryCode: data.country_code.trim().toUpperCase(),
          country: typeof data.country === 'string' ? data.country.trim() : undefined,
          city: typeof data.city === 'string' ? data.city.trim() : undefined,
        };
      },
    },
  ];

  for (const provider of providers) {
    const data = await fetchJsonWithTimeout(provider.url, timeoutMs);
    const parsed = provider.parse(data);
    if (parsed) {
      return parsed;
    }
  }

  return null;
}

/**
 * Asynchronously looks up public IP (or hostname) geolocation with TTL caching,
 * in-flight deduplication, and multi-provider failover.
 */
export async function lookupIpGeoAsync(ip: string, timeoutMs = DEFAULT_LOOKUP_TIMEOUT_MS): Promise<LocationInfo> {
  if (!ip) {
    return resolveIpLocation(ip);
  }

  const clean = normalizeHostOrIp(ip);
  if (!clean || isPrivateIp(clean)) {
    return resolveIpLocation(clean);
  }

  const cached = getCachedGeo(clean);
  if (cached) {
    return cached.info;
  }

  const existingInFlight = inFlightLookups.get(clean);
  if (existingInFlight) {
    return existingInFlight;
  }

  const lookupPromise = (async (): Promise<LocationInfo> => {
    let lookupIp = clean;

    if (!net.isIP(clean)) {
      try {
        const resolved = await dns.promises.lookup(clean);
        lookupIp = normalizeHostOrIp(resolved.address);
        if (isPrivateIp(lookupIp)) {
          return resolveIpLocation(lookupIp);
        }
        const ipCached = getCachedGeo(lookupIp);
        if (ipCached && !ipCached.isFallback) {
          setCachedGeo(clean, ipCached);
          return ipCached.info;
        }
      } catch {
        const fallback = resolveIpLocation(clean);
        setCachedGeo(clean, {
          info: fallback,
          expiresAt: Date.now() + GEO_NEGATIVE_CACHE_TTL_MS,
          isFallback: isFallbackGeoValue(fallback.countryCode),
        });
        return fallback;
      }
    }

    const providerResult = await queryGeoProviders(lookupIp, timeoutMs);
    if (providerResult) {
      const info = buildLocationFromCountry(
        providerResult.countryCode,
        providerResult.country,
        providerResult.city
      );
      const entry: GeoCacheEntry = {
        info,
        expiresAt: Date.now() + GEO_CACHE_TTL_MS,
        isFallback: false,
      };
      setCachedGeo(clean, entry);
      if (lookupIp !== clean) {
        setCachedGeo(lookupIp, entry);
      }
      return info;
    }

    const fallback = resolveIpLocation(lookupIp);
    const isFallback = isFallbackGeoValue(fallback.countryCode);
    const entry: GeoCacheEntry = {
      info: fallback,
      expiresAt: Date.now() + (isFallback ? GEO_NEGATIVE_CACHE_TTL_MS : GEO_CACHE_TTL_MS),
      isFallback,
    };
    setCachedGeo(clean, entry);
    if (lookupIp !== clean) {
      setCachedGeo(lookupIp, entry);
    }
    return fallback;
  })();

  inFlightLookups.set(clean, lookupPromise);
  try {
    return await lookupPromise;
  } finally {
    inFlightLookups.delete(clean);
  }
}

/**
 * Resolves a server's geolocation using any non-fallback explicit metadata first,
 * falling back to asynchronous IP geolocation lookup when stored fields are empty
 * or contain placeholder fallback values ("global", "GLOBAL", "Global Theater").
 */
export async function resolveServerGeoAsync(
  input: ServerGeoInput,
  timeoutMs = DEFAULT_LOOKUP_TIMEOUT_MS
): Promise<LocationInfo> {
  const region = !isFallbackGeoValue(input.region) ? input.region!.trim() : undefined;
  const countryCode = !isFallbackGeoValue(input.countryCode) ? input.countryCode!.trim().toUpperCase() : undefined;
  const country = !isFallbackGeoValue(input.country) ? input.country!.trim() : undefined;
  const city = !isFallbackGeoValue(input.city) ? input.city!.trim() : undefined;

  const hasValidCountryCode =
    Boolean(countryCode) &&
    (countryCode === 'LOCAL' || countryCode === 'LAN' || isValidIsoCountryCode(countryCode));
  const hasValidRegion =
    Boolean(region) &&
    (Object.prototype.hasOwnProperty.call(REGION_PROFILES, region!.toLowerCase()) || isValidIsoCountryCode(region));

  if (hasValidCountryCode || hasValidRegion) {
    const base = resolveIpLocation(region || countryCode);
    const resolvedCountryCode = hasValidCountryCode ? countryCode! : base.countryCode;
    const resolvedCountry = country || (base.country !== base.countryCode ? base.country : resolvedCountryCode);
    const resolvedCity = city || base.city;
    const flag = countryCodeToFlag(resolvedCountryCode);

    return {
      region: region ? region.toLowerCase() : base.region,
      countryCode: resolvedCountryCode,
      country: resolvedCountry,
      ...(resolvedCity ? { city: resolvedCity } : {}),
      flag,
      name: resolvedCity ? `${resolvedCountry} (${resolvedCity})` : resolvedCountry,
      estimatedPing: base.estimatedPing,
    };
  }

  if (input.ipAddress) {
    const lookedUp = await lookupIpGeoAsync(input.ipAddress, timeoutMs);
    return {
      ...lookedUp,
      country: country || lookedUp.country,
      city: city || lookedUp.city,
    };
  }

  return resolveIpLocation(undefined);
}

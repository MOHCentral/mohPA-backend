import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  resolveIpLocation,
  lookupIpGeoAsync,
  resolveServerGeoAsync,
  isFallbackGeoValue,
  resetGeoCache,
  countryCodeToFlag,
  isPrivateIp,
} from '../src/utils/geo.js';

describe('GeoIP & Region Resolver', () => {
  beforeEach(() => {
    resetGeoCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetGeoCache();
  });

  it('correctly maps 178.105.150.25 to Germany (DE / FRA) with German flag', () => {
    const loc = resolveIpLocation('178.105.150.25');
    expect(loc.countryCode).toBe('DE');
    expect(loc.region).toBe('fra');
    expect(loc.flag).toBe('🇩🇪');
    expect(loc.country).toBe('Germany');
    expect(loc.name).toContain('Frankfurt');
  });

  it('correctly identifies private and loopback IP addresses as LAN', () => {
    const loopback = resolveIpLocation('127.0.0.1');
    expect(loopback.region).toBe('lan');
    expect(loopback.flag).toBe('🏠');

    const lan = resolveIpLocation('192.168.1.100');
    expect(lan.region).toBe('lan');
    expect(lan.flag).toBe('🏠');

    expect(isPrivateIp('10.0.0.1')).toBe(true);
    expect(isPrivateIp('172.16.0.5')).toBe(true);
    expect(isPrivateIp('::ffff:192.168.1.10')).toBe(true);
    expect(isPrivateIp('178.105.150.25')).toBe(false);
  });

  it('converts ISO country codes to proper Unicode flag emojis', () => {
    expect(countryCodeToFlag('DE')).toBe('🇩🇪');
    expect(countryCodeToFlag('US')).toBe('🇺🇸');
    expect(countryCodeToFlag('NL')).toBe('🇳🇱');
    expect(countryCodeToFlag('BE')).toBe('🇧🇪');
    expect(countryCodeToFlag('GB')).toBe('🇬🇧');
    expect(countryCodeToFlag('FR')).toBe('🇫🇷');
    expect(countryCodeToFlag('JP')).toBe('🇯🇵');
    expect(countryCodeToFlag('BR')).toBe('🇧🇷');
    expect(countryCodeToFlag('AR')).toBe('🇦🇷');
    expect(countryCodeToFlag('LAN')).toBe('🏠');
    expect(countryCodeToFlag('GLOBAL')).toBe('🌐');
  });

  it('resolves standard region codes accurately', () => {
    const fra = resolveIpLocation('fra');
    expect(fra.countryCode).toBe('DE');
    expect(fra.flag).toBe('🇩🇪');

    const ams = resolveIpLocation('ams');
    expect(ams.countryCode).toBe('NL');
    expect(ams.flag).toBe('🇳🇱');

    const iad = resolveIpLocation('iad');
    expect(iad.countryCode).toBe('US');
    expect(iad.flag).toBe('🇺🇸');
  });

  it('identifies fallback placeholder geo values', () => {
    expect(isFallbackGeoValue(undefined)).toBe(true);
    expect(isFallbackGeoValue('')).toBe(true);
    expect(isFallbackGeoValue('global')).toBe(true);
    expect(isFallbackGeoValue('GLOBAL')).toBe(true);
    expect(isFallbackGeoValue('Global Theater')).toBe(true);
    expect(isFallbackGeoValue('unknown')).toBe(true);
    expect(isFallbackGeoValue('DE')).toBe(false);
    expect(isFallbackGeoValue('Brazil')).toBe(false);
  });

  it('resolves non-seeded public IPs asynchronously via GeoJS and caches result', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          country: 'Brazil',
          country_code: 'BR',
          city: 'Campinas',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const loc = await lookupIpGeoAsync('179.199.151.14');
    expect(loc.countryCode).toBe('BR');
    expect(loc.country).toBe('Brazil');
    expect(loc.city).toBe('Campinas');
    expect(loc.region).toBe('gru');
    expect(loc.flag).toBe('🇧🇷');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Subsequent lookup (including IPv4-mapped IPv6) should hit cache without re-fetching
    const cachedLoc = await lookupIpGeoAsync('::ffff:179.199.151.14');
    expect(cachedLoc.countryCode).toBe('BR');
    expect(cachedLoc.city).toBe('Campinas');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back across GeoIP providers when earlier providers fail', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('GeoJS timeout'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, message: 'rate limit' }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 'success',
            country: 'Argentina',
            countryCode: 'AR',
            city: 'Buenos Aires',
          }),
          { status: 200 }
        )
      );

    const loc = await lookupIpGeoAsync('181.10.20.30');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(loc.countryCode).toBe('AR');
    expect(loc.country).toBe('Argentina');
    expect(loc.city).toBe('Buenos Aires');
    expect(loc.region).toBe('ar');
    expect(loc.flag).toBe('🇦🇷');
  });

  it('deduplicates concurrent in-flight lookups for the same IP', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            country: 'Poland',
            country_code: 'PL',
            city: 'Warsaw',
          }),
          { status: 200 }
        )
    );

    const results = await Promise.all([
      lookupIpGeoAsync('83.10.20.30'),
      lookupIpGeoAsync('83.10.20.30'),
      lookupIpGeoAsync('83.10.20.30'),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const loc of results) {
      expect(loc.countryCode).toBe('PL');
      expect(loc.city).toBe('Warsaw');
    }
  });

  it('expires negative fallback cache so transient lookup failures self-heal', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('p1 down'))
      .mockRejectedValueOnce(new Error('p2 down'))
      .mockRejectedValueOnce(new Error('p3 down'))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            country: 'Chile',
            country_code: 'CL',
            city: 'Santiago',
          }),
          { status: 200 }
        )
      );

    const failed = await lookupIpGeoAsync('200.1.2.3');
    expect(failed.countryCode).toBe('GLOBAL');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Within 60s negative TTL: served from cache without hitting network
    const stillCached = await lookupIpGeoAsync('200.1.2.3');
    expect(stillCached.countryCode).toBe('GLOBAL');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // After 60s negative TTL expires: retries and succeeds
    vi.advanceTimersByTime(61_000);
    const healed = await lookupIpGeoAsync('200.1.2.3');
    expect(healed.countryCode).toBe('CL');
    expect(healed.country).toBe('Chile');
    expect(healed.city).toBe('Santiago');
    expect(healed.flag).toBe('🇨🇱');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('resolveServerGeoAsync heals sticky Global Theater fallback values via IP lookup', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          country: 'Brazil',
          country_code: 'BR',
          city: 'Campinas',
        }),
        { status: 200 }
      )
    );

    const geo = await resolveServerGeoAsync({
      ipAddress: '179.199.151.14',
      region: 'global',
      countryCode: 'GLOBAL',
      country: 'Global Theater',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(geo.countryCode).toBe('BR');
    expect(geo.country).toBe('Brazil');
    expect(geo.city).toBe('Campinas');
    expect(geo.region).toBe('gru');
    expect(geo.flag).toBe('🇧🇷');
  });

  it('resolveServerGeoAsync preserves valid stored geo without calling external providers', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const geo = await resolveServerGeoAsync({
      ipAddress: '178.105.150.25',
      region: 'fra',
      countryCode: 'DE',
      country: 'Germany',
      city: 'Falkenstein',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(geo.region).toBe('fra');
    expect(geo.countryCode).toBe('DE');
    expect(geo.country).toBe('Germany');
    expect(geo.city).toBe('Falkenstein');
    expect(geo.flag).toBe('🇩🇪');
  });
});

import baselineCities from './livcash-city-list.json';
import { normalizeCityKey, resolveCityAlias } from '../services/city-aliases';

export const LIVCASH_CITIES_URL = 'https://clients.livcash.ma/cities.json';
const CACHE_MS = 6 * 60 * 60 * 1_000;
const RETRY_MS = 60_000;
let cached = parseLivcashCityNames(baselineCities);
let hasLiveReference = false;
let expiresAt = 0;
let refresh: Promise<string[]> | undefined;

export function parseLivcashCityNames(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 2000) {
    throw new Error('Livcash : liste de villes invalide.');
  }
  return input.map(row => {
    const name = typeof row === 'string' ? row : row?.city ?? row?.cityName ?? row?.name ?? row?.ville;
    if (typeof name !== 'string') throw new Error('Livcash : nom de ville invalide.');
    // Livcash's list contains trailing tabs on otherwise valid names.
    const clean = /[\t\r\n]/.test(name) ? name.trim() : name;
    if (!clean.trim() || clean.length > 120 || /[\x00-\x1f\x7f]/.test(clean)) {
      throw new Error('Livcash : nom de ville invalide.');
    }
    return clean;
  });
}

export function livcashCityOptions(names: string[]): string[] {
  return Array.from(new Set(names.map(name => name.trim())))
    .sort((a, b) => a.localeCompare(b, 'fr'));
}

async function fetchLivcashCities(): Promise<string[]> {
  const response = await fetch(LIVCASH_CITIES_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(3500),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Livcash : référentiel de villes indisponible.');
  return parseLivcashCityNames(await response.json());
}

export async function refreshLivcashCities(): Promise<{ names: string[]; source: 'live' | 'cache' | 'snapshot' }> {
  refresh ??= fetchLivcashCities().then(names => {
    cached = names;
    hasLiveReference = true;
    expiresAt = Date.now() + CACHE_MS;
    return names;
  }).finally(() => { refresh = undefined; });
  try {
    return { names: await refresh, source: 'live' };
  } catch {
    expiresAt = Date.now() + RETRY_MS;
    return { names: cached, source: hasLiveReference ? 'cache' : 'snapshot' };
  }
}

export async function getLivcashCities(): Promise<string[]> {
  if (Date.now() < expiresAt) return cached;
  return (await refreshLivcashCities()).names;
}

export function resolveLivcashCity(raw: string, names: string[]): string | undefined {
  const exact = names.find(name => name.trim() === raw.trim());
  if (exact) return exact;
  const key = normalizeCityKey(raw);
  if (!key) return undefined;
  const uniqueMatch = (matches: string[]) => {
    const first = matches[0];
    return first && matches.every(name => name.trim().toLowerCase() === first.trim().toLowerCase())
      ? first : undefined;
  };
  const normalized = names.filter(name => normalizeCityKey(name) === key);
  if (normalized.length) return uniqueMatch(normalized);

  const alias = resolveCityAlias(key);
  // An unknown neighborhood must never fall through to a nearby city.
  return uniqueMatch(names.filter(name => normalizeCityKey(name) === alias));
}

const livcashFees = new Map<string, number>([
  ['casablanca', 2000],
  ['temara', 2500],
  ['sale', 2500],
  ['mohammedia', 2500],
  ['mohammadia', 2500],
  ['rabat', 2500],
  ['sale el jadida', 2500],
  ['kenitra', 2500],
  ['dar bouazza', 3000],
  ['ain aouda', 3000],
  ['ain attig', 3000],
  ['skhirat', 3000],
  ['bouznika', 3000],
  ['benslimane', 3000],
  ['el aarjat', 3000],
  ['el aarjate', 3000],
  ['tamesna', 3000],
]);

/** Delivery cost in centimes for a city accepted by Livcash. */
export function livcashDeliveryFee(city: string): number {
  return livcashFees.get(normalizeCityKey(city)) ?? 3500;
}

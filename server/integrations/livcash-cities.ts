import baselineCities from './livcash-city-list.json';
import { normalizeCityKey, resolveCityAlias } from '../services/city-aliases';

export const LIVCASH_CITIES_URL = 'https://clients.livcash.ma/cities.json';
const CACHE_MS = 6 * 60 * 60 * 1_000;
let cached = baselineCities;
let expiresAt = 0;
let refresh: Promise<string[]> | undefined;

export function parseLivcashCityNames(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 2000) {
    throw new Error('Livcash : liste de villes invalide.');
  }
  return input.map(row => {
    const name = typeof row === 'string' ? row : row?.city ?? row?.cityName ?? row?.name ?? row?.ville;
    if (typeof name !== 'string' || !name.trim() || name.length > 120 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error('Livcash : nom de ville invalide.');
    }
    return name;
  });
}

export function livcashCityOptions(names: string[]): string[] {
  return Array.from(new Set(names.map(name => name.trim())))
    .sort((a, b) => a.localeCompare(b, 'fr'));
}

async function fetchLivcashCities(): Promise<string[]> {
  const response = await fetch(LIVCASH_CITIES_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Livcash : référentiel de villes indisponible.');
  return parseLivcashCityNames(await response.json());
}

export async function getLivcashCities(force = false): Promise<string[]> {
  if (!force && Date.now() < expiresAt) return cached;
  refresh ??= fetchLivcashCities().then(names => {
    cached = names;
    expiresAt = Date.now() + CACHE_MS;
    return names;
  }).finally(() => { refresh = undefined; });
  try {
    return await refresh;
  } catch (error) {
    if (force) throw error;
    expiresAt = Date.now() + 60_000;
    return cached;
  }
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

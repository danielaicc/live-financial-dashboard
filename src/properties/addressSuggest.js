/**
 * Keyless address autocomplete client for adding real-estate properties.
 *
 * Uses Photon (OpenStreetMap type-ahead geocoder) for fast prefix search and
 * the US Census Geocoder (TIGER/Line) for authoritative US residential matches
 * and fallback. Pure standard fetch — works in Node.js and Cloudflare Workers
 * with zero API keys and zero RentCast quota spent while typing.
 */

const DEFAULT_PHOTON_URL = 'https://photon.komoot.io/api/';
const DEFAULT_CENSUS_URL = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';
const DEFAULT_TIMEOUT_MS = 3500;
const DEFAULT_CENSUS_TIMEOUT_MS = 6500;
const DEFAULT_PHOTON_BACKOFF_MS = 5 * 60 * 1000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_USER_AGENT =
  'PersonalFinanceDashboard/1.1.0 (+https://github.com/danielaicc/live-financial-dashboard)';
const MAX_CACHE_ENTRIES = 120;
const MAX_QUERY_LEN = 160;
const MIN_QUERY_LEN = 3;
const MAX_LIMIT = 8;
const US_CENTER_LAT = 39.8283;
const US_CENTER_LON = -98.5795;

const US_STATE_TO_ABBR = {
  alabama: 'AL',
  alaska: 'AK',
  arizona: 'AZ',
  arkansas: 'AR',
  california: 'CA',
  colorado: 'CO',
  connecticut: 'CT',
  delaware: 'DE',
  'district of columbia': 'DC',
  florida: 'FL',
  georgia: 'GA',
  hawaii: 'HI',
  idaho: 'ID',
  illinois: 'IL',
  indiana: 'IN',
  iowa: 'IA',
  kansas: 'KS',
  kentucky: 'KY',
  louisiana: 'LA',
  maine: 'ME',
  maryland: 'MD',
  massachusetts: 'MA',
  michigan: 'MI',
  minnesota: 'MN',
  mississippi: 'MS',
  missouri: 'MO',
  montana: 'MT',
  nebraska: 'NE',
  nevada: 'NV',
  'new hampshire': 'NH',
  'new jersey': 'NJ',
  'new mexico': 'NM',
  'new york': 'NY',
  'north carolina': 'NC',
  'north dakota': 'ND',
  ohio: 'OH',
  oklahoma: 'OK',
  oregon: 'OR',
  pennsylvania: 'PA',
  'puerto rico': 'PR',
  'rhode island': 'RI',
  'south carolina': 'SC',
  'south dakota': 'SD',
  tennessee: 'TN',
  texas: 'TX',
  utah: 'UT',
  vermont: 'VT',
  virginia: 'VA',
  washington: 'WA',
  'west virginia': 'WV',
  wisconsin: 'WI',
  wyoming: 'WY',
};

const UPPERCASE_ADDRESS_TOKENS = new Set(['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'PO', 'US', 'SR', 'CR', 'FM', 'RR']);
const LOWERCASE_ORDINAL_RE = /^(\d+)(ST|ND|RD|TH)$/i;

export function normalizeUsState(raw, countryCode = 'US') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const cc = String(countryCode || 'US').trim().toUpperCase();
  if (cc === 'US') {
    if (/^[a-z]{2}$/i.test(s)) return s.toUpperCase();
    const mapped = US_STATE_TO_ABBR[s.toLowerCase()];
    if (mapped) return mapped;
  }
  return s;
}

function titleCaseWord(word, isFirst) {
  if (!word) return '';
  const upper = word.toUpperCase();
  if (UPPERCASE_ADDRESS_TOKENS.has(upper)) return upper;
  const ord = LOWERCASE_ORDINAL_RE.exec(word);
  if (ord) return `${ord[1]}${ord[2].toLowerCase()}`;
  if (/^\d/.test(word)) return word.toUpperCase();
  if (!isFirst && /^(of|and|the|at|by|in|on|to)$/i.test(word)) return word.toLowerCase();
  return word[0].toUpperCase() + word.slice(1).toLowerCase();
}

export function titleCaseAddressPart(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s
    .split(/\s+/)
    .map((token, idx) =>
      token
        .split('-')
        .map((part, pIdx) => titleCaseWord(part, idx === 0 && pIdx === 0))
        .join('-')
    )
    .join(' ');
}

function cleanStreetPart(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  // Some OSM contributors embed ", City, ST ZIP" inside addr:street; strip trailing segments.
  const first = s.includes(',') ? s.split(',')[0].trim() : s;
  return first.replace(/\s+/g, ' ');
}

function extractLeadingHouseNumber(query) {
  const m = /^\s*(\d+[A-Za-z]?(?:-\d+)?)\s+\S/.exec(String(query || ''));
  return m ? m[1] : null;
}

function formatSuggestionLabel({ address_line1, city, state, postal_code, country }) {
  const stateZip = [state, postal_code].filter(Boolean).join(' ');
  const parts = [address_line1, city, stateZip].filter(Boolean);
  if (country && country !== 'US') parts.push(country);
  return parts.join(', ');
}

function dedupeKey(item) {
  return [
    item.address_line1,
    item.city,
    item.state,
    item.postal_code,
    item.country,
  ]
    .map((s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''))
    .join('|');
}

export function normalizePhotonFeatures(features, query) {
  if (!Array.isArray(features)) return [];
  const typedHouseNumber = extractLeadingHouseNumber(query);
  const out = [];

  for (const feat of features) {
    const p = feat?.properties;
    if (!p || typeof p !== 'object') continue;

    const country = String(p.countrycode || 'US').trim().toUpperCase() || 'US';
    const city = String(p.city || p.locality || p.district || '').trim();
    const state = normalizeUsState(p.state, country);
    const postalCode = String(p.postcode || '').trim();
    const rawStreet = cleanStreetPart(p.street || (p.type === 'street' ? p.name : ''));
    const rawNumber = String(p.housenumber || '').trim();

    let addressLine1 = '';
    let hasExactHouse = false;

    if (rawNumber && rawStreet) {
      addressLine1 = rawStreet.toLowerCase().startsWith(`${rawNumber.toLowerCase()} `)
        ? rawStreet
        : `${rawNumber} ${rawStreet}`;
      hasExactHouse = true;
    } else if (rawStreet && typedHouseNumber) {
      // Avoid duplicating numbers when the street name itself begins with the same digits (e.g. "100 Acre Wood Rd").
      const startsWithNum = rawStreet.toLowerCase().startsWith(`${typedHouseNumber.toLowerCase()} `);
      addressLine1 = startsWithNum ? rawStreet : `${typedHouseNumber} ${rawStreet}`;
    } else if (rawStreet) {
      addressLine1 = rawStreet;
    } else {
      continue;
    }

    if (!city && !postalCode) continue;

    const item = {
      address_line1: addressLine1.slice(0, 160),
      city: city.slice(0, 80),
      state: state.slice(0, 40),
      postal_code: postalCode.slice(0, 20),
      country: country.slice(0, 8),
      source: 'photon',
      _rank:
        (country === 'US' ? 40 : 0) +
        (hasExactHouse ? 25 : 0) +
        (postalCode ? 15 : 0) +
        (city ? 10 : 0) +
        (state ? 5 : 0),
    };
    item.label = formatSuggestionLabel(item);
    out.push(item);
  }

  return out;
}

export function normalizeCensusMatches(matches) {
  if (!Array.isArray(matches)) return [];
  const out = [];

  for (const match of matches) {
    const comp = match?.addressComponents || {};
    const matched = String(match?.matchedAddress || '').trim();
    if (!matched) continue;

    const parts = matched.split(',').map((s) => s.trim()).filter(Boolean);
    const rawStreet = parts[0] || '';
    const rawCity = comp.city || parts[1] || '';
    const rawState = comp.state || parts[2] || '';
    const rawZip = comp.zip || parts[3] || '';

    const addressLine1 = titleCaseAddressPart(rawStreet);
    const city = titleCaseAddressPart(rawCity);
    const state = normalizeUsState(rawState, 'US');
    const postalCode = String(rawZip || '').trim();

    if (!addressLine1 || !city || !state) continue;

    const item = {
      address_line1: addressLine1.slice(0, 160),
      city: city.slice(0, 80),
      state: state.slice(0, 40),
      postal_code: postalCode.slice(0, 20),
      country: 'US',
      source: 'census',
      _rank: 100 + (postalCode ? 15 : 0),
    };
    item.label = formatSuggestionLabel(item);
    out.push(item);
  }

  return out;
}

function shouldQueryCensus(query) {
  const s = String(query || '').trim();
  if (!extractLeadingHouseNumber(s)) return false;
  const words = s.split(/[\s,]+/).filter(Boolean);
  return words.length >= 3;
}

function stripInternal(item) {
  return {
    label: item.label,
    address_line1: item.address_line1,
    city: item.city,
    state: item.state,
    postal_code: item.postal_code,
    country: item.country,
    source: item.source,
  };
}

export function createAddressSuggester({
  photonUrl = DEFAULT_PHOTON_URL,
  censusUrl = DEFAULT_CENSUS_URL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  censusTimeoutMs = DEFAULT_CENSUS_TIMEOUT_MS,
  photonBackoffMs = DEFAULT_PHOTON_BACKOFF_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  fetchImpl,
  now = () => Date.now(),
  userAgent = DEFAULT_USER_AGENT,
} = {}) {
  const cache = new Map();
  let photonBlockedUntil = 0;

  function invokeFetch(url, init) {
    return typeof fetchImpl === 'function' ? fetchImpl(url, init) : globalThis.fetch(url, init);
  }

  function readCache(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (now() - hit.at >= cacheTtlMs) {
      cache.delete(key);
      return null;
    }
    return hit.value;
  }

  function writeCache(key, value) {
    if (cacheTtlMs <= 0) return;
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { at: now(), value });
  }

  async function queryPhoton(query, limit) {
    if (!photonUrl) return { ok: false, items: [] };
    if (photonBlockedUntil > now()) return { ok: false, items: [] };

    const url = new URL(photonUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('limit', String(Math.min(12, Math.max(limit * 2, 8))));
    url.searchParams.set('lang', 'en');
    url.searchParams.append('layer', 'house');
    url.searchParams.append('layer', 'street');
    url.searchParams.set('lat', String(US_CENTER_LAT));
    url.searchParams.set('lon', String(US_CENTER_LON));

    try {
      const res = await invokeFetch(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': userAgent,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 403 || res.status === 429) {
        if (photonBackoffMs > 0) photonBlockedUntil = now() + photonBackoffMs;
        return { ok: false, items: [] };
      }
      if (!res.ok) return { ok: false, items: [] };
      photonBlockedUntil = 0;
      const data = await res.json();
      return { ok: true, items: normalizePhotonFeatures(data?.features, query) };
    } catch {
      return { ok: false, items: [] };
    }
  }

  async function queryCensus(query) {
    if (!censusUrl) return { ok: false, items: [] };
    const url = new URL(censusUrl);
    url.searchParams.set('address', query);
    url.searchParams.set('benchmark', 'Public_AR_Current');
    url.searchParams.set('format', 'json');

    try {
      const res = await invokeFetch(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': userAgent,
        },
        signal: AbortSignal.timeout(censusTimeoutMs),
      });
      if (!res.ok) return { ok: false, items: [] };
      const data = await res.json();
      return { ok: true, items: normalizeCensusMatches(data?.result?.addressMatches) };
    } catch {
      return { ok: false, items: [] };
    }
  }

  async function suggest(rawQuery, { limit = 6 } = {}) {
    const query = String(rawQuery || '').trim().replace(/\s+/g, ' ');
    if (query.length < MIN_QUERY_LEN) {
      return { suggestions: [], degraded: false };
    }
    const cleanQuery = query.slice(0, MAX_QUERY_LEN);
    const cappedLimit = Math.min(MAX_LIMIT, Math.max(1, Number(limit) || 6));
    const cacheKey = `${cleanQuery.toLowerCase()}|${cappedLimit}`;
    const cached = readCache(cacheKey);
    if (cached) return cached;

    const runCensus = shouldQueryCensus(cleanQuery);
    const [photonRes, censusRes] = await Promise.all([
      queryPhoton(cleanQuery, cappedLimit),
      runCensus ? queryCensus(cleanQuery) : Promise.resolve({ ok: true, items: [] }),
    ]);

    const combined = [...censusRes.items, ...photonRes.items];
    combined.sort((a, b) => b._rank - a._rank);

    const seen = new Set();
    const suggestions = [];
    for (const item of combined) {
      const key = dedupeKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      suggestions.push(stripInternal(item));
      if (suggestions.length >= cappedLimit) break;
    }

    // Photon is the type-ahead prefix provider; US Census only matches complete addresses.
    // If Photon failed and Census returned no matches, signal degraded so the UI can fall back.
    const result = { suggestions, degraded: !photonRes.ok && suggestions.length === 0 };
    if (!result.degraded) {
      writeCache(cacheKey, result);
    }
    return result;
  }

  return { suggest };
}

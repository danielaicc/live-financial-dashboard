/**
 * Server-only RentCast AVM BYOK client.
 *
 * Security boundary (D6):
 * - Never logs or echoes `apiKey` in errors, stack traces, or return values.
 * - Uses `AbortSignal.timeout(15_000)` on every outbound request.
 * - Enforces no scraping; only calls official RentCast REST endpoints.
 */

const DEFAULT_BASE_URL = 'https://api.rentcast.io/v1';
const DEFAULT_TIMEOUT_MS = 15_000;

export class RentCastError extends Error {
  constructor(code, message, { status = 502 } = {}) {
    super(message);
    this.name = 'RentCastError';
    this.code = code;
    this.status = status;
  }
}

function scrubSecret(text, apiKey) {
  let s = String(text ?? '');
  if (apiKey && s.includes(apiKey)) {
    s = s.split(apiKey).join('[redacted]');
  }
  return s;
}

function toCents(dollars) {
  if (dollars == null || !Number.isFinite(Number(dollars))) return null;
  const c = Math.round(Number(dollars) * 100);
  return c >= 0 ? c : null;
}

function normalizePropertyType(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('single')) return 'single_family';
  if (s.includes('condo')) return 'condo';
  if (s.includes('town')) return 'townhouse';
  if (s.includes('multi')) return 'multi_family';
  if (s.includes('land')) return 'land';
  return 'other';
}

function mapComps(rawComps) {
  if (!Array.isArray(rawComps)) return [];
  return rawComps.slice(0, 8).map((c) => ({
    address: c.formattedAddress || c.addressLine1 || 'Comparable property',
    price_cents: toCents(c.price),
    beds: c.bedrooms ?? null,
    baths: c.bathrooms ?? null,
    sqft: c.squareFootage != null ? Math.round(Number(c.squareFootage)) : null,
    distance_miles: c.distance != null ? Math.round(Number(c.distance) * 100) / 100 : null,
    correlation: c.correlation != null ? Math.round(Number(c.correlation) * 1000) / 1000 : null,
    listed_date: typeof c.listedDate === 'string' ? c.listedDate.slice(0, 10) : null,
    removed_date: typeof c.removedDate === 'string' ? c.removedDate.slice(0, 10) : null,
  }));
}

export function createRentCastClient({
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  async function requestJson(endpoint, params, apiKey) {
    if (!apiKey || typeof apiKey !== 'string') {
      throw new RentCastError('RENTCAST_NOT_CONFIGURED', 'RentCast API key is not configured.', { status: 409 });
    }
    const url = new URL(`${baseUrl.replace(/\/+$/, '')}${endpoint}`);
    for (const [k, v] of Object.entries(params || {})) {
      if (v != null && String(v).trim() !== '') url.searchParams.set(k, String(v));
    }

    let res;
    try {
      res = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Api-Key': apiKey,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const name = err?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR';
      throw new RentCastError(
        name === 'TIMEOUT' ? 'RENTCAST_TIMEOUT' : 'RENTCAST_UNREACHABLE',
        name === 'TIMEOUT'
          ? 'The request to RentCast timed out. Try again in a moment.'
          : 'Could not reach RentCast right now. Check your internet connection.',
        { status: 502 }
      );
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (res.status === 401 || res.status === 403) {
      throw new RentCastError(
        'RENTCAST_INVALID_KEY',
        'RentCast rejected this API key. Double-check the key at app.rentcast.io/app/api.',
        { status: 401 }
      );
    }
    if (res.status === 429) {
      throw new RentCastError(
        'RENTCAST_RATE_LIMITED',
        'RentCast reported your API quota or rate limit was reached.',
        { status: 429 }
      );
    }
    if (res.status === 404) {
      throw new RentCastError(
        'RENTCAST_NOT_FOUND',
        'RentCast did not find a valuation for this address. Check spelling or enter an estimate manually.',
        { status: 404 }
      );
    }
    if (!res.ok) {
      const detail = scrubSecret(data?.message || data?.error || '', apiKey).slice(0, 160);
      throw new RentCastError(
        'RENTCAST_ERROR',
        detail ? `RentCast returned an error: ${detail}` : `RentCast returned HTTP ${res.status}.`,
        { status: 502 }
      );
    }

    return data;
  }

  /**
   * Calls GET /v1/avm/value for a single property address.
   */
  async function lookupValuation({ apiKey, address, propertyType, bedrooms, bathrooms, squareFootage } = {}) {
    const cleanAddr = String(address || '').trim();
    if (!cleanAddr) {
      throw new RentCastError('RENTCAST_BAD_ADDRESS', 'Property address is required.', { status: 400 });
    }
    const data = await requestJson(
      '/avm/value',
      {
        address: cleanAddr,
        propertyType: propertyType && propertyType !== 'other' ? propertyType : undefined,
        bedrooms,
        bathrooms,
        squareFootage,
        compCount: 5,
      },
      apiKey
    );

    const valueCents = toCents(data?.price);
    if (valueCents == null) {
      throw new RentCastError(
        'RENTCAST_NO_ESTIMATE',
        'RentCast returned no valuation estimate for this address.',
        { status: 502 }
      );
    }
    const subj = data?.subjectProperty || {};
    return {
      value_cents: valueCents,
      low_cents: toCents(data?.priceRangeLow) ?? valueCents,
      high_cents: toCents(data?.priceRangeHigh) ?? valueCents,
      comps: mapComps(data?.comparables),
      attributes: {
        property_type: subj.propertyType ? normalizePropertyType(subj.propertyType) : null,
        beds: subj.bedrooms != null ? Number(subj.bedrooms) : null,
        baths: subj.bathrooms != null ? Number(subj.bathrooms) : null,
        sqft: subj.squareFootage != null ? Math.round(Number(subj.squareFootage)) : null,
        year_built: subj.yearBuilt != null ? Math.round(Number(subj.yearBuilt)) : null,
      },
    };
  }

  /**
   * Calls GET /v1/properties for basic property attributes.
   */
  async function lookupProperty({ apiKey, address } = {}) {
    const data = await requestJson('/properties', { address, limit: 1 }, apiKey);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return {
      property_type: row.propertyType ? normalizePropertyType(row.propertyType) : null,
      beds: row.bedrooms != null ? Number(row.bedrooms) : null,
      baths: row.bathrooms != null ? Number(row.bathrooms) : null,
      sqft: row.squareFootage != null ? Math.round(Number(row.squareFootage)) : null,
      year_built: row.yearBuilt != null ? Math.round(Number(row.yearBuilt)) : null,
    };
  }

  return {
    lookupValuation,
    lookupProperty,
  };
}

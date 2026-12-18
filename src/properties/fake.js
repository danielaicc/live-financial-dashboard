/**
 * Deterministic zero-network fake property valuation provider for tests.
 * Injected via `createRuntime({ propertyProvider })` so `npm test` never
 * makes outbound calls to RentCast.
 */
import { RentCastError } from './rentcast.js';

function stableHash(text) {
  let h = 2166136261;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export function createFakePropertyProvider({
  rejectKey = false,
  failWith = null,
  baseValueCents = 42500000,
} = {}) {
  const calls = [];

  async function lookupValuation({ apiKey, address, bedrooms, bathrooms, squareFootage } = {}) {
    calls.push({ type: 'avm', address, hasKey: Boolean(apiKey) });
    if (!apiKey) {
      throw new RentCastError('RENTCAST_NOT_CONFIGURED', 'RentCast API key is not configured.', { status: 409 });
    }
    if (rejectKey) {
      throw new RentCastError('RENTCAST_INVALID_KEY', 'RentCast rejected this API key.', { status: 401 });
    }
    if (failWith) {
      throw failWith;
    }

    const offset = (stableHash(address) % 15000000) - 5000000;
    const valueCents = Math.max(10000000, Math.round((baseValueCents + offset) / 100000) * 100000);
    const lowCents = Math.round(valueCents * 0.94);
    const highCents = Math.round(valueCents * 1.06);

    return {
      value_cents: valueCents,
      low_cents: lowCents,
      high_cents: highCents,
      comps: [
        {
          address: '101 Sample Oak Ln',
          price_cents: valueCents - 800000,
          beds: bedrooms ?? 3,
          baths: bathrooms ?? 2,
          sqft: squareFootage ?? 1920,
          distance_miles: 0.32,
          correlation: 0.97,
          listed_date: '2026-09-12',
          removed_date: '2026-10-01',
        },
        {
          address: '204 Sample Birch Ct',
          price_cents: valueCents + 1200000,
          beds: bedrooms ?? 3,
          baths: bathrooms ?? 2.5,
          sqft: (squareFootage ?? 1950) + 120,
          distance_miles: 0.58,
          correlation: 0.94,
          listed_date: '2026-08-19',
          removed_date: '2026-09-09',
        },
      ],
      attributes: {
        property_type: 'single_family',
        beds: bedrooms ?? 3,
        baths: bathrooms ?? 2,
        sqft: squareFootage ?? 1950,
        year_built: 2016,
      },
    };
  }

  async function lookupProperty({ apiKey, address } = {}) {
    calls.push({ type: 'property', address, hasKey: Boolean(apiKey) });
    if (!apiKey) {
      throw new RentCastError('RENTCAST_NOT_CONFIGURED', 'RentCast API key is not configured.', { status: 409 });
    }
    if (rejectKey) {
      throw new RentCastError('RENTCAST_INVALID_KEY', 'RentCast rejected this API key.', { status: 401 });
    }
    return {
      property_type: 'single_family',
      beds: 3,
      baths: 2,
      sqft: 1950,
      year_built: 2016,
    };
  }

  return {
    calls,
    lookupValuation,
    lookupProperty,
  };
}

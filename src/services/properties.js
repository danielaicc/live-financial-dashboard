/**
 * Real estate properties, multi-source valuations, Best Estimate blending,
 * external lookup links, linked mortgage equity, and balance_snapshots
 * mirroring.
 *
 * Kept free of Node-only imports so the browser demo bundle runs cleanly on
 * sql.js without shims. All SQL avoids STRICT, RETURNING, and PRAGMA.
 */
import { localDate } from './sync.js';
import { addDays, assertDate, balanceSheet } from './classification.js';
import { displayName } from './accountSettings.js';
import { listAccounts } from './queries.js';

export const PROPERTY_TYPES = [
  { value: 'single_family', label: 'Single-family home' },
  { value: 'condo', label: 'Condo' },
  { value: 'townhouse', label: 'Townhouse' },
  { value: 'multi_family', label: 'Multi-family' },
  { value: 'land', label: 'Land' },
  { value: 'other', label: 'Other' },
];
const PROPERTY_TYPE_SET = new Set(PROPERTY_TYPES.map((t) => t.value));

export const ESTIMATE_STRATEGIES = [
  { value: 'blended_median', label: 'Blended median (recommended)' },
  { value: 'primary_avm', label: 'Primary AVM (RentCast)' },
  { value: 'manual_override', label: 'Manual override' },
];
const STRATEGY_SET = new Set(ESTIMATE_STRATEGIES.map((s) => s.value));

export const VALUATION_SOURCES = [
  { value: 'rentcast', label: 'RentCast AVM' },
  { value: 'zillow', label: 'Zillow Zestimate' },
  { value: 'redfin', label: 'Redfin Estimate' },
  { value: 'realtor', label: 'Realtor.com' },
  { value: 'appraisal', label: 'Appraisal' },
  { value: 'tax_assessment', label: 'Tax assessment' },
  { value: 'manual', label: 'Manual estimate' },
  { value: 'other', label: 'Other' },
];
const SOURCE_SET = new Set(VALUATION_SOURCES.map((s) => s.value));

export const FRESH_WINDOW_DAYS = 180;

export class PropertyError extends Error {
  constructor(message, { status = 400, code = 'PROPERTY_ERROR' } = {}) {
    super(message);
    this.name = 'PropertyError';
    this.status = status;
    this.code = code;
  }
}

const MONEY_RE = /^\d+(\.\d{1,2})?$/;
function parseMoneyToCents(raw, label, { required = false } = {}) {
  if (raw === undefined) return undefined;
  if (raw === null || String(raw).trim() === '') {
    if (required) throw new PropertyError(`${label} is required.`);
    return null;
  }
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  if (!MONEY_RE.test(cleaned)) {
    throw new PropertyError(`${label} must be a non-negative amount like 425000 or 425000.50.`);
  }
  const cents = Math.round(Number(cleaned) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new PropertyError(`${label} is out of range.`);
  }
  return cents;
}

function parseOptionalCentsField(body, centsKey, dollarsKey, label, { required = false } = {}) {
  if (body[centsKey] !== undefined) {
    const val = body[centsKey];
    if (val === null || val === '') {
      if (required) throw new PropertyError(`${label} is required.`);
      return null;
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)) {
      throw new PropertyError(`${label} must be a whole non-negative number of cents.`);
    }
    return n;
  }
  if (body[dollarsKey] !== undefined) {
    return parseMoneyToCents(body[dollarsKey], label, { required });
  }
  if (required) throw new PropertyError(`${label} is required.`);
  return undefined;
}

function cleanText(raw, max, label, { required = false } = {}) {
  if (raw === undefined) return undefined;
  if (raw === null) {
    if (required) throw new PropertyError(`${label} is required.`);
    return null;
  }
  const s = String(raw).trim();
  if (!s) {
    if (required) throw new PropertyError(`${label} is required.`);
    return null;
  }
  if (s.length > max) throw new PropertyError(`${label} must be ${max} characters or fewer.`);
  return s;
}

function parseOptionalNumber(raw, label, { integer = false, min = 0, max = 1e7 } = {}) {
  if (raw === undefined) return undefined;
  if (raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new PropertyError(`${label} is not a valid number.`);
  }
  return n;
}

function parseOptionalDate(raw, label) {
  if (raw === undefined) return undefined;
  if (raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  try {
    return assertDate(s, label);
  } catch {
    throw new PropertyError(`${label} must look like YYYY-MM-DD.`);
  }
}

export function formatAddress(profile) {
  const street = [profile.address_line1, profile.address_line2].filter(Boolean).join(', ');
  const cityStateZip = [[profile.city, profile.state].filter(Boolean).join(', '), profile.postal_code]
    .filter(Boolean)
    .join(' ');
  return [street, cityStateZip].filter(Boolean).join(', ');
}

/**
 * Safe outbound lookup URLs built from the property address (no scraping).
 */
export function buildLookupLinks(profile) {
  const full = formatAddress(profile);
  const q = encodeURIComponent(full);
  const slug = full
    .replace(/[^a-zA-Z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
  return {
    zillow: `https://www.zillow.com/homes/${encodeURIComponent(slug)}_rb/`,
    redfin: `https://www.redfin.com/search?query=${q}`,
    realtor: `https://www.realtor.com/realestateandhomes-search/${encodeURIComponent(slug)}`,
  };
}

/**
 * Computes the transparent Best Estimate for a property from its profile and
 * valuation history.
 */
export function computeBestEstimate(profile, valuations = [], { today = localDate() } = {}) {
  const requested = STRATEGY_SET.has(profile?.estimate_strategy) ? profile.estimate_strategy : 'blended_median';
  const cutoff = addDays(today, -FRESH_WINDOW_DAYS);

  // Sort valuations newest first (as_of_date DESC, id DESC).
  const sorted = [...valuations].sort((a, b) => {
    if (a.as_of_date !== b.as_of_date) return a.as_of_date < b.as_of_date ? 1 : -1;
    return (b.id ?? 0) - (a.id ?? 0);
  });

  // Keep latest row per source overall, and latest fresh row per source.
  const latestBySource = new Map();
  const freshBySource = new Map();
  for (const v of sorted) {
    if (!latestBySource.has(v.source)) latestBySource.set(v.source, v);
    if (v.as_of_date >= cutoff && !freshBySource.has(v.source)) freshBySource.set(v.source, v);
  }

  if (requested === 'manual_override' && profile?.manual_override_cents != null) {
    const val = profile.manual_override_cents;
    return {
      value_cents: val,
      low_cents: val,
      high_cents: val,
      strategy_requested: requested,
      strategy_used: 'manual_override',
      sources_used: ['manual_override'],
      as_of_date: profile.updated_at ? String(profile.updated_at).slice(0, 10) : today,
      is_stale: false,
      source_count: 1,
    };
  }

  if (requested === 'primary_avm') {
    const avm = freshBySource.get('rentcast') || latestBySource.get('rentcast');
    if (avm) {
      return {
        value_cents: avm.value_cents,
        low_cents: avm.low_cents ?? avm.value_cents,
        high_cents: avm.high_cents ?? avm.value_cents,
        strategy_requested: requested,
        strategy_used: 'primary_avm',
        sources_used: ['rentcast'],
        as_of_date: avm.as_of_date,
        is_stale: avm.as_of_date < cutoff,
        source_count: 1,
      };
    }
  }

  const usingFresh = freshBySource.size > 0;
  const pool = [...(usingFresh ? freshBySource.values() : latestBySource.values())];
  if (!pool.length) {
    return {
      value_cents: null,
      low_cents: null,
      high_cents: null,
      strategy_requested: requested,
      strategy_used: 'blended_median',
      sources_used: [],
      as_of_date: null,
      is_stale: false,
      source_count: 0,
    };
  }

  const values = pool.map((v) => v.value_cents).sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const median =
    values.length % 2 === 1 ? values[mid] : Math.round((values[mid - 1] + values[mid]) / 2);
  const low = Math.min(...pool.map((v) => v.low_cents ?? v.value_cents));
  const high = Math.max(...pool.map((v) => v.high_cents ?? v.value_cents));
  const newestDate = pool.map((v) => v.as_of_date).sort().at(-1) ?? null;

  return {
    value_cents: median,
    low_cents: low,
    high_cents: high,
    strategy_requested: requested,
    strategy_used: 'blended_median',
    sources_used: pool.map((v) => v.source),
    as_of_date: newestDate,
    is_stale: !usingFresh,
    source_count: pool.length,
  };
}

function parseCompsJson(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readProfileRow(db, accountId) {
  return db
    .prepare(
      `SELECT p.*, a.name AS account_name, a.nickname, a.type, a.subtype, a.kind, a.is_hidden
         FROM property_profiles p
         JOIN accounts a ON a.id = p.account_id
        WHERE p.account_id = ?`
    )
    .get(Number(accountId));
}

function readValuationRows(db, accountId) {
  return db
    .prepare(
      `SELECT id, account_id, source, value_cents, low_cents, high_cents, as_of_date, comps_json, notes, created_at
         FROM property_valuations
        WHERE account_id = ?
        ORDER BY as_of_date DESC, id DESC`
    )
    .all(Number(accountId));
}

/**
 * Recomputes the property's Best Estimate and mirrors it into
 * `balance_snapshots` so net worth, Net Worth Over Time, and MCP tools stay
 * synchronized.
 */
export function mirrorPropertySnapshot(db, accountId, { today = localDate(), asOfDate } = {}) {
  const id = Number(accountId);
  const profile = db.prepare('SELECT * FROM property_profiles WHERE account_id = ?').get(id);
  if (!profile) return null;
  const valuations = readValuationRows(db, id);
  const best = computeBestEstimate(profile, valuations, { today });
  const targetDate = asOfDate || today;

  if (best.value_cents != null) {
    db.prepare(
      `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents)
       VALUES (?, ?, ?)
       ON CONFLICT (account_id, as_of_date) DO UPDATE SET
         current_cents = excluded.current_cents,
         recorded_at = datetime('now')`
    ).run(id, targetDate, best.value_cents);
  }
  return best;
}

function hydrateProperty(row, valuationsRaw, accountsById, today) {
  const valuations = valuationsRaw.map((v) => ({
    id: v.id,
    account_id: v.account_id,
    source: v.source,
    value_cents: v.value_cents,
    low_cents: v.low_cents,
    high_cents: v.high_cents,
    as_of_date: v.as_of_date,
    comps: parseCompsJson(v.comps_json),
    notes: v.notes,
    created_at: v.created_at,
  }));
  const best = computeBestEstimate(row, valuations, { today });
  const mortgage =
    row.linked_mortgage_account_id != null ? accountsById.get(row.linked_mortgage_account_id) ?? null : null;
  const mortgageBalanceCents = mortgage?.current_cents ?? 0;
  const estimatedValueCents = best.value_cents;
  const homeEquityCents =
    estimatedValueCents != null ? estimatedValueCents - mortgageBalanceCents : null;

  return {
    id: row.account_id,
    account_id: row.account_id,
    name: row.account_name,
    nickname: row.nickname ?? null,
    display_name: displayName({ nickname: row.nickname, name: row.account_name }),
    address_line1: row.address_line1,
    address_line2: row.address_line2,
    city: row.city,
    state: row.state,
    postal_code: row.postal_code,
    country: row.country,
    formatted_address: formatAddress(row),
    property_type: row.property_type,
    beds: row.beds,
    baths: row.baths,
    sqft: row.sqft,
    year_built: row.year_built,
    purchase_price_cents: row.purchase_price_cents,
    purchase_date: row.purchase_date,
    linked_mortgage_account_id: row.linked_mortgage_account_id,
    linked_mortgage: mortgage
      ? {
          id: mortgage.id,
          name: displayName(mortgage),
          institution: mortgage.institution_name ?? 'Your own account',
          balance_cents: mortgage.current_cents ?? 0,
          balance_date: mortgage.balance_date ?? null,
        }
      : null,
    estimate_strategy: row.estimate_strategy,
    manual_override_cents: row.manual_override_cents,
    avm_auto_refresh: Boolean(row.avm_auto_refresh),
    last_avm_refresh_at: row.last_avm_refresh_at,
    best_estimate: best,
    home_equity_cents: homeEquityCents,
    valuations,
    lookup_links: buildLookupLinks(row),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Lists all visible real-estate properties with Best Estimate and mortgage equity. */
export function listProperties(db, environment, { today = localDate() } = {}) {
  const accounts = listAccounts(db, environment);
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const rows = db
    .prepare(
      `SELECT p.*, a.name AS account_name, a.nickname, a.type, a.subtype, a.kind, a.is_hidden
         FROM property_profiles p
         JOIN accounts a ON a.id = p.account_id
        WHERE a.is_hidden = 0
        ORDER BY p.created_at ASC, p.account_id ASC`
    )
    .all();

  if (!rows.length) return [];
  const allVals = db
    .prepare(
      `SELECT id, account_id, source, value_cents, low_cents, high_cents, as_of_date, comps_json, notes, created_at
         FROM property_valuations
        ORDER BY as_of_date DESC, id DESC`
    )
    .all();
  const valsByAccount = new Map();
  for (const v of allVals) {
    if (!valsByAccount.has(v.account_id)) valsByAccount.set(v.account_id, []);
    valsByAccount.get(v.account_id).push(v);
  }
  return rows.map((row) => hydrateProperty(row, valsByAccount.get(row.account_id) ?? [], accountsById, today));
}

/** Returns one property by account id, or null if not found. */
export function getProperty(db, environment, accountId, { today = localDate() } = {}) {
  const id = Number(accountId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const row = readProfileRow(db, id);
  if (!row || row.is_hidden) return null;
  const accounts = listAccounts(db, environment);
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const vals = readValuationRows(db, id);
  return hydrateProperty(row, vals, accountsById, today);
}

function assertMortgageExists(db, mortgageId) {
  if (mortgageId == null || mortgageId === '') return null;
  const id = Number(mortgageId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new PropertyError('Linked mortgage account must be a valid account id.');
  }
  const acct = db.prepare('SELECT id, kind FROM accounts WHERE id = ?').get(id);
  if (!acct) throw new PropertyError('Selected mortgage account does not exist.');
  if (acct.kind !== 'liability') {
    throw new PropertyError('Linked mortgage must be a loan or liability account.');
  }
  return id;
}

/** Creates a new real-estate account + profile + optional initial valuation. */
export function createProperty(db, payload = {}, { environment = 'production', today = localDate() } = {}) {
  const addressLine1 = cleanText(payload.address_line1, 160, 'Street address', { required: true });
  const addressLine2 = cleanText(payload.address_line2, 80, 'Address line 2') ?? null;
  const city = cleanText(payload.city, 80, 'City', { required: true });
  const state = cleanText(payload.state, 40, 'State', { required: true });
  const postalCode = cleanText(payload.postal_code, 20, 'Postal code', { required: true });
  const country = (cleanText(payload.country, 8, 'Country') ?? 'US').toUpperCase();
  const propertyType = payload.property_type ? String(payload.property_type) : 'single_family';
  if (!PROPERTY_TYPE_SET.has(propertyType)) {
    throw new PropertyError(`Invalid property type "${propertyType}".`);
  }
  const strategy = payload.estimate_strategy ? String(payload.estimate_strategy) : 'blended_median';
  if (!STRATEGY_SET.has(strategy)) {
    throw new PropertyError(`Invalid estimate strategy "${strategy}".`);
  }

  const beds = parseOptionalNumber(payload.beds, 'Bedrooms', { min: 0, max: 100 }) ?? null;
  const baths = parseOptionalNumber(payload.baths, 'Bathrooms', { min: 0, max: 100 }) ?? null;
  const sqft = parseOptionalNumber(payload.sqft, 'Square footage', { integer: true, min: 0, max: 1_000_000 }) ?? null;
  const yearBuilt = parseOptionalNumber(payload.year_built, 'Year built', { integer: true, min: 1600, max: 2100 }) ?? null;
  const purchasePriceCents =
    parseOptionalCentsField(payload, 'purchase_price_cents', 'purchase_price', 'Purchase price') ?? null;
  const purchaseDate = parseOptionalDate(payload.purchase_date, 'Purchase date') ?? null;
  const manualOverrideCents =
    parseOptionalCentsField(payload, 'manual_override_cents', 'manual_override', 'Manual estimate') ?? null;
  const linkedMortgageId = assertMortgageExists(db, payload.linked_mortgage_account_id);
  const autoRefresh = payload.avm_auto_refresh === undefined ? 1 : payload.avm_auto_refresh ? 1 : 0;

  const accountName =
    cleanText(payload.name, 60, 'Property name') || addressLine1.slice(0, 60);

  const initialValueCents = parseOptionalCentsField(
    payload,
    'initial_value_cents',
    'initial_value',
    'Estimated value'
  );
  const initialSource = payload.initial_source ? String(payload.initial_source) : 'manual';
  if (initialValueCents != null && !SOURCE_SET.has(initialSource)) {
    throw new PropertyError(`Invalid valuation source "${initialSource}".`);
  }
  const initialDate = parseOptionalDate(payload.initial_as_of_date, 'Estimate date') ?? today;

  const accountId = db.transaction(() => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO accounts (connection_id, name, type, subtype, kind, manual_institution)
           VALUES (NULL, ?, 'real_estate', 'property', 'asset', 'Real estate')`
        )
        .run(accountName).lastInsertRowid
    );

    db.prepare(
      `INSERT INTO property_profiles (
         account_id, address_line1, address_line2, city, state, postal_code, country,
         property_type, beds, baths, sqft, year_built,
         purchase_price_cents, purchase_date, linked_mortgage_account_id,
         estimate_strategy, manual_override_cents, avm_auto_refresh
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      addressLine1,
      addressLine2,
      city,
      state,
      postalCode,
      country,
      propertyType,
      beds,
      baths,
      sqft,
      yearBuilt,
      purchasePriceCents,
      purchaseDate,
      linkedMortgageId,
      strategy,
      manualOverrideCents,
      autoRefresh
    );

    if (initialValueCents != null) {
      db.prepare(
        `INSERT INTO property_valuations (account_id, source, value_cents, low_cents, high_cents, as_of_date, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, initialSource, initialValueCents, null, null, initialDate, cleanText(payload.initial_notes, 500, 'Notes') ?? null);
    }

    mirrorPropertySnapshot(db, id, { today });
    return id;
  })();

  return getProperty(db, environment, accountId, { today });
}

/** Updates a property profile and refreshes its balance snapshot. */
export function updateProperty(db, accountId, payload = {}, { environment = 'production', today = localDate() } = {}) {
  const id = Number(accountId);
  const existing = readProfileRow(db, id);
  if (!existing) return null;

  const addressLine1 =
    payload.address_line1 !== undefined
      ? cleanText(payload.address_line1, 160, 'Street address', { required: true })
      : existing.address_line1;
  const addressLine2 =
    payload.address_line2 !== undefined
      ? cleanText(payload.address_line2, 80, 'Address line 2')
      : existing.address_line2;
  const city =
    payload.city !== undefined ? cleanText(payload.city, 80, 'City', { required: true }) : existing.city;
  const state =
    payload.state !== undefined ? cleanText(payload.state, 40, 'State', { required: true }) : existing.state;
  const postalCode =
    payload.postal_code !== undefined
      ? cleanText(payload.postal_code, 20, 'Postal code', { required: true })
      : existing.postal_code;
  const country =
    payload.country !== undefined
      ? (cleanText(payload.country, 8, 'Country') ?? 'US').toUpperCase()
      : existing.country;
  const propertyType =
    payload.property_type !== undefined ? String(payload.property_type) : existing.property_type;
  if (!PROPERTY_TYPE_SET.has(propertyType)) {
    throw new PropertyError(`Invalid property type "${propertyType}".`);
  }
  const strategy =
    payload.estimate_strategy !== undefined ? String(payload.estimate_strategy) : existing.estimate_strategy;
  if (!STRATEGY_SET.has(strategy)) {
    throw new PropertyError(`Invalid estimate strategy "${strategy}".`);
  }

  const beds = payload.beds !== undefined ? parseOptionalNumber(payload.beds, 'Bedrooms', { min: 0, max: 100 }) : existing.beds;
  const baths = payload.baths !== undefined ? parseOptionalNumber(payload.baths, 'Bathrooms', { min: 0, max: 100 }) : existing.baths;
  const sqft = payload.sqft !== undefined ? parseOptionalNumber(payload.sqft, 'Square footage', { integer: true, min: 0, max: 1_000_000 }) : existing.sqft;
  const yearBuilt = payload.year_built !== undefined ? parseOptionalNumber(payload.year_built, 'Year built', { integer: true, min: 1600, max: 2100 }) : existing.year_built;
  const parsedPurchase = parseOptionalCentsField(payload, 'purchase_price_cents', 'purchase_price', 'Purchase price');
  const purchasePriceCents = parsedPurchase !== undefined ? parsedPurchase : existing.purchase_price_cents;
  const purchaseDate =
    payload.purchase_date !== undefined ? parseOptionalDate(payload.purchase_date, 'Purchase date') : existing.purchase_date;
  const parsedOverride = parseOptionalCentsField(payload, 'manual_override_cents', 'manual_override', 'Manual override');
  const manualOverrideCents = parsedOverride !== undefined ? parsedOverride : existing.manual_override_cents;
  const linkedMortgageId =
    payload.linked_mortgage_account_id !== undefined
      ? assertMortgageExists(db, payload.linked_mortgage_account_id)
      : existing.linked_mortgage_account_id;
  const autoRefresh =
    payload.avm_auto_refresh !== undefined ? (payload.avm_auto_refresh ? 1 : 0) : existing.avm_auto_refresh;
  const accountName =
    payload.name !== undefined ? cleanText(payload.name, 60, 'Property name', { required: true }) : existing.account_name;

  if (strategy === 'manual_override' && manualOverrideCents == null) {
    throw new PropertyError('Enter a manual override value before selecting manual override.');
  }

  db.transaction(() => {
    if (accountName !== existing.account_name) {
      db.prepare(`UPDATE accounts SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(accountName, id);
    }
    db.prepare(
      `UPDATE property_profiles
          SET address_line1 = ?, address_line2 = ?, city = ?, state = ?, postal_code = ?, country = ?,
              property_type = ?, beds = ?, baths = ?, sqft = ?, year_built = ?,
              purchase_price_cents = ?, purchase_date = ?, linked_mortgage_account_id = ?,
              estimate_strategy = ?, manual_override_cents = ?, avm_auto_refresh = ?,
              updated_at = datetime('now')
        WHERE account_id = ?`
    ).run(
      addressLine1,
      addressLine2,
      city,
      state,
      postalCode,
      country,
      propertyType,
      beds,
      baths,
      sqft,
      yearBuilt,
      purchasePriceCents,
      purchaseDate,
      linkedMortgageId,
      strategy,
      manualOverrideCents,
      autoRefresh,
      id
    );
    mirrorPropertySnapshot(db, id, { today });
  })();

  return getProperty(db, environment, id, { today });
}

/** Records a valuation estimate and mirrors the updated Best Estimate. */
export function addPropertyValuation(db, accountId, payload = {}, { environment = 'production', today = localDate() } = {}) {
  const id = Number(accountId);
  const existing = readProfileRow(db, id);
  if (!existing) return null;

  const source = String(payload.source || 'manual');
  if (!SOURCE_SET.has(source)) {
    throw new PropertyError(`Invalid valuation source "${source}".`);
  }
  const valueCents = parseOptionalCentsField(payload, 'value_cents', 'value', 'Estimated value', { required: true });
  const lowCents = parseOptionalCentsField(payload, 'low_cents', 'low', 'Low estimate') ?? null;
  const highCents = parseOptionalCentsField(payload, 'high_cents', 'high', 'High estimate') ?? null;
  if (lowCents != null && highCents != null && lowCents > highCents) {
    throw new PropertyError('Low estimate cannot exceed high estimate.');
  }
  const asOfDate = parseOptionalDate(payload.as_of_date, 'Valuation date') ?? today;
  const notes = cleanText(payload.notes, 500, 'Notes') ?? null;
  const compsJson = Array.isArray(payload.comps) ? JSON.stringify(payload.comps.slice(0, 10)) : null;

  const valuationId = db.transaction(() => {
    const vid = Number(
      db
        .prepare(
          `INSERT INTO property_valuations (account_id, source, value_cents, low_cents, high_cents, as_of_date, comps_json, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, source, valueCents, lowCents, highCents, asOfDate, compsJson, notes).lastInsertRowid
    );
    if (source === 'rentcast') {
      db.prepare(`UPDATE property_profiles SET last_avm_refresh_at = datetime('now'), updated_at = datetime('now') WHERE account_id = ?`).run(id);
    }
    mirrorPropertySnapshot(db, id, { today });
    // If backdating an estimate and no snapshot exists on that date, record it for history charts.
    if (asOfDate < today) {
      db.prepare(
        `INSERT OR IGNORE INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, ?, ?)`
      ).run(id, asOfDate, valueCents);
    }
    return vid;
  })();

  const property = getProperty(db, environment, id, { today });
  return { valuation_id: valuationId, property };
}

/** Deletes a valuation row and recomputes the property's balance snapshot. */
export function deletePropertyValuation(db, accountId, valuationId, { environment = 'production', today = localDate() } = {}) {
  const id = Number(accountId);
  const vid = Number(valuationId);
  if (!Number.isInteger(id) || !Number.isInteger(vid)) return null;
  const row = db
    .prepare('SELECT id FROM property_valuations WHERE id = ? AND account_id = ?')
    .get(vid, id);
  if (!row) return null;

  db.transaction(() => {
    db.prepare('DELETE FROM property_valuations WHERE id = ? AND account_id = ?').run(vid, id);
    const best = mirrorPropertySnapshot(db, id, { today });
    if (best && best.value_cents == null) {
      db.prepare('DELETE FROM balance_snapshots WHERE account_id = ? AND as_of_date = ?').run(id, today);
    }
  })();

  return getProperty(db, environment, id, { today });
}

/** Deletes a property account (cascades profile, valuations, and balance snapshots). */
export function deleteProperty(db, accountId) {
  const id = Number(accountId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const existing = db.prepare('SELECT account_id FROM property_profiles WHERE account_id = ?').get(id);
  if (!existing) return false;
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  return true;
}

/**
 * Single source of truth for net worth buckets + real-estate equity summary.
 */
export function netWorthBreakdown(db, environment, { manual = null, accountIds = null, today = localDate() } = {}) {
  const chosen = (id) => !accountIds || accountIds.includes(id);
  const accounts = listAccounts(db, environment).filter((a) => chosen(a.id));
  const owedToPeopleCents = manual && !accountIds ? manual.manualEntriesSummary(db)?.loansOutstandingCents ?? 0 : 0;
  const sheet = balanceSheet(accounts, owedToPeopleCents);
  const properties = listProperties(db, environment, { today }).filter((p) => chosen(p.id));
  const totalPropertyValueCents = properties.reduce((s, p) => s + (p.best_estimate.value_cents ?? 0), 0);
  const totalLinkedMortgageCents = properties.reduce((s, p) => s + (p.linked_mortgage?.balance_cents ?? 0), 0);
  const firstSnap = db
    .prepare(
      `SELECT MIN(b.as_of_date) AS starts_on
         FROM balance_snapshots b
         JOIN accounts a ON a.id = b.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE a.is_hidden = 0 AND (a.connection_id IS NULL OR c.environment = ?)`
    )
    .get(environment);

  return {
    as_of: today,
    history_starts_on: firstSnap?.starts_on ?? null,
    ...sheet,
    real_estate_summary: {
      property_count: properties.length,
      estimated_value_cents: totalPropertyValueCents,
      linked_mortgage_balance_cents: totalLinkedMortgageCents,
      home_equity_cents: totalPropertyValueCents - totalLinkedMortgageCents,
    },
  };
}

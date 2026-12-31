/**
 * Credit score snapshots, optional credit-report factor summaries, and live
 * credit utilization metrics computed directly from connected card accounts.
 *
 * Kept pure JS and free of Node-only imports so the browser demo bundle runs
 * on sql.js without shims. Never stores SSNs, DOBs, or identity documents.
 */
import { accountsDetailed } from './reports.js';
import { inCurrency, mainCurrency } from './currency.js';
import { localDate } from './sync.js';

export const BUREAUS = Object.freeze(['experian', 'equifax', 'transunion', 'other']);
export const BUREAU_LABELS = Object.freeze({
  experian: 'Experian',
  equifax: 'Equifax',
  transunion: 'TransUnion',
  other: 'Other',
});

export const SCORE_MODELS = Object.freeze(['fico_8', 'fico_9', 'vantagescore_3', 'vantagescore_4', 'other']);
export const MODEL_LABELS = Object.freeze({
  fico_8: 'FICO 8',
  fico_9: 'FICO 9',
  vantagescore_3: 'VantageScore 3.0',
  vantagescore_4: 'VantageScore 4.0',
  other: 'Other',
});

export const ANNUAL_REPORT_INFO = Object.freeze({
  url: 'https://www.annualcreditreport.com',
  cadence: 'weekly',
  note: 'Check your Equifax, Experian, and TransUnion credit reports for free every week at AnnualCreditReport.com.',
});

export class CreditProfileError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INT_RE = /^\d+$/;

// ---------------------------------------------------------------------------
// Pluggable provider interface (Phase 2 hook — no network calls in Phase 1)

const providers = new Map();

/**
 * Registers a future consumer credit or structured-report provider plugin.
 * Providers expose metadata only through `listCreditProviders()`.
 */
export function registerCreditProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new CreditProfileError('Credit provider must be an object.');
  }
  const id = typeof provider.id === 'string' ? provider.id.trim() : '';
  const name = typeof provider.name === 'string' ? provider.name.trim() : '';
  if (!id || !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(id)) {
    throw new CreditProfileError('Credit provider id must be lowercase alphanumeric (max 50 characters).');
  }
  if (!name || name.length > 100) {
    throw new CreditProfileError('Credit provider name is required (max 100 characters).');
  }
  const caps = Array.isArray(provider.capabilities)
    ? provider.capabilities.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim())
    : [];
  const entry = {
    id,
    name,
    capabilities: Object.freeze([...new Set(caps)]),
    fetchProfile: typeof provider.fetchProfile === 'function' ? provider.fetchProfile : null,
  };
  providers.set(id, entry);
  return { id: entry.id, name: entry.name, capabilities: [...entry.capabilities] };
}

export function unregisterCreditProvider(id) {
  return providers.delete(String(id));
}

export function listCreditProviders() {
  return [...providers.values()].map((p) => ({
    id: p.id,
    name: p.name,
    capabilities: [...p.capabilities],
  }));
}

// ---------------------------------------------------------------------------
// Score bands & validation helpers

/** Plain-language credit score band (standard FICO-aligned ranges). */
export function scoreBandInfo(score) {
  if (score == null || !Number.isFinite(Number(score))) return { label: '—', key: 'none' };
  const s = Number(score);
  if (s >= 800) return { label: 'Exceptional', key: 'exceptional' };
  if (s >= 740) return { label: 'Very good', key: 'very_good' };
  if (s >= 670) return { label: 'Good', key: 'good' };
  if (s >= 580) return { label: 'Fair', key: 'fair' };
  return { label: 'Poor', key: 'poor' };
}

export function scoreBand(score) {
  return scoreBandInfo(score).label;
}

function utilizationBand(u) {
  if (u == null) return null;
  if (u <= 0.1) return 'Excellent';
  if (u <= 0.3) return 'Good';
  if (u <= 0.5) return 'Fair';
  if (u <= 0.7) return 'High';
  return 'Very high';
}

function checkDate(value, field = 'as_of_date') {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new CreditProfileError(`${field} must be a date like 2026-11-30.`);
  }
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
    throw new CreditProfileError(`${field} must be a valid calendar date.`);
  }
  return value;
}

function checkBureau(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!BUREAUS.includes(v)) {
    throw new CreditProfileError(`bureau must be one of: ${BUREAUS.join(', ')}.`);
  }
  return v;
}

function checkModel(value, { defaultValue = null } = {}) {
  if ((value == null || value === '') && defaultValue) return defaultValue;
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!SCORE_MODELS.includes(v)) {
    throw new CreditProfileError(`model must be one of: ${SCORE_MODELS.join(', ')}.`);
  }
  return v;
}

function checkScore(value) {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!INT_RE.test(trimmed)) throw new CreditProfileError('score must be a whole number between 300 and 850.');
    n = Number(trimmed);
  } else {
    throw new CreditProfileError('score must be a whole number between 300 and 850.');
  }
  if (!Number.isInteger(n) || n < 300 || n > 850) {
    throw new CreditProfileError('score must be a whole number between 300 and 850.');
  }
  return n;
}

function checkText(value, field, { max = 200 } = {}) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new CreditProfileError(`${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new CreditProfileError(`${field} is too long (max ${max} characters).`);
  return trimmed || null;
}

function checkOptionalPercent(value, field) {
  if (value == null || value === '') return null;
  const n = typeof value === 'string' ? Number(value.trim().replace(/%$/, '')) : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new CreditProfileError(`${field} must be a number between 0 and 100.`);
  }
  return Math.round(n * 100) / 100;
}

function checkOptionalNonNegInt(value, field, { max = 1200 } = {}) {
  if (value == null || value === '') return null;
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!INT_RE.test(trimmed)) throw new CreditProfileError(`${field} must be a whole number of 0 or more.`);
    n = Number(trimmed);
  } else {
    throw new CreditProfileError(`${field} must be a whole number of 0 or more.`);
  }
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new CreditProfileError(`${field} must be a whole number between 0 and ${max}.`);
  }
  return n;
}

function decorateScore(row) {
  if (!row) return undefined;
  const band = scoreBandInfo(row.score);
  return {
    ...row,
    band: band.label,
    band_key: band.key,
    bureau_label: BUREAU_LABELS[row.bureau] ?? row.bureau,
    model_label: MODEL_LABELS[row.model] ?? row.model,
  };
}

function decorateFactors(row) {
  if (!row) return undefined;
  return {
    ...row,
    bureau_label: BUREAU_LABELS[row.bureau] ?? row.bureau,
  };
}

// ---------------------------------------------------------------------------
// Credit scores CRUD

export function getCreditScore(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return undefined;
  return decorateScore(db.prepare('SELECT * FROM credit_scores WHERE id = ?').get(numId));
}

export function listCreditScores(db, { bureau, model, limit = 500 } = {}) {
  const where = [];
  const params = {};
  if (bureau) {
    where.push('bureau = @bureau');
    params.bureau = checkBureau(bureau);
  }
  if (model) {
    where.push('model = @model');
    params.model = checkModel(model);
  }
  params.limit = Math.min(Math.max(Number(limit) || 500, 1), 5000);
  const rows = db
    .prepare(
      `SELECT * FROM credit_scores ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY as_of_date DESC, id DESC LIMIT @limit`
    )
    .all(params);
  return rows.map(decorateScore);
}

export function addCreditScore(db, fields = {}) {
  const row = {
    as_of_date: checkDate(fields.as_of_date, 'as_of_date'),
    score: checkScore(fields.score),
    bureau: checkBureau(fields.bureau),
    model: checkModel(fields.model, { defaultValue: 'fico_8' }),
    source: checkText(fields.source, 'source', { max: 100 }),
    notes: checkText(fields.notes, 'notes', { max: 1000 }),
  };
  const info = db
    .prepare(
      `INSERT INTO credit_scores (as_of_date, score, bureau, model, source, notes)
       VALUES (@as_of_date, @score, @bureau, @model, @source, @notes)`
    )
    .run(row);
  return getCreditScore(db, Number(info.lastInsertRowid));
}

export function updateCreditScore(db, id, fields = {}) {
  const existing = getCreditScore(db, id);
  if (!existing) return undefined;
  const sets = {};
  if (fields.as_of_date !== undefined) sets.as_of_date = checkDate(fields.as_of_date, 'as_of_date');
  if (fields.score !== undefined) sets.score = checkScore(fields.score);
  if (fields.bureau !== undefined) sets.bureau = checkBureau(fields.bureau);
  if (fields.model !== undefined) sets.model = checkModel(fields.model);
  if (fields.source !== undefined) sets.source = checkText(fields.source, 'source', { max: 100 });
  if (fields.notes !== undefined) sets.notes = checkText(fields.notes, 'notes', { max: 1000 });
  const cols = Object.keys(sets);
  if (cols.length) {
    db.prepare(
      `UPDATE credit_scores SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`
    ).run({ ...sets, id: existing.id });
  }
  return getCreditScore(db, existing.id);
}

export function deleteCreditScore(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return false;
  return db.prepare('DELETE FROM credit_scores WHERE id = ?').run(numId).changes > 0;
}

// ---------------------------------------------------------------------------
// Credit report factors CRUD

export function getCreditFactors(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return undefined;
  return decorateFactors(db.prepare('SELECT * FROM credit_factors WHERE id = ?').get(numId));
}

export function listCreditFactors(db, { bureau, limit = 200 } = {}) {
  const where = [];
  const params = {};
  if (bureau) {
    where.push('bureau = @bureau');
    params.bureau = checkBureau(bureau);
  }
  params.limit = Math.min(Math.max(Number(limit) || 200, 1), 2000);
  const rows = db
    .prepare(
      `SELECT * FROM credit_factors ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY as_of_date DESC, id DESC LIMIT @limit`
    )
    .all(params);
  return rows.map(decorateFactors);
}

export function addCreditFactors(db, fields = {}) {
  const row = {
    as_of_date: checkDate(fields.as_of_date, 'as_of_date'),
    bureau: checkBureau(fields.bureau),
    on_time_payment_pct: checkOptionalPercent(fields.on_time_payment_pct, 'on_time_payment_pct'),
    oldest_account_months: checkOptionalNonNegInt(fields.oldest_account_months, 'oldest_account_months', { max: 1200 }),
    average_account_months: checkOptionalNonNegInt(fields.average_account_months, 'average_account_months', { max: 1200 }),
    hard_inquiries_2y: checkOptionalNonNegInt(fields.hard_inquiries_2y, 'hard_inquiries_2y', { max: 200 }),
    derogatory_marks: checkOptionalNonNegInt(fields.derogatory_marks, 'derogatory_marks', { max: 200 }),
    notes: checkText(fields.notes, 'notes', { max: 1000 }),
  };
  const info = db
    .prepare(
      `INSERT INTO credit_factors (
         as_of_date, bureau, on_time_payment_pct, oldest_account_months,
         average_account_months, hard_inquiries_2y, derogatory_marks, notes
       ) VALUES (
         @as_of_date, @bureau, @on_time_payment_pct, @oldest_account_months,
         @average_account_months, @hard_inquiries_2y, @derogatory_marks, @notes
       )`
    )
    .run(row);
  return getCreditFactors(db, Number(info.lastInsertRowid));
}

export function updateCreditFactors(db, id, fields = {}) {
  const existing = getCreditFactors(db, id);
  if (!existing) return undefined;
  const sets = {};
  if (fields.as_of_date !== undefined) sets.as_of_date = checkDate(fields.as_of_date, 'as_of_date');
  if (fields.bureau !== undefined) sets.bureau = checkBureau(fields.bureau);
  if (fields.on_time_payment_pct !== undefined) {
    sets.on_time_payment_pct = checkOptionalPercent(fields.on_time_payment_pct, 'on_time_payment_pct');
  }
  if (fields.oldest_account_months !== undefined) {
    sets.oldest_account_months = checkOptionalNonNegInt(fields.oldest_account_months, 'oldest_account_months', { max: 1200 });
  }
  if (fields.average_account_months !== undefined) {
    sets.average_account_months = checkOptionalNonNegInt(fields.average_account_months, 'average_account_months', { max: 1200 });
  }
  if (fields.hard_inquiries_2y !== undefined) {
    sets.hard_inquiries_2y = checkOptionalNonNegInt(fields.hard_inquiries_2y, 'hard_inquiries_2y', { max: 200 });
  }
  if (fields.derogatory_marks !== undefined) {
    sets.derogatory_marks = checkOptionalNonNegInt(fields.derogatory_marks, 'derogatory_marks', { max: 200 });
  }
  if (fields.notes !== undefined) sets.notes = checkText(fields.notes, 'notes', { max: 1000 });
  const cols = Object.keys(sets);
  if (cols.length) {
    db.prepare(
      `UPDATE credit_factors SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`
    ).run({ ...sets, id: existing.id });
  }
  return getCreditFactors(db, existing.id);
}

export function deleteCreditFactors(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return false;
  return db.prepare('DELETE FROM credit_factors WHERE id = ?').run(numId).changes > 0;
}

// ---------------------------------------------------------------------------
// Unified credit profile summary (scores + factors + live card utilization)

/**
 * Combines recorded credit scores and report factors with live utilization,
 * limits, balances, and upcoming due dates computed from connected cards.
 * Live totals use the exact same math as `overview().selection` in reports.js.
 */
export function getCreditProfile(db, environment, { today = localDate() } = {}) {
  const scores = listCreditScores(db, { limit: 5000 });
  const trend = [...scores].reverse();
  const factors = listCreditFactors(db, { limit: 2000 });

  const latestByBureau = {};
  for (const s of scores) {
    if (!latestByBureau[s.bureau]) {
      // Compare with the previous reading from the same bureau & model when available.
      const prev = scores.find((other) => other.id !== s.id && other.bureau === s.bureau && other.model === s.model) ?? null;
      latestByBureau[s.bureau] = {
        ...s,
        previous_score: prev?.score ?? null,
        delta: prev ? s.score - prev.score : null,
      };
    }
  }

  const latestFactorsByBureau = {};
  for (const f of factors) {
    if (!latestFactorsByBureau[f.bureau]) latestFactorsByBureau[f.bureau] = f;
  }

  // Live metrics directly from accountsDetailed (matches overview().selection exactly).
  const allAccounts = accountsDetailed(db, environment);
  const rawCards = allAccounts.filter((a) => a.is_card);
  const summedCards = inCurrency(rawCards, mainCurrency(allAccounts));
  const totalRevolvingDebtCents = summedCards.reduce((s, c) => s + (c.balance_cents ?? 0), 0);
  const totalCreditLimitCents = summedCards.reduce((s, c) => s + (c.credit_limit_cents ?? 0), 0);
  const overallUtilization = totalCreditLimitCents > 0
    ? Math.round((totalRevolvingDebtCents / totalCreditLimitCents) * 1000) / 1000
    : null;

  const cards = rawCards
    .map((c) => ({
      id: c.id,
      display_name: c.display_name,
      nickname: c.nickname,
      institution: c.institution,
      mask: c.mask,
      balance_cents: c.balance_cents,
      credit_limit_cents: c.credit_limit_cents,
      utilization: c.utilization,
      utilization_band: utilizationBand(c.utilization),
      purchase_apr: c.card_details?.purchase_apr ?? null,
      minimum_payment_cents: c.card_details?.minimum_payment_cents ?? null,
      last_statement_balance_cents: c.card_details?.last_statement_balance_cents ?? null,
      next_payment_due_date: c.card_details?.next_payment_due_date ?? null,
      is_overdue: c.card_details?.is_overdue ?? null,
    }))
    .sort((a, b) => {
      if (a.utilization == null && b.utilization != null) return 1;
      if (a.utilization != null && b.utilization == null) return -1;
      if (a.utilization !== b.utilization) return (b.utilization ?? 0) - (a.utilization ?? 0);
      return (b.balance_cents ?? 0) - (a.balance_cents ?? 0);
    });

  const upcomingDueDates = cards
    .filter((c) => c.next_payment_due_date && c.next_payment_due_date >= today)
    .map((c) => ({
      account_id: c.id,
      display_name: c.display_name,
      due_date: c.next_payment_due_date,
      minimum_payment_cents: c.minimum_payment_cents,
      statement_balance_cents: c.last_statement_balance_cents,
    }))
    .sort((x, y) => x.due_date.localeCompare(y.due_date));

  const overdueCount = cards.filter((c) => c.is_overdue === true).length;

  return {
    as_of: today,
    bureaus: BUREAUS.map((value) => ({ value, label: BUREAU_LABELS[value] })),
    models: SCORE_MODELS.map((value) => ({ value, label: MODEL_LABELS[value] })),
    latest_score: scores[0] ?? null,
    latest_by_bureau: latestByBureau,
    scores,
    trend,
    latest_factors: factors[0] ?? null,
    latest_factors_by_bureau: latestFactorsByBureau,
    factors,
    live: {
      card_count: rawCards.length,
      total_revolving_debt_cents: totalRevolvingDebtCents,
      total_credit_limit_cents: totalCreditLimitCents,
      overall_utilization: overallUtilization,
      utilization_band: utilizationBand(overallUtilization),
      overdue_count: overdueCount,
      cards,
      upcoming_due_dates: upcomingDueDates,
    },
    providers: listCreditProviders(),
    annual_report: ANNUAL_REPORT_INFO,
  };
}

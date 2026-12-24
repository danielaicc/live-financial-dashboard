// Manual entries: money that never passes through a linked account, such as
// a relative paying a bill for you, or cash someone gave you.
//
//   loan = to be repaid. What is still owed counts as debt.
//   gift = not repaid.
//
// This module is the one place that reads and writes the manual entry tables
// (see src/db/migrations/002_manual_entries.sql). The web app and the MCP
// server both go through it. Amounts are positive integer cents.

export const ENTRY_TYPES = ['loan', 'gift'];

export class ManualEntryError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function checkDate(value, field = 'date') {
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new ManualEntryError(`${field} must be a date like 2026-09-01.`);
  }
  return value;
}

/**
 * Accepts either amountCents (integer) or amount (dollars, number or string
 * like "1,234.56" or "$5000") and returns positive integer cents.
 */
const MAX_MANUAL_AMOUNT_CENTS = 1_000_000_000_000; // $10 billion

export function toCents({ amountCents, amount }) {
  let cents;
  if (amountCents != null) {
    cents = Number(amountCents);
  } else if (amount != null) {
    const n = typeof amount === 'string' ? Number(amount.replace(/[$,\s]/g, '')) : Number(amount);
    cents = Math.round(n * 100);
  }
  if (!Number.isInteger(cents) || cents <= 0) {
    throw new ManualEntryError('Amount must be a positive number of dollars, like 5000 or 1234.56.');
  }
  if (cents > MAX_MANUAL_AMOUNT_CENTS) {
    throw new ManualEntryError('Amount is too large. Please double-check the number.');
  }
  return cents;
}

function checkText(value, field, { required = false, max = 200 } = {}) {
  if (value == null || value === '') {
    if (required) throw new ManualEntryError(`${field} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw new ManualEntryError(`${field} must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new ManualEntryError(`${field} is required.`);
  if (trimmed.length > max) throw new ManualEntryError(`${field} is too long (max ${max} characters).`);
  return trimmed || null;
}

function checkType(value) {
  if (!ENTRY_TYPES.includes(value)) throw new ManualEntryError('type must be "loan" (to be repaid) or "gift" (not repaid).');
  return value;
}

/** Normalizes a category to Plaid's style, e.g. "education" -> "EDUCATION". */
function checkCategory(value) {
  const text = checkText(value, 'category', { max: 60 });
  return text ? text.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '') || null : null;
}

const ENTRY_SELECT = `
  SELECT e.id, e.entry_type AS type, e.date, e.amount_cents, e.currency, e.counterparty,
         e.description, e.category, e.notes, e.created_at, e.updated_at,
         COALESCE(r.repaid_cents, 0) AS repaid_cents,
         COALESCE(r.repayment_count, 0) AS repayment_count,
         CASE WHEN e.entry_type = 'loan'
              THEN MAX(e.amount_cents - COALESCE(r.repaid_cents, 0), 0) ELSE 0 END AS outstanding_cents
    FROM manual_entries e
    LEFT JOIN (SELECT entry_id, SUM(amount_cents) AS repaid_cents, COUNT(*) AS repayment_count
                 FROM manual_entry_repayments GROUP BY entry_id) r ON r.entry_id = e.id`;

/** One entry with its repayments, or undefined. */
export function getManualEntry(db, id) {
  const entry = db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(Number(id));
  if (!entry) return undefined;
  entry.repayments = db
    .prepare('SELECT id, date, amount_cents, notes, created_at FROM manual_entry_repayments WHERE entry_id = ? ORDER BY date, id')
    .all(entry.id);
  return entry;
}

/**
 * Entries, newest first. Filters: type ('loan'|'gift'), counterparty (exact,
 * case-insensitive), from/to (YYYY-MM-DD, inclusive), openOnly (loans with
 * money still owed).
 */
export function listManualEntries(db, { type, counterparty, from, to, openOnly = false, limit = 500 } = {}) {
  const where = [];
  const params = {};
  if (type) {
    where.push('e.entry_type = @type');
    params.type = checkType(type);
  }
  if (counterparty) {
    where.push('e.counterparty = @counterparty COLLATE NOCASE');
    params.counterparty = String(counterparty).trim();
  }
  if (from) {
    where.push('e.date >= @from');
    params.from = checkDate(from, 'from');
  }
  if (to) {
    where.push('e.date <= @to');
    params.to = checkDate(to, 'to');
  }
  if (openOnly === true || openOnly === 'true') {
    where.push(`e.entry_type = 'loan' AND e.amount_cents > COALESCE(r.repaid_cents, 0)`);
  }
  params.limit = Math.min(Math.max(Number(limit) || 500, 1), 5000);
  const entries = db
    .prepare(`${ENTRY_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.date DESC, e.id DESC LIMIT @limit`)
    .all(params);
  if (!entries.length) return entries;
  const byEntry = new Map();
  for (const r of db
    .prepare('SELECT id, entry_id, date, amount_cents, notes, created_at FROM manual_entry_repayments ORDER BY date, id')
    .all()) {
    const list = byEntry.get(r.entry_id) ?? [];
    list.push({ id: r.id, date: r.date, amount_cents: r.amount_cents, notes: r.notes, created_at: r.created_at });
    byEntry.set(r.entry_id, list);
  }
  return entries.map((e) => ({ ...e, repayments: byEntry.get(e.id) ?? [] }));
}

/**
 * Adds an entry and returns it.
 * Fields: type, date, amount (dollars) or amountCents, counterparty,
 * description, optional category and notes.
 */
export function addManualEntry(db, fields = {}) {
  const row = {
    type: checkType(fields.type),
    date: checkDate(fields.date),
    amountCents: toCents(fields),
    counterparty: checkText(fields.counterparty, 'counterparty (who paid or gave it)', { required: true, max: 100 }),
    description: checkText(fields.description, 'description', { required: true }),
    category: checkCategory(fields.category),
    notes: checkText(fields.notes, 'notes', { max: 1000 }),
  };
  const { id } = db
    .prepare(
      `INSERT INTO manual_entries (entry_type, date, amount_cents, counterparty, description, category, notes)
       VALUES (@type, @date, @amountCents, @counterparty, @description, @category, @notes) RETURNING id`
    )
    .get(row);
  return getManualEntry(db, id);
}

/** Changes some fields of an entry and returns it (undefined if not found). */
export function updateManualEntry(db, id, fields = {}) {
  const existing = getManualEntry(db, id);
  if (!existing) return undefined;
  const sets = {};
  if (fields.type !== undefined) sets.entry_type = checkType(fields.type);
  if (fields.date !== undefined) sets.date = checkDate(fields.date);
  if (fields.amount !== undefined || fields.amountCents !== undefined) sets.amount_cents = toCents(fields);
  if (fields.counterparty !== undefined) {
    sets.counterparty = checkText(fields.counterparty, 'counterparty (who paid or gave it)', { required: true, max: 100 });
  }
  if (fields.description !== undefined) sets.description = checkText(fields.description, 'description', { required: true });
  if (fields.category !== undefined) sets.category = checkCategory(fields.category);
  if (fields.notes !== undefined) sets.notes = checkText(fields.notes, 'notes', { max: 1000 });
  if ((sets.entry_type ?? existing.type) === 'gift' && existing.repayment_count > 0) {
    throw new ManualEntryError('This loan has repayments. Remove them before changing it to a gift.');
  }
  const cols = Object.keys(sets);
  if (cols.length) {
    db.prepare(
      `UPDATE manual_entries SET ${cols.map((c) => `${c} = @${c}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`
    ).run({ ...sets, id: existing.id });
  }
  return getManualEntry(db, existing.id);
}

/** Deletes an entry and its repayments. Returns true if something was deleted. */
export function deleteManualEntry(db, id) {
  return db.prepare('DELETE FROM manual_entries WHERE id = ?').run(Number(id)).changes > 0;
}

/**
 * Records a repayment against a loan and returns the updated loan.
 * Fields: date, amount (dollars) or amountCents, optional notes.
 */
export function addRepayment(db, entryId, fields = {}) {
  const entry = getManualEntry(db, entryId);
  if (!entry) throw new ManualEntryError('Entry not found.');
  if (entry.type !== 'loan') throw new ManualEntryError('Only loans can have repayments; gifts are not repaid.');
  const amountCents = toCents(fields);
  if (amountCents > entry.outstanding_cents) {
    const owed = (entry.outstanding_cents / 100).toLocaleString('en-US', { style: 'currency', currency: entry.currency || 'USD' });
    throw new ManualEntryError(
      `That is more than the ${owed} still owed on this loan.`
    );
  }
  db.prepare('INSERT INTO manual_entry_repayments (entry_id, date, amount_cents, notes) VALUES (?, ?, ?, ?)').run(
    entry.id,
    checkDate(fields.date),
    amountCents,
    checkText(fields.notes, 'notes', { max: 1000 })
  );
  return getManualEntry(db, entry.id);
}

/** Deletes one repayment. Returns true if something was deleted. */
export function deleteRepayment(db, repaymentId) {
  return db.prepare('DELETE FROM manual_entry_repayments WHERE id = ?').run(Number(repaymentId)).changes > 0;
}

/**
 * Totals for the big picture:
 *   loansOutstandingCents is money still owed (count it as debt),
 *   byCounterparty breaks it down per person,
 *   byCategory shows what the money paid for (e.g. EDUCATION).
 */
export function manualEntriesSummary(db, { from, to } = {}) {
  const entries = listManualEntries(db, { from, to, limit: 5000 });
  const summary = {
    entryCount: entries.length,
    giftsTotalCents: 0,
    loansTotalCents: 0,
    loansRepaidCents: 0,
    loansOutstandingCents: 0,
    byCounterparty: [],
    byCategory: [],
  };
  const people = new Map();
  const categories = new Map();
  for (const e of entries) {
    const key = e.counterparty.toLowerCase();
    const p = people.get(key) ?? { counterparty: e.counterparty, giftsCents: 0, loansCents: 0, repaidCents: 0, outstandingCents: 0 };
    const c = categories.get(e.category ?? '') ?? { category: e.category, giftsCents: 0, loansCents: 0 };
    if (e.type === 'gift') {
      summary.giftsTotalCents += e.amount_cents;
      p.giftsCents += e.amount_cents;
      c.giftsCents += e.amount_cents;
    } else {
      summary.loansTotalCents += e.amount_cents;
      summary.loansRepaidCents += e.repaid_cents;
      summary.loansOutstandingCents += e.outstanding_cents;
      p.loansCents += e.amount_cents;
      p.repaidCents += e.repaid_cents;
      p.outstandingCents += e.outstanding_cents;
      c.loansCents += e.amount_cents;
    }
    people.set(key, p);
    categories.set(e.category ?? '', c);
  }
  summary.byCounterparty = [...people.values()].sort((a, b) => b.outstandingCents - a.outstandingCents || a.counterparty.localeCompare(b.counterparty));
  summary.byCategory = [...categories.values()].sort((a, b) => b.giftsCents + b.loansCents - (a.giftsCents + a.loansCents));
  return summary;
}

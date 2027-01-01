/**
 * Fixing what the bank got wrong: a transaction's category, shop name and
 * note, rules that repeat a fix ("always do this for Costco"), the list of
 * transactions worth checking, transactions typed in by hand, and undo.
 *
 * Nothing here overwrites what the bank sent. Fixes sit in their own columns
 * and CORRECTED_TRANSACTIONS (classification.js) decides which value counts:
 * the person's own choice, then the first matching rule, then the bank's.
 */
import { mainCurrency } from './currency.js';
import {
  CATEGORY_OPTIONS,
  CORRECTED_TRANSACTIONS,
  IS_INTEREST,
  IS_RETURNED_PAYMENT,
  VISIBLE_SQL,
  addDays,
  categoryLabel,
} from './classification.js';
import { displayName } from './accountSettings.js';
import { localDate } from './localDate.js';

const MAX_RULES = 300;
const HISTORY_KEPT = 50;
const TO_CHECK_DAYS = 365;

export class CorrectionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const FROM = `FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id LEFT JOIN connections c ON c.id = a.connection_id`;
const FIELDS = `t.id, t.account_id, t.source, t.date, t.amount_cents, t.currency, t.description, t.merchant_name, t.pending, t.note,
  t.category_primary, t.category_detailed, t.category_source, t.category_rule_id, t.category_choice, t.user_merchant_name,
  t.bank_category_primary, t.bank_category_detailed, t.bank_merchant_name,
  a.name AS account_real_name, a.nickname AS account_nickname, a.mask AS account_mask, a.connection_id,
  COALESCE(NULLIF(c.nickname, ''), c.institution_name, a.manual_institution) AS institution_name`;

const shape = ({ account_real_name: name, account_nickname: nickname, ...t }) => ({
  ...t,
  account_name: displayName({ name, nickname, mask: t.account_mask, institution_name: t.institution_name }),
});

export function getTransaction(db, environment, id) {
  const row = db.prepare(`SELECT ${FIELDS} ${FROM} WHERE ${VISIBLE_SQL} AND t.id = @id`).get({ environment, id: Number(id) });
  return row ? shape(row) : null;
}

function requireTransaction(db, environment, id) {
  const t = getTransaction(db, environment, id);
  if (!t) throw new CorrectionError('Transaction not found.', 404);
  return t;
}

// ---------------------------------------------------------------------------
// Checking what was typed

const text = (value, max, name) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (s.length > max) throw new CorrectionError(`Keep the ${name} to ${max} characters or fewer.`);
  return s || null;
};

const KNOWN_CATEGORIES = new Map(
  CATEGORY_OPTIONS.flatMap((p) => [
    [p.category, { primary: p.category, detailed: null }],
    ...p.detailed.map((d) => [d.category, { primary: p.category, detailed: d.category }]),
  ])
);

/** Turns a category code into { primary, detailed }. Only known codes, or ones the bank already uses. */
export function parseCategory(db, value) {
  const code = String(value ?? '').trim().toUpperCase();
  const known = KNOWN_CATEGORIES.get(code);
  if (known) return known;
  const used = code
    ? db.prepare('SELECT category_primary, category_detailed FROM transactions WHERE category_detailed = ? OR category_primary = ? LIMIT 1').get(code, code)
    : null;
  if (!used?.category_primary) throw new CorrectionError('Pick a category from the list.');
  return { primary: used.category_primary, detailed: used.category_detailed === code ? code : null };
}

// ---------------------------------------------------------------------------
// Rules: which one applies to a transaction

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

function ruleMatches(rule, t) {
  if (rule.account_id != null && rule.account_id !== t.account_id) return false;
  const wanted = norm(rule.match_value);
  if (!wanted) return false;
  return rule.match_field === 'merchant' ? norm(t.merchant_name) === wanted : norm(t.description).includes(wanted);
}

/** What the rules say about one transaction (as the bank sent it). The first match wins, separately for category and name. */
function outcome(rules, t) {
  const out = { category_rule_id: null, rule_category_primary: null, rule_category_detailed: null, rule_merchant_name: null };
  for (const rule of rules) {
    const wantsCategory = rule.category_primary && !out.rule_category_primary;
    const wantsName = rule.merchant_name && !out.rule_merchant_name;
    if (!(wantsCategory || wantsName) || !ruleMatches(rule, t)) continue;
    if (wantsCategory) {
      out.category_rule_id = rule.id;
      out.rule_category_primary = rule.category_primary;
      out.rule_category_detailed = rule.category_detailed;
    }
    if (wantsName) out.rule_merchant_name = rule.merchant_name;
    if (out.rule_category_primary && out.rule_merchant_name) break;
  }
  return out;
}

const OUTCOME_KEYS = ['category_rule_id', 'rule_category_primary', 'rule_category_detailed', 'rule_merchant_name'];

const ruleRows = (db) => db.prepare('SELECT * FROM category_rules ORDER BY position, id').all();

const describeMatch = (r) => (r.match_field === 'merchant' ? r.match_value : `anything containing "${r.match_value}"`);

export function listRules(db) {
  const accounts = new Map(db.prepare('SELECT id, name, nickname, mask, manual_institution AS institution_name FROM accounts').all().map((a) => [a.id, displayName(a)]));
  const counts = new Map(
    db.prepare('SELECT category_rule_id AS id, COUNT(*) AS n FROM transactions WHERE category_rule_id IS NOT NULL AND category_choice IS NULL GROUP BY category_rule_id')
      .all()
      .map((r) => [r.id, r.n])
  );
  return ruleRows(db).map((r) => ({
    ...r,
    category: r.category_detailed ?? r.category_primary,
    category_label: r.category_primary ? categoryLabel(r.category_detailed ?? r.category_primary) : null,
    account_name: r.account_id == null ? null : accounts.get(r.account_id) ?? null,
    transaction_count: counts.get(r.id) ?? 0,
  }));
}

/**
 * Works out again what the rules say, and saves only what changed. Limit it
 * with `importBatchId` or `providerIds` (bank transaction ids from `source`) after new
 * transactions arrive. Returns how many transactions now look different.
 */
export function applyRules(db, { importBatchId = null, source = 'plaid', providerIds = null, transactionId = null } = {}) {
  const rules = ruleRows(db);
  const where = [];
  const params = {};
  if (importBatchId != null) {
    where.push('import_batch_id = @importBatchId');
    params.importBatchId = importBatchId;
  }
  if (providerIds != null) {
    where.push('source = @source AND provider_transaction_id IN (SELECT value FROM json_each(@providerIds))');
    params.source = source;
    params.providerIds = JSON.stringify(providerIds);
  }
  if (transactionId != null) {
    where.push('id = @transactionId');
    params.transactionId = transactionId;
  }
  // With no rules, only rows an old rule touched can need a change.
  if (!rules.length) where.push('(rule_category_primary IS NOT NULL OR rule_merchant_name IS NOT NULL)');
  const rows = db
    .prepare(`SELECT id, account_id, description, merchant_name, category_choice, user_merchant_name, ${OUTCOME_KEYS.join(', ')} FROM transactions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`)
    .all(params);
  const save = db.prepare(
    `UPDATE transactions SET category_rule_id = @category_rule_id, rule_category_primary = @rule_category_primary,
            rule_category_detailed = @rule_category_detailed, rule_merchant_name = @rule_merchant_name, updated_at = datetime('now')
      WHERE id = @id`
  );
  let changed = 0;
  for (const t of rows) {
    const next = outcome(rules, t);
    if (OUTCOME_KEYS.every((k) => next[k] === t[k])) continue;
    save.run({ ...next, id: t.id });
    const sameCategory = t.category_choice
      || (next.rule_category_primary === t.rule_category_primary && next.rule_category_detailed === t.rule_category_detailed);
    const sameName = t.user_merchant_name || next.rule_merchant_name === t.rule_merchant_name;
    if (!sameCategory || !sameName) changed++;
  }
  return changed;
}

/** Shows rows that are not saved yet (an import preview) with the category the rules will give them. */
export function previewRules(db, accountId, rows) {
  const rules = ruleRows(db);
  if (!rules.length) return rows;
  return rows.map((r) => {
    const o = outcome(rules, { account_id: Number(accountId), description: r.description, merchant_name: null });
    return o.rule_category_primary ? { ...r, category_primary: o.rule_category_primary, category_detailed: o.rule_category_detailed } : r;
  });
}

function parseRule(db, input = {}) {
  const field = input.match_field;
  if (field !== 'merchant' && field !== 'description') throw new CorrectionError('Choose whether the rule matches a shop name or words in the description.');
  const value = text(input.match_value, 120, 'text to match');
  // One or two letters would match nearly everything.
  if (!value || (field === 'description' && value.length < 3)) throw new CorrectionError('Type at least 3 letters for the rule to look for.');
  let accountId = null;
  if (input.account_id != null && input.account_id !== '') {
    accountId = Number(input.account_id);
    if (!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(accountId)) throw new CorrectionError('That account was not found.', 404);
  }
  const category = input.category ? parseCategory(db, input.category) : null;
  const name = text(input.merchant_name, 80, 'name');
  if (!category && !name) throw new CorrectionError('Pick a category or a name for the rule to set.');
  return {
    match_field: field,
    match_value: value,
    account_id: accountId,
    category_primary: category?.primary ?? null,
    category_detailed: category?.detailed ?? null,
    merchant_name: name,
  };
}

const sameMatch = (a, b) =>
  a.match_field === b.match_field && norm(a.match_value) === norm(b.match_value) && (a.account_id ?? null) === (b.account_id ?? null);

/** The rules as they would be with `rule` saved. The newest rule goes first; one for the same shop is replaced. */
function rulesWith(rules, rule, id = null) {
  if (id != null) {
    if (!rules.some((r) => r.id === id)) throw new CorrectionError('Rule not found.', 404);
    if (rules.some((r) => r.id !== id && sameMatch(r, rule))) throw new CorrectionError('Another rule already looks for exactly this. Edit that one instead.', 409);
    return { target: id, next: rules.map((r) => (r.id === id ? { ...r, ...rule } : r)) };
  }
  const existing = rules.find((r) => sameMatch(r, rule));
  const merged = existing
    ? {
        ...existing,
        ...(rule.category_primary ? { category_primary: rule.category_primary, category_detailed: rule.category_detailed } : {}),
        ...(rule.merchant_name ? { merchant_name: rule.merchant_name } : {}),
      }
    : { id: null, ...rule };
  return { target: existing?.id ?? null, next: [merged, ...rules.filter((r) => r !== existing)] };
}

/**
 * What saving a rule would do to transactions already here, without saving:
 * how many match, which would change, and how many keep a choice made by hand.
 */
export function previewRule(db, environment, input, { id = null, sampleSize = 50 } = {}) {
  const rule = parseRule(db, input);
  const rules = ruleRows(db);
  const { next } = rulesWith(rules, rule, id == null ? null : Number(id));
  // Compare against how the transaction looks today, by hand choices and all.
  const rows = db.prepare(`SELECT ${FIELDS}, t.rule_category_primary ${FROM} WHERE ${VISIBLE_SQL} ORDER BY t.date DESC, t.id DESC`).all({ environment });
  let matched = 0;
  let kept = 0;
  const changes = [];
  for (const row of rows) {
    const bank = { account_id: row.account_id, description: row.description, merchant_name: row.bank_merchant_name };
    const hits = ruleMatches(rule, bank);
    if (hits) matched++;
    const o = outcome(next, bank);
    const primary = row.category_choice ? row.category_primary : o.rule_category_primary ?? row.bank_category_primary;
    const detailed = row.category_choice ? row.category_detailed : o.rule_category_primary ? o.rule_category_detailed : row.bank_category_detailed;
    const name = row.user_merchant_name ?? o.rule_merchant_name ?? row.bank_merchant_name;
    if (hits && row.category_choice && rule.category_primary
      && (row.category_primary !== rule.category_primary || row.category_detailed !== rule.category_detailed)) kept++;
    if (primary === row.category_primary && detailed === row.category_detailed && name === row.merchant_name) continue;
    changes.push({
      id: row.id,
      date: row.date,
      amount_cents: row.amount_cents,
      currency: row.currency,
      description: row.description,
      before: { name: row.merchant_name ?? row.description, category: categoryLabel(row.category_detailed ?? row.category_primary) },
      after: { name: name ?? row.description, category: categoryLabel(detailed ?? primary) },
    });
  }
  const replaced = id == null ? rules.find((r) => sameMatch(r, rule)) : null;
  return {
    summary: ruleSummary(rule),
    replaces: replaced ? ruleSummary(replaced) : null,
    matched, will_change: changes.length, kept_by_hand: kept, changes: changes.slice(0, sampleSize),
  };
}

// ---------------------------------------------------------------------------
// History and undo

const HAND_COLUMNS = ['category_choice', 'user_category_primary', 'user_category_detailed', 'user_merchant_name', 'note'];

const handState = (db, ids) =>
  db.prepare(`SELECT id, created_at, provider_transaction_id, ${HAND_COLUMNS.join(', ')} FROM transactions WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));

/**
 * Runs `fn` in one go, remembering how things were first so it can be undone.
 * `ids` are transactions changed by hand; `rules` says whether rules change.
 * `fn` returns a one-line summary of what was done.
 */
function recorded(db, { ids = [], rules = false }, fn) {
  return db.transaction(() => {
    const before = { transactions: handState(db, ids), rules: rules ? ruleRows(db) : null };
    const summary = fn();
    const changed = rules ? applyRules(db) : 0;
    const changeId = Number(
      db.prepare('INSERT INTO correction_history (summary, before_json) VALUES (?, ?)').run(summary, JSON.stringify(before)).lastInsertRowid
    );
    db.prepare('DELETE FROM correction_history WHERE id <= ?').run(changeId - HISTORY_KEPT);
    return { change_id: changeId, summary, changed_by_rules: changed };
  })();
}

export function listChanges(db) {
  return db.prepare('SELECT id, summary, created_at, undone_at FROM correction_history ORDER BY id DESC LIMIT 20').all();
}

/** Puts things back as they were before a change. Newer changes to the same things must be undone first. */
export function undoChange(db, id) {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM correction_history WHERE id = ?').get(Number(id));
    if (!row) throw new CorrectionError('That change can no longer be undone.', 404);
    if (row.undone_at) throw new CorrectionError('That change was already undone.', 409);
    const before = JSON.parse(row.before_json);
    const touched = new Set(before.transactions.map((t) => t.id));
    for (const later of db.prepare('SELECT before_json FROM correction_history WHERE id > ? AND undone_at IS NULL').all(row.id)) {
      const l = JSON.parse(later.before_json);
      if ((before.rules && l.rules) || l.transactions.some((t) => touched.has(t.id))) {
        throw new CorrectionError('You changed this again afterwards. Undo the newer change first.', 409);
      }
    }
    // SQLite can reuse the id of a deleted transaction, so check it is still the same one.
    const restore = db.prepare(
      `UPDATE transactions SET ${HAND_COLUMNS.map((c) => `${c} = @${c}`).join(', ')}, updated_at = datetime('now')
        WHERE id = @id AND created_at = @created_at AND provider_transaction_id IS @provider_transaction_id`
    );
    for (const t of before.transactions) restore.run(t);
    if (before.rules) {
      const accounts = new Set(db.prepare('SELECT id FROM accounts').pluck().all());
      db.prepare('DELETE FROM category_rules').run();
      const insert = db.prepare(
        `INSERT INTO category_rules (id, position, match_field, match_value, account_id, category_primary, category_detailed, merchant_name, created_at, updated_at)
         VALUES (@id, @position, @match_field, @match_value, @account_id, @category_primary, @category_detailed, @merchant_name, @created_at, @updated_at)`
      );
      for (const r of before.rules) if (r.account_id == null || accounts.has(r.account_id)) insert.run(r);
      applyRules(db);
    }
    db.prepare(`UPDATE correction_history SET undone_at = datetime('now') WHERE id = ?`).run(row.id);
    return { undone: true, summary: row.summary };
  })();
}

/**
 * For the bank sync: reads corrections on pending transactions that `incoming`
 * replaces, and returns a function that puts them on the posted ones.
 */
export function carryCorrections(db, connectionId, incoming) {
  const replaced = new Map(incoming.filter((t) => t.pending_transaction_id).map((t) => [t.pending_transaction_id, t.transaction_id]));
  if (!replaced.size) return () => {};
  const mine = `source = 'plaid' AND account_id IN (SELECT id FROM accounts WHERE connection_id = @connectionId)`;
  const untouched = '(category_choice IS NULL AND user_merchant_name IS NULL AND note IS NULL)';
  const corrected = db
    .prepare(`SELECT provider_transaction_id, ${HAND_COLUMNS.join(', ')} FROM transactions
               WHERE ${mine} AND NOT ${untouched} AND provider_transaction_id IN (SELECT value FROM json_each(@ids))`)
    .all({ connectionId, ids: JSON.stringify([...replaced.keys()]) });
  return () => {
    const save = db.prepare(
      `UPDATE transactions SET ${HAND_COLUMNS.map((c) => `${c} = @${c}`).join(', ')}
        WHERE ${mine} AND ${untouched} AND provider_transaction_id = @postedId`
    );
    for (const { provider_transaction_id: pendingId, ...hand } of corrected) {
      save.run({ ...hand, connectionId, postedId: replaced.get(pendingId) });
    }
  };
}

// ---------------------------------------------------------------------------
// Saving rules

function writeRuleOrder(db, ids) {
  const set = db.prepare('UPDATE category_rules SET position = ? WHERE id = ? AND position <> ?');
  ids.forEach((id, i) => set.run(i + 1, id, i + 1));
}

/** Saves a rule (inside a transaction) and returns its id. */
function writeRule(db, rule, id = null) {
  const rules = ruleRows(db);
  const { target, next } = rulesWith(rules, rule, id);
  const saved = next.find((r) => r.id === target);
  let ruleId = target;
  if (target == null) {
    if (rules.length >= MAX_RULES) throw new CorrectionError(`You can have up to ${MAX_RULES} rules. Delete one you no longer need first.`);
    ruleId = Number(
      db.prepare(
        `INSERT INTO category_rules (position, match_field, match_value, account_id, category_primary, category_detailed, merchant_name)
         VALUES (0, @match_field, @match_value, @account_id, @category_primary, @category_detailed, @merchant_name)`
      ).run(rule).lastInsertRowid
    );
  } else {
    const { match_field, match_value, account_id, category_primary, category_detailed, merchant_name } = saved;
    db.prepare(
      `UPDATE category_rules SET match_field = @match_field, match_value = @match_value, account_id = @account_id,
              category_primary = @category_primary, category_detailed = @category_detailed, merchant_name = @merchant_name,
              updated_at = datetime('now') WHERE id = @id`
    ).run({ match_field, match_value, account_id, category_primary, category_detailed, merchant_name, id: target });
  }
  writeRuleOrder(db, next.map((r) => r.id ?? ruleId));
  return ruleId;
}

const ruleSummary = (rule) => {
  const parts = [];
  if (rule.category_primary) parts.push(categoryLabel(rule.category_detailed ?? rule.category_primary));
  if (rule.merchant_name) parts.push(`named "${rule.merchant_name}"`);
  return `${describeMatch(rule)} is always ${parts.join(', ')}`;
};

export function saveRule(db, input, { id = null } = {}) {
  const rule = parseRule(db, input);
  let ruleId;
  const change = recorded(db, { rules: true }, () => {
    ruleId = writeRule(db, rule, id == null ? null : Number(id));
    return `${id == null ? 'Rule' : 'Rule changed'}: ${ruleSummary(rule)}`;
  });
  return { ...change, rule: listRules(db).find((r) => r.id === ruleId) };
}

export function deleteRule(db, id) {
  const rule = db.prepare('SELECT * FROM category_rules WHERE id = ?').get(Number(id));
  if (!rule) throw new CorrectionError('Rule not found.', 404);
  return recorded(db, { rules: true }, () => {
    db.prepare('DELETE FROM category_rules WHERE id = ?').run(rule.id);
    return `Rule deleted: ${ruleSummary(rule)}`;
  });
}

/** Puts the rules in the order given. When two rules match, the higher one wins. */
export function orderRules(db, ids) {
  const current = ruleRows(db).map((r) => r.id);
  const wanted = Array.isArray(ids) ? ids.map(Number) : [];
  if (wanted.length !== current.length || new Set(wanted).size !== wanted.length || !current.every((id) => wanted.includes(id))) {
    throw new CorrectionError('The rules changed meanwhile. Reload the page and try again.', 409);
  }
  return recorded(db, { rules: true }, () => {
    writeRuleOrder(db, wanted);
    return 'Changed the order of your rules';
  });
}

// ---------------------------------------------------------------------------
// Which words a rule should look for

// Words card networks and payment apps put in front of the shop's name.
const NOISE = /^(?:(?:SQ|TST|PY|SP|PAYPAL|PP|GOOGLE|APL\*?PAY|CKE|IN|EB|FS|DD) ?\*|(?:POS|DEBIT|CREDIT|CARD|CHECKCARD|PURCHASE|RECURRING|PENDING|VISA|PAYMENT|AUTHORIZED|ON|TO|DBT|CRD|\d[\d/-]*)\s)\s*/i;

/**
 * The rule to suggest for "always do this": the shop's name when the bank
 * gives one, otherwise the steady part of the description, without the store
 * number or city that changes every time.
 */
export function suggestMatch(t) {
  const merchant = 'bank_merchant_name' in t ? t.bank_merchant_name : t.merchant_name;
  if (merchant) return { match_field: 'merchant', match_value: merchant };
  const full = String(t.description ?? '').replace(/\s+/g, ' ').trim();
  let rest = full;
  while (NOISE.test(rest)) rest = rest.replace(NOISE, '');
  const steady = (/^[^\d#*]+/.exec(rest)?.[0] ?? '').trim().split(' ').slice(0, 3).join(' ').replace(/[\s\-.,:/]+$/, '');
  const letters = steady.replace(/[^\p{L}]/gu, '').length;
  return { match_field: 'description', match_value: (letters >= 4 ? steady : full).slice(0, 120) };
}

// ---------------------------------------------------------------------------
// Correcting a transaction

/** Everything the "fix this" screen needs for one transaction. */
export function transactionForFixing(db, environment, id) {
  const t = requireTransaction(db, environment, id);
  return {
    transaction: t,
    suggested_match: suggestMatch(t),
    can_edit: t.source === 'manual',
  };
}

function saveByHand(db, t, { category, merchantName, note }) {
  const next = { id: t.id };
  if (category !== undefined) {
    next.category_choice = category ? 'user' : null;
    next.user_category_primary = category?.primary ?? null;
    next.user_category_detailed = category?.detailed ?? null;
  }
  if (merchantName !== undefined) next.user_merchant_name = merchantName;
  if (note !== undefined) next.note = note;
  const columns = Object.keys(next).filter((k) => k !== 'id');
  if (!columns.length) return;
  db.prepare(`UPDATE transactions SET ${columns.map((c) => `${c} = @${c}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`).run(next);
}

/** Checks a correction. What was left out stays undefined, which means "leave it alone". */
function parseCorrection(db, input) {
  const category = input.category === undefined ? undefined : parseCategory(db, input.category);
  const merchantName = input.merchant_name === undefined ? undefined : text(input.merchant_name, 80, 'name');
  const note = input.note === undefined ? undefined : text(input.note, 500, 'note');
  if (category === undefined && merchantName === undefined && note === undefined) throw new CorrectionError('Nothing to save.');
  return { category, merchantName, note };
}

/** What a correction would do to one transaction, without saving: { transaction, before, after }, with only what it sets. */
export function previewCorrection(db, environment, id, input) {
  const t = requireTransaction(db, environment, id);
  const { category, merchantName, note } = parseCorrection(db, input);
  const now = currentValues(t);
  const after = {};
  if (category !== undefined) after.category = category.detailed ?? category.primary;
  if (merchantName !== undefined) after.merchant_name = merchantName;
  if (note !== undefined) after.note = note;
  return { transaction: t, before: Object.fromEntries(Object.keys(after).map((k) => [k, now[k]])), after };
}

/** The three things a correction can set, as they are now. */
export const currentValues = (t) => ({ category: t.category_detailed ?? t.category_primary, merchant_name: t.merchant_name, note: t.note });

/** Corrects several transactions as one change, so one undo takes it all back. `items`: [{ id, category, merchant_name, note }]. */
export function correctTransactions(db, environment, items, summary) {
  const work = items.map(({ id, ...input }) => {
    const t = requireTransaction(db, environment, id);
    return { t, correction: parseCorrection(db, input) };
  });
  return recorded(db, { ids: work.map(({ t }) => t.id) }, () => {
    for (const { t, correction } of work) saveByHand(db, t, correction);
    return summary;
  });
}

/** The most transactions one change can cover. */
const MANY_MAX = 500;

/** One category for several transactions, as one change with one undo. */
export function correctMany(db, environment, transactionIds, categoryCode) {
  const ids = Array.isArray(transactionIds) ? [...new Set(transactionIds.map(Number))] : [];
  if (!ids.length || !ids.every(Number.isInteger)) throw new CorrectionError('Choose at least one transaction.');
  if (ids.length > MANY_MAX) throw new CorrectionError(`Choose up to ${MANY_MAX} transactions at a time.`);
  const { category } = parseCorrection(db, { category: categoryCode });
  if (!category) throw new CorrectionError('Choose a category.');
  const label = categoryLabel(category.detailed ?? category.primary);
  return correctTransactions(db, environment, ids.map((id) => ({ id, category: categoryCode })), `${ids.length} transaction${ids.length === 1 ? '' : 's'}: ${label}`);
}

/**
 * Saves a correction. Leave out what should stay as it is: `category` (a
 * code), `merchant_name` ('' = the bank's name again), `note` ('' = none).
 * With `rule` ({ match_field, match_value, account_id }) the category and
 * name are also used for every matching transaction, past and future.
 */
export function correctTransaction(db, environment, id, input = {}) {
  const t = requireTransaction(db, environment, id);
  const { category, note, ...parsed } = parseCorrection(db, input);
  const merchantName = parsed.merchantName === t.bank_merchant_name ? null : parsed.merchantName;

  const rule = input.rule
    ? parseRule(db, { ...input.rule, category: input.category, merchant_name: merchantName })
    : null;
  const label = merchantName || t.merchant_name || t.description;
  const change = recorded(db, { ids: [t.id], rules: Boolean(rule) }, () => {
    const covered = rule && ruleMatches(rule, { ...t, merchant_name: t.bank_merchant_name });
    if (rule) writeRule(db, rule);
    // The rule takes over from an earlier choice by hand on this transaction.
    saveByHand(db, t, {
      category: covered && category ? null : category,
      merchantName: covered && merchantName ? null : merchantName,
      note,
    });
    if (rule) return `Rule: ${ruleSummary(rule)}`;
    if (category) return `${label}: ${categoryLabel(category.detailed ?? category.primary)}`;
    if (merchantName !== undefined) return merchantName ? `Renamed ${t.merchant_name || t.description} to ${merchantName}` : `${label}: the bank's name again`;
    return note ? `Note on ${label}` : `Note removed from ${label}`;
  });
  return { ...change, transaction: getTransaction(db, environment, t.id) };
}

/** "Go back to the bank's category", even when a rule says otherwise. */
export function resetCategory(db, environment, id) {
  const t = requireTransaction(db, environment, id);
  const change = recorded(db, { ids: [t.id] }, () => {
    saveByHand(db, t, { category: null });
    db.prepare(`UPDATE transactions SET category_choice = CASE WHEN rule_category_primary IS NULL THEN NULL ELSE 'bank' END WHERE id = ?`).run(t.id);
    return `${t.merchant_name || t.description}: the bank's category again`;
  });
  return { ...change, transaction: getTransaction(db, environment, t.id) };
}

// ---------------------------------------------------------------------------
// The "to check" list

// No category at all, or the bank itself says it is unsure (Plaid's LOW).
// Skips anything already settled by a person or a rule.
const UNCERTAIN = `t.category_choice IS NULL AND t.category_source = 'bank' AND t.pending = 0
  AND NOT ${IS_INTEREST} AND NOT ${IS_RETURNED_PAYMENT}
  AND (t.category_primary IS NULL OR t.category_primary = 'UNCATEGORIZED'
    OR (t.source = 'plaid' AND json_valid(t.raw_json)
        AND json_extract(t.raw_json, '$.personal_finance_category.confidence_level') = 'LOW'))`;

/** Uncertain transactions from the last year, grouped by shop, biggest first, so each is fixed once. */
export function toCheck(db, environment, { today = localDate(), limit = 50 } = {}) {
  const rows = db
    .prepare(`SELECT ${FIELDS} ${FROM} WHERE ${VISIBLE_SQL} AND t.date >= @from AND ${UNCERTAIN} ORDER BY t.date DESC, t.id DESC`)
    .all({ environment, from: addDays(today, -TO_CHECK_DAYS) });
  const groups = new Map();
  for (const row of rows) {
    const match = suggestMatch(row);
    const key = `${match.match_field}|${norm(match.match_value)}|${row.currency}`; // never add up two currencies
    let g = groups.get(key);
    if (!g) {
      const t = shape(row);
      g = {
        key,
        label: t.merchant_name ?? match.match_value,
        guess: t.category_primary ? categoryLabel(t.category_detailed ?? t.category_primary) : null,
        account_name: t.account_name,
        latest: t,
        count: 0,
        money_in_cents: 0,
        money_out_cents: 0,
        transaction_ids: [],
      };
      groups.set(key, g);
    }
    g.count++;
    if (row.amount_cents > 0) g.money_in_cents += row.amount_cents;
    else g.money_out_cents -= row.amount_cents;
    g.transaction_ids.push(row.id);
  }
  const size = (g) => g.money_in_cents + g.money_out_cents;
  const sorted = [...groups.values()].sort((a, b) => size(b) - size(a));
  return { total_groups: sorted.length, total_transactions: rows.length, groups: sorted.slice(0, limit) };
}

/** "This is fine": keeps the bank's category and takes the transactions off the list. */
export function confirmCategories(db, environment, transactionIds) {
  const ids = Array.isArray(transactionIds) ? transactionIds.map(Number).filter(Number.isInteger) : [];
  const visible = db
    .prepare(`SELECT t.id, COALESCE(t.merchant_name, t.description) AS name ${FROM}
               WHERE ${VISIBLE_SQL} AND t.category_choice IS NULL AND t.id IN (SELECT value FROM json_each(@ids))`)
    .all({ environment, ids: JSON.stringify(ids) });
  if (!visible.length) throw new CorrectionError('Those transactions are already settled. Reload the page.', 409);
  return recorded(db, { ids: visible.map((v) => v.id) }, () => {
    db.prepare(`UPDATE transactions SET category_choice = 'bank', updated_at = datetime('now') WHERE id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(visible.map((v) => v.id)));
    return `${visible[0].name}: left as it is`;
  });
}

// ---------------------------------------------------------------------------
// Transactions typed in by hand

const TYPED_ACCOUNT = `a.connection_id IS NULL AND a.type IN ('depository', 'credit')`;

/** Accounts a person can type transactions into. A linked bank sends its own, so typing there would count twice. */
export function accountsForTyping(db) {
  return db.prepare(`SELECT a.id, a.name, a.nickname, a.mask, a.manual_institution AS institution_name FROM accounts a WHERE a.is_hidden = 0 AND ${TYPED_ACCOUNT} ORDER BY a.id`)
    .all()
    .map((a) => ({ id: a.id, name: displayName(a) }));
}

/** The "Cash" account, made the first time it is needed. It has no balance, so net worth is unchanged. */
function cashAccount(db, environment) {
  const found = db.prepare(`SELECT id FROM accounts WHERE connection_id IS NULL AND subtype = 'cash' AND is_hidden = 0 ORDER BY id`).pluck().get();
  if (found != null) return found;
  // In the currency the totals use, or adding cash would change which one that is.
  const currency = mainCurrency(
    db.prepare(`SELECT a.currency FROM accounts a LEFT JOIN connections c ON c.id = a.connection_id WHERE ${VISIBLE_SQL}`).all({ environment })
  );
  return Number(
    db.prepare(`INSERT INTO accounts (connection_id, name, type, subtype, kind, currency) VALUES (NULL, 'Cash', 'depository', 'cash', 'asset', ?)`).run(currency).lastInsertRowid
  );
}

function parseTyped(db, input) {
  const date = String(input.date ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    throw new CorrectionError('Pick a date.');
  }
  const raw = String(input.amount ?? '').trim().replace(/^\$\s*/, '');
  if (!/^(?:\d{1,9}|\d{1,3}(?:,\d{3}){1,2})(?:\.\d{1,2})?$/.test(raw)) throw new CorrectionError('Type an amount like 25 or 25.50.');
  const cents = Math.round(Number(raw.replace(/,/g, '')) * 100);
  if (!cents) throw new CorrectionError('Type an amount above zero.');
  const description = text(input.description, 120, 'description');
  if (!description) throw new CorrectionError('Say what it was for, like "Farmers market".');
  let accountId = null;
  if (input.account_id != null && input.account_id !== '' && input.account_id !== 'cash') {
    accountId = Number(input.account_id);
    if (!db.prepare(`SELECT 1 FROM accounts a WHERE a.id = ? AND ${TYPED_ACCOUNT}`).get(accountId)) {
      throw new CorrectionError('Pick Cash or an account you added yourself. Linked banks send their own transactions.');
    }
  }
  return { date, amount_cents: input.direction === 'in' ? cents : -cents, description, account_id: accountId };
}

export function addTransaction(db, environment, input = {}) {
  const typed = parseTyped(db, input);
  const category = input.category ? parseCategory(db, input.category) : null;
  const note = text(input.note, 500, 'note');
  const id = db.transaction(() => {
    const accountId = typed.account_id ?? cashAccount(db, environment);
    const newId = Number(
      db.prepare(
        `INSERT INTO transactions (account_id, source, date, amount_cents, currency, description, pending, note,
                                   category_choice, user_category_primary, user_category_detailed)
         VALUES (@accountId, 'manual', @date, @amount_cents, (SELECT currency FROM accounts WHERE id = @accountId), @description, 0, @note,
                 @choice, @primary, @detailed)`
      ).run({
        accountId, date: typed.date, amount_cents: typed.amount_cents, description: typed.description, note,
        choice: category ? 'user' : null, primary: category?.primary ?? null, detailed: category?.detailed ?? null,
      }).lastInsertRowid
    );
    applyRules(db, { transactionId: newId });
    return newId;
  })();
  return getTransaction(db, environment, id);
}

function requireTyped(db, environment, id) {
  const t = requireTransaction(db, environment, id);
  if (t.source !== 'manual') throw new CorrectionError('Only transactions you typed in can be changed this way.', 409);
  return t;
}

/** Changes the date, amount, description or account of a transaction typed in by hand. */
export function updateTransaction(db, environment, id, input = {}) {
  const t = requireTyped(db, environment, id);
  const typed = parseTyped(db, {
    date: t.date,
    amount: (Math.abs(t.amount_cents) / 100).toFixed(2),
    direction: t.amount_cents > 0 ? 'in' : 'out',
    description: t.description,
    account_id: t.account_id,
    ...input,
  });
  db.transaction(() => {
    db.prepare(
      `UPDATE transactions SET date = @date, amount_cents = @amount_cents, description = @description, account_id = @account_id,
              updated_at = datetime('now') WHERE id = @id`
    ).run({ ...typed, account_id: typed.account_id ?? cashAccount(db, environment), id: t.id });
    applyRules(db, { transactionId: t.id });
  })();
  return getTransaction(db, environment, t.id);
}

export function deleteTransaction(db, environment, id) {
  const t = requireTyped(db, environment, id);
  db.prepare('DELETE FROM transactions WHERE id = ?').run(t.id);
  return { deleted: true };
}

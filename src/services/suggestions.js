/**
 * "AI suggests, you approve". An AI app can only save a suggestion here; it
 * has no effect until the person approves it in the signed-in dashboard, and
 * the approved change can be undone like any other (corrections.js).
 *
 * Suggestions cover categories, names, notes and rules. Never add a kind that
 * moves money, deletes anything, or touches passwords, keys or settings.
 *
 * What the person approves is what they saw: a suggestion is never edited
 * after it is saved, and a transaction that changed since is left alone.
 *
 * Runs on Node, Cloudflare and in the browser demo: plain SQL, no Node imports.
 */
import { categoryLabel } from './classification.js';
import {
  CorrectionError,
  correctTransactions,
  currentValues,
  getTransaction,
  previewCorrection,
  previewRule,
  saveRule,
} from './corrections.js';

export const MAX_CHANGES = 200;
const MAX_WAITING = 20;
const DECIDED_KEPT = 50;
const PERMISSION = 'suggest';

// ---------------------------------------------------------------------------
// The permission: off until the person turns it on

export const suggestionsAllowed = (db) =>
  Boolean(db.prepare('SELECT 1 FROM ai_permissions WHERE name = ?').get(PERMISSION));

/** Turning it off stops new suggestions. Ones already waiting can still be approved or dismissed. */
export function allowSuggestions(db, on) {
  if (on) db.prepare('INSERT INTO ai_permissions (name) VALUES (?) ON CONFLICT (name) DO NOTHING').run(PERMISSION);
  else db.prepare('DELETE FROM ai_permissions WHERE name = ?').run(PERMISSION);
}

// ---------------------------------------------------------------------------
// Saving a suggestion (called by the AI tools)

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Text is cleaned by the caller (src/mcp/suggest-tools.js) before it gets here. */
function save(db, { kind, title, payload, app, reason }) {
  if (!suggestionsAllowed(db)) {
    throw new CorrectionError('The owner has not allowed AI apps to suggest changes. They can turn it on in the dashboard, under Banks & sync, Connect an AI app.', 403);
  }
  const json = JSON.stringify(payload);
  const same = db.prepare(`SELECT id, title FROM ai_suggestions WHERE status = 'waiting' AND kind = ? AND payload_json = ?`).get(kind, json);
  if (same) return same;
  const waiting = db.prepare(`SELECT COUNT(*) FROM ai_suggestions WHERE status = 'waiting'`).pluck().get();
  if (waiting >= MAX_WAITING) {
    throw new CorrectionError(`${MAX_WAITING} suggestions are already waiting. Ask the owner to review those in the dashboard first.`, 409);
  }
  const id = Number(
    db.prepare('INSERT INTO ai_suggestions (kind, title, payload_json, app_name, reason) VALUES (?, ?, ?, ?, ?)')
      .run(kind, title, json, app || 'An AI app', reason || null).lastInsertRowid
  );
  return { id, title };
}

const fingerprint = (t) => [t.account_id, t.date, t.amount_cents, t.description];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Suggests new categories, names or notes for transactions. `changes`: [{ id, category, merchant_name, note }]. */
export function suggestChanges(db, environment, { changes, app, reason }) {
  if (changes.length > MAX_CHANGES) throw new CorrectionError(`Suggest ${MAX_CHANGES} transactions or fewer at a time.`);
  if (new Set(changes.map((c) => c.id)).size !== changes.length) throw new CorrectionError('List each transaction once.');
  const items = [];
  const accounts = new Set();
  for (const { id, ...set } of changes) {
    let p;
    try {
      p = previewCorrection(db, environment, id, set);
    } catch (err) {
      if (err instanceof CorrectionError) throw new CorrectionError(`${err.message} (transaction ${id})`, err.status);
      throw err;
    }
    // Only what would really change, so the list the person reads is short and true.
    const keys = Object.keys(p.after).filter((k) => (p.after[k] ?? null) !== (p.before[k] ?? null));
    if (!keys.length) continue;
    const only = (o) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));
    items.push({ id: p.transaction.id, was: fingerprint(p.transaction), before: only(p.before), after: only(p.after) });
    accounts.add(p.transaction.account_id);
  }
  if (!items.length) throw new CorrectionError('Those transactions already look like that. There is nothing to change.', 409);
  const categories = new Set(items.map((i) => i.after.category));
  const [category] = categories;
  const title = categories.size === 1 && category
    ? `Move ${plural(items.length, 'transaction')} to ${categoryLabel(category)}`
    : `Change ${plural(items.length, 'transaction')}`;
  return {
    ...save(db, { kind: 'transactions', title, payload: { items }, app, reason }),
    change_count: items.length,
    already_so_count: changes.length - items.length,
    account_ids: [...accounts],
  };
}

/** Suggests an "always do this" rule. `rule` is what saveRule takes. */
export function suggestRule(db, environment, { rule, app, reason }) {
  const p = previewRule(db, environment, rule);
  // Without a match there is no before and after to show, and the text is probably wrong.
  if (!p.matched) throw new CorrectionError('No transaction here matches that. Check the text with search_transactions.');
  return {
    ...save(db, { kind: 'rule', title: p.summary, payload: { rule }, app, reason }),
    change_count: p.will_change,
    matching_count: p.matched,
    kept_by_hand_count: p.kept_by_hand,
  };
}

/** What became of the latest suggestions, for AI apps. */
export function recentSuggestions(db, { limit = 20 } = {}) {
  return db
    .prepare(`SELECT s.id AS suggestion_id, s.title,
                     CASE WHEN h.undone_at IS NOT NULL THEN 'undone' ELSE s.status END AS status,
                     s.created_at, s.decided_at
                FROM ai_suggestions s LEFT JOIN correction_history h ON h.id = s.change_id
               ORDER BY s.id DESC LIMIT ?`)
    .all(limit);
}

// ---------------------------------------------------------------------------
// Reviewing (the signed-in dashboard only)

/** The suggestions waiting, newest first, without working out what they would change. */
export const waitingSuggestions = (db) =>
  db.prepare(`SELECT id, kind, title, app_name, reason, created_at, payload_json FROM ai_suggestions WHERE status = 'waiting' ORDER BY id DESC`).all();

/** One suggested change next to how the transaction looks now. `state` is 'ready' only if nothing changed since. */
function reviewItem(db, environment, item) {
  const t = getTransaction(db, environment, item.id);
  if (!t || !same(fingerprint(t), item.was)) return { id: item.id, state: 'gone' };
  const now = currentValues(t);
  const matches = (values) => Object.keys(values).every((k) => (now[k] ?? null) === values[k]);
  return {
    id: item.id,
    state: matches(item.after) ? 'done' : matches(item.before) ? 'ready' : 'changed',
    name: t.merchant_name ?? t.description,
    description: t.description,
    date: t.date,
    amount_cents: t.amount_cents,
    currency: t.currency,
    account_name: t.account_name,
    category_by_hand: t.category_source === 'you' && 'category' in item.after,
    before: item.before,
    after: item.after,
  };
}

const reviewItems = (db, environment, payload) => payload.items.map((i) => reviewItem(db, environment, i));

/** Everything the person needs to decide on each waiting suggestion. */
export function listSuggestions(db, environment) {
  return waitingSuggestions(db).map(({ payload_json: json, ...s }) => {
    const payload = JSON.parse(json);
    if (s.kind === 'transactions') return { ...s, items: reviewItems(db, environment, payload) };
    try {
      return { ...s, effect: previewRule(db, environment, payload.rule, { sampleSize: MAX_CHANGES }) };
    } catch (err) {
      if (!(err instanceof CorrectionError)) throw err;
      return { ...s, effect: null }; // e.g. its account was deleted
    }
  });
}

function requireWaiting(db, id) {
  const s = db.prepare('SELECT * FROM ai_suggestions WHERE id = ?').get(Number(id));
  if (!s) throw new CorrectionError('That suggestion was not found.', 404);
  if (s.status !== 'waiting') throw new CorrectionError('That suggestion was already dealt with. Reload the page.', 409);
  return s;
}

function decide(db, id, status, changeId = null) {
  db.prepare(`UPDATE ai_suggestions SET status = ?, change_id = ?, decided_at = datetime('now') WHERE id = ?`).run(status, changeId, id);
  db.prepare(`DELETE FROM ai_suggestions WHERE status <> 'waiting'
                AND id NOT IN (SELECT id FROM ai_suggestions WHERE status <> 'waiting' ORDER BY decided_at DESC, id DESC LIMIT ?)`).run(DECIDED_KEPT);
}

/**
 * Makes the suggested change, as one step that can be undone. For
 * transactions, `transactionIds` are the ones left ticked.
 */
export function approveSuggestion(db, environment, id, { transactionIds } = {}) {
  return db.transaction(() => {
    const s = requireWaiting(db, id);
    const payload = JSON.parse(s.payload_json);
    let change;
    if (s.kind === 'rule') {
      change = saveRule(db, payload.rule);
    } else {
      if (!Array.isArray(transactionIds) || !transactionIds.length) throw new CorrectionError('Tick at least one transaction.');
      const ticked = new Set(transactionIds.map(Number));
      const ready = new Set(reviewItems(db, environment, payload).filter((i) => i.state === 'ready').map((i) => i.id));
      if ([...ticked].some((t) => !ready.has(t))) {
        throw new CorrectionError('Some of these transactions changed meanwhile. Reload the page and look again.', 409);
      }
      const items = payload.items.filter((i) => ticked.has(i.id)).map((i) => ({ id: i.id, ...i.after }));
      change = correctTransactions(db, environment, items, `${s.app_name} suggested, you approved: ${plural(items.length, 'transaction')}`);
    }
    decide(db, s.id, 'approved', change.change_id);
    return { change_id: change.change_id, summary: change.summary, changed_by_rules: change.changed_by_rules };
  })();
}

export function dismissSuggestion(db, id) {
  const s = requireWaiting(db, id);
  decide(db, s.id, 'dismissed');
  return { dismissed: true };
}

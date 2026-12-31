/**
 * Keeps the balance of accounts you added yourself up to date from the bank
 * files you import, since no bank link reports one.
 *
 *   - QFX/OFX files state a balance and its date; many CSVs have a
 *     running-balance column. That balance is used as it is.
 *   - Otherwise the new balance is worked out from the last one plus the
 *     transactions since, and only saved once the person confirms it.
 *
 * Every balance is kept in balance_entries with the import it came from, and
 * balance_snapshots shows the newest entry for each day. Undoing an import is
 * therefore just removing its entries, in whatever order imports are undone.
 *
 * Sign: file amounts are money in positive. Stored balances for cards and
 * loans are what is owed, as a positive number.
 */
import { SettingsError } from './accountSettings.js';
import { localDate } from './sync.js';

/** Balances older than this many days are flagged. */
export const OLD_BALANCE_DAYS = 31;

// Only these balances follow from their transactions. An investment account
// also moves with prices, and a home or car has no transactions of its own.
const FOLLOWS_TRANSACTIONS = new Set(['depository', 'credit', 'loan']);

const MONEY_RE = /^-?\d+(\.\d{1,2})?$/;
/** "1,250.75" -> 125075; blank -> null. Throws a plain-language error otherwise. */
export function balanceToCents(value) {
  if (value == null || String(value).trim() === '') return null;
  const v = String(value).replace(/[$,\s]/g, '');
  if (!MONEY_RE.test(v)) throw new SettingsError('The balance must be an amount like 1250 or 1250.75.');
  return Math.round(Number(v) * 100);
}

// ---------------------------------------------------------------------------
// Saving balances

const latestEntry = (db, accountId, date) =>
  db
    .prepare('SELECT current_cents, source, import_batch_id FROM balance_entries WHERE account_id = ? AND as_of_date = ? ORDER BY id DESC LIMIT 1')
    .get(accountId, date);

/** Makes the day's snapshot match its newest entry (or removes it when none is left). */
function refreshSnapshot(db, accountId, date) {
  const entry = latestEntry(db, accountId, date);
  if (!entry) {
    db.prepare('DELETE FROM balance_snapshots WHERE account_id = ? AND as_of_date = ?').run(accountId, date);
    return;
  }
  db.prepare(
    `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, ?, ?)
     ON CONFLICT (account_id, as_of_date) DO UPDATE SET current_cents = excluded.current_cents, recorded_at = datetime('now')`
  ).run(accountId, date, entry.current_cents);
}

/** Saves one balance. `source` is 'typed', 'confirmed' (during an import) or 'file'. Returns whether it changed. */
export function recordBalance(db, { accountId, date, cents, source, batchId = null }) {
  const insert = db.prepare(
    'INSERT INTO balance_entries (account_id, as_of_date, current_cents, source, import_batch_id) VALUES (?, ?, ?, ?, ?)'
  );
  const shown = db
    .prepare('SELECT current_cents FROM balance_snapshots WHERE account_id = ? AND as_of_date = ?')
    .pluck()
    .get(accountId, date);
  // A balance saved before entries existed: keep it, so an undo can bring it back.
  if (shown != null && !latestEntry(db, accountId, date)) insert.run(accountId, date, shown, 'typed', null);
  if (batchId != null && shown === cents) return false;
  insert.run(accountId, date, cents, source, batchId);
  refreshSnapshot(db, accountId, date);
  return true;
}

// ---------------------------------------------------------------------------
// Reading the balance in a file

/**
 * Reads a CSV's running-balance column. `balances[i]` is the balance printed
 * next to `rows[i]`, or null. Banks list rows oldest or newest first, and
 * cards show what is owed as positive or negative, so the order and the sign
 * are the ones for which each balance equals the previous one plus the
 * transactions between them. Returns null when the column does not add up.
 *
 * Result: { amount_cents, date, convention, daily: [{ date, amount_cents }] }
 * where convention is 'signed' (money you have is positive), 'owed', or null
 * when one balance alone cannot tell.
 */
export function readRunningBalance(rows, balances) {
  const items = rows.map((r, i) => ({ date: r.date, amount: r.amount_cents, balance: balances[i] ?? null }));
  if (!items.some((x) => x.balance != null)) return null;
  const byDate = (list) => [...list].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const reversed = [...items].reverse();
  let best = null;
  for (const seq of [items, reversed, byDate(items), byDate(reversed)]) {
    let inOrder = 0;
    for (let i = 1; i < seq.length; i++) if (seq[i].date >= seq[i - 1].date) inOrder++;
    for (const sign of [1, -1]) {
      let pairs = 0;
      let hits = 0;
      let previous = null;
      let moved = 0;
      for (const x of seq) {
        moved += x.amount;
        if (x.balance == null) continue;
        if (previous != null) {
          pairs++;
          if (previous + sign * moved === x.balance) hits++;
        }
        previous = x.balance;
        moved = 0;
      }
      if (!best || hits > best.hits || (hits === best.hits && inOrder > best.inOrder)) best = { seq, sign, pairs, hits, inOrder };
    }
  }
  if (best.pairs && best.hits / best.pairs < 0.5) return null;

  const closing = new Map();
  let date = '';
  for (const x of best.seq) {
    if (x.date > date) date = x.date;
    if (x.balance != null) closing.set(date, x.balance);
  }
  const daily = [...closing].map(([d, amount_cents]) => ({ date: d, amount_cents }));
  return { ...daily.at(-1), convention: best.pairs ? (best.sign === 1 ? 'signed' : 'owed') : null, daily };
}

/** A balance from a file as this app stores it, or null when it cannot be right for this account. */
function toStored(cents, convention, { owes, expected }) {
  if (!owes) return convention === 'owed' ? null : cents;
  if (convention === 'signed') return 0 - cents;
  if (convention === 'owed') return cents;
  // Most banks write what you owe as negative, some as positive. A positive
  // number is only a credit in your favor if your transactions say so.
  if (cents <= 0) return 0 - cents;
  return expected != null && expected < 0 ? -cents : cents;
}

// ---------------------------------------------------------------------------
// Previewing and applying

const later = (a, b) => (!a || (b && b > a) ? b : a);

/**
 * What importing this file would do to the account's balance. null when the
 * account's balance does not come from files. Otherwise `source` is:
 *   'file'        the file states it
 *   'worked_out'  last balance plus the transactions since; needs confirming
 *   'ask'         there is nothing to start from, so the person can type it
 *   null          the file is older than the current balance; nothing to change
 */
export function planBalance(db, { plan, parsed, today = localDate() }) {
  const account = db.prepare('SELECT id, type, kind, connection_id FROM accounts WHERE id = ?').get(plan.account.id);
  if (!account || account.connection_id != null || !FOLLOWS_TRANSACTIONS.has(account.type)) return null;
  const owes = account.kind === 'liability';
  const notFuture = (d) => (d > today ? today : d);

  const prior = db
    .prepare(
      `SELECT as_of_date, current_cents FROM balance_snapshots
        WHERE account_id = ? AND current_cents IS NOT NULL ORDER BY as_of_date DESC LIMIT 1`
    )
    .get(account.id);
  const base = {
    owes,
    previous_cents: prior?.current_cents ?? null,
    previous_date: prior?.as_of_date ?? null,
    is_latest: true,
    daily: [],
  };

  let expected = null;
  let expectedDate = null;
  if (prior) {
    const since = db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS cents, COUNT(*) AS n, MAX(date) AS last
           FROM transactions WHERE account_id = ? AND pending = 0 AND date > ?`
      )
      .get(account.id, prior.as_of_date);
    // A typed balance already includes that day's transactions. One that came
    // from a file does not include rows of the same day that are only new now.
    const fromFile = latestEntry(db, account.id, prior.as_of_date)?.import_batch_id != null;
    const fresh = plan.new.filter((r) => r.date > prior.as_of_date || (fromFile && r.date === prior.as_of_date));
    if (since.n || fresh.length) {
      const moved = fresh.reduce((sum, r) => sum + r.amount_cents, since.cents);
      expected = prior.current_cents + (owes ? -moved : moved);
      expectedDate = notFuture(fresh.reduce((d, r) => later(d, r.date), since.last ?? prior.as_of_date));
    }
  }

  const stated = parsed.balance;
  const amount = stated ? toStored(stated.amount_cents, stated.convention, { owes, expected: expected ?? prior?.current_cents }) : null;
  if (amount != null) {
    const asOf = notFuture(stated.date ?? plan.last_date ?? today);
    return {
      ...base,
      source: 'file',
      amount_cents: amount,
      as_of: asOf,
      is_latest: !prior || asOf >= prior.as_of_date,
      daily: (stated.daily ?? [])
        .filter((d) => d.date < asOf)
        .map((d) => ({ date: d.date, cents: toStored(d.amount_cents, stated.convention, { owes }) })),
    };
  }
  if (expected != null) return { ...base, source: 'worked_out', amount_cents: expected, as_of: expectedDate };
  if (!prior && plan.last_date) return { ...base, source: 'ask', amount_cents: null, as_of: notFuture(plan.last_date) };
  return { ...base, source: null, amount_cents: null, as_of: null, is_latest: false };
}

/**
 * Saves the balance that goes with an import. `typed` is what the person left
 * in the balance box: their number always wins, and blank means leave the
 * balance alone. When it is undefined (nobody was asked) only a balance the
 * file itself states is saved, never a worked-out one.
 */
export function applyBalance(db, { batchId, accountId, balance, typed }) {
  if (!balance) return null;
  const answer = typed === undefined ? undefined : balanceToCents(typed);
  if (answer === null) return null;
  const save = (date, cents, source) => recordBalance(db, { accountId, date, cents, source, batchId });

  if (balance.source === 'file' && (answer === undefined || answer === balance.amount_cents)) {
    for (const d of balance.daily) {
      const kept = latestEntry(db, accountId, d.date);
      const typedIn = kept
        ? kept.source !== 'file'
        : db.prepare('SELECT 1 FROM balance_snapshots WHERE account_id = ? AND as_of_date = ?').get(accountId, d.date);
      if (!typedIn) save(d.date, d.cents, 'file');
    }
    save(balance.as_of, balance.amount_cents, 'file');
    return { balance_cents: balance.amount_cents, balance_date: balance.as_of };
  }
  if (answer === undefined || !balance.as_of) return null;
  save(balance.as_of, answer, 'confirmed');
  return { balance_cents: answer, balance_date: balance.as_of };
}

/** Takes back every balance an import set. Call before deleting the batch. */
export function undoBalances(db, batchId) {
  const days = db.prepare('SELECT DISTINCT account_id, as_of_date FROM balance_entries WHERE import_batch_id = ?').all(batchId);
  db.prepare('DELETE FROM balance_entries WHERE import_batch_id = ?').run(batchId);
  for (const d of days) refreshSnapshot(db, d.account_id, d.as_of_date);
  return days.length;
}

/** Whether a balance only you can refresh is more than about a month old. */
export function isOldBalance(account, today = localDate()) {
  if (account.connection_id != null || account.current_cents == null || !account.balance_date) return false;
  // Homes, cars and valuables change slowly, and a paid-off loan stays paid off.
  if (!FOLLOWS_TRANSACTIONS.has(account.type) && account.type !== 'investment') return false;
  if (account.type === 'loan' && account.current_cents === 0) return false;
  return (Date.parse(today) - Date.parse(account.balance_date)) / 86400000 > OLD_BALANCE_DAYS;
}

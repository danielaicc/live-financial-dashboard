/**
 * "Based on": the dates and accounts behind an answer. Every AI tool result
 * carries one, so an AI app can say where a number came from, and so gaps
 * (short history, a bank that stopped updating) are visible.
 */
import { listConnections } from '../services/connections.js';
import { accountsDetailed } from '../services/reports.js';

const MAX_NAMES = 25;

/**
 * What a tool passes as its `basis`:
 *   accountIds  the accounts used; null or missing = every visible account
 *   from, to    the period covered; without one, the answer is about balances today
 *   period      true with no from/to = all transactions on file
 *   forecast    true when the period may lie ahead: expected from past transactions
 *   month       a month also covered by an answer about balances
 *   note        where the answer came from when it isn't accounts
 */
export function basedOn(db, environment, { accountIds = null, from, to, period = Boolean(from || to), forecast = false, month, note, today }) {
  const all = accountsDetailed(db, environment);
  const used = accountIds ? all.filter((a) => accountIds.includes(a.id)) : all;

  const onFile = db
    .prepare('SELECT MIN(date) AS first, MAX(date) AS last FROM transactions WHERE account_id IN (SELECT value FROM json_each(?))')
    .get(JSON.stringify(used.map((a) => a.id)));

  const dates = {};
  if (period) {
    dates.from = from ?? onFile.first ?? null;
    const end = to ?? onFile.last ?? today;
    // A month that is still running only has data up to today.
    dates.to = !forecast && end > today && (dates.from ?? today) <= today ? today : end;
  } else {
    dates.as_of = today;
    if (month) dates.month = month;
    const balanceDates = used.map((a) => a.balance_date).filter(Boolean).sort();
    if (balanceDates.length) {
      dates.oldest_balance = balanceDates[0];
      dates.newest_balance = balanceDates[balanceDates.length - 1];
    }
  }

  const connectionIds = new Set(used.map((a) => a.connection_id).filter((id) => id != null));
  const connections = listConnections(db, environment).filter((c) => connectionIds.has(c.id));
  const syncs = connections.map((c) => c.last_synced_at).filter(Boolean).sort();
  const stale = connections.filter((c) => c.status !== 'active').map((c) => c.display_name ?? c.institution_name ?? 'A bank');

  return {
    dates,
    ...(forecast ? { expected_from_past_transactions: true } : {}),
    ...(note ? { note_from_app: note } : {}),
    account_count: used.length,
    all_accounts: used.length === all.length,
    accounts: used.slice(0, MAX_NAMES).map((a) => a.display_name),
    transactions_on_file: { first: onFile.first ?? null, last: onFile.last ?? null },
    oldest_sync: syncs[0] ?? null,
    banks_not_updating: stale,
  };
}

/** The same facts as one line of text. Expects names that are already labelled. */
export function basisLine(b) {
  if (b.note_from_app) return `Based on ${b.note_from_app}, as of ${b.dates.as_of}.`;
  const d = b.dates;
  let when = 'no dates on file';
  if (d.as_of) {
    when = `balances as of ${d.as_of}`;
    if (d.oldest_balance && d.oldest_balance !== d.as_of) when += ` (oldest balance from ${d.oldest_balance})`;
    if (d.month) when += ` and transactions in ${d.month}`;
  } else if (d.from) {
    when = `${d.from} to ${d.to}`;
    if (b.expected_from_past_transactions) when += `, expected from transactions up to ${b.transactions_on_file.last ?? 'now'}`;
    else if (b.transactions_on_file.first > d.from) when += ` (transactions on file start ${b.transactions_on_file.first})`;
  }
  const more = b.account_count - b.accounts.length;
  const names = `${b.accounts.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
  const count = `${b.account_count} account${b.account_count === 1 ? '' : 's'}`;
  const who = b.account_count ? `${b.all_accounts ? 'all ' : ''}${count}: ${names}` : 'no accounts';
  const stale = b.banks_not_updating.length ? ` Not updating: ${b.banks_not_updating.join(', ')}.` : '';
  return `Based on ${when}; ${who}.${stale}`;
}

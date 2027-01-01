/**
 * Needs attention: the few things worth acting on, for the Overview.
 *
 * Alerts are worked out from the data each time, so they clear by themselves
 * when the cause is gone. Each has a key that names the event ("this card,
 * this due date"), and only the keys a person dismissed or snoozed are saved:
 * the same event stays away, the next one gets a new key and shows up.
 *
 * Runs on Node, Cloudflare and in the browser demo: plain SQL, no Node imports.
 */
import { localDate } from './sync.js';
import { CORRECTED_TRANSACTIONS, IS_SPENDING, VISIBLE_SQL, addDays, assertDate } from './classification.js';
import { accountsDetailed, listConnectionsWithLiabilities } from './reports.js';
import { formatMoney, mainCurrency } from './currency.js';
import { upcomingPayments } from './upcoming.js';
import { waitingSuggestions } from './suggestions.js';
import { budgetOverview, hasBudget } from './budget.js';
import { goalsOverview, hasGoals } from './goals.js';
import { getUiSetting, setUiSetting } from './uiSettings.js';

export class AttentionError extends Error {}

/** Every kind of alert, in the settings dialog's order. `snooze` is in days; `folders` ones need a computer with folders. */
export const ATTENTION_KINDS = {
  bill_due: { label: 'A bill or card payment is due or overdue', snooze: 1 },
  low_balance: { label: 'A checking account is running low', snooze: 1 },
  bank: { label: 'A bank or balance stopped updating', snooze: 3 },
  price_rise: { label: 'A regular bill went up', snooze: 7 },
  budget: { label: 'A budget is over, or heading over', snooze: 3 },
  goal: { label: 'A savings goal is reached, or falling behind', snooze: 14 },
  card_limit: { label: 'A card is close to its limit', snooze: 7 },
  large_charge: { label: 'An unusually large charge', snooze: 3 },
  suggestion: { label: 'An AI app suggested a change', snooze: 1 },
  backup: { label: 'The weekly backup stopped working', snooze: 3, folders: true },
  bank_files: { label: 'New bank files are ready to review', snooze: 3, folders: true },
};

const SETTING = 'attention';
const DEFAULT_LOW_BALANCE_CENTS = 10_000;
const MAX_LOW_BALANCE_CENTS = 100_000_000;
const CARD_DUE_DAYS = 5; // card payments take a few days to arrive
const BILL_DUE_DAYS = 3;
const COVER_DAYS = 7; // how far ahead a checking account must cover its bills
const FRESH_DAYS = 7; // no balance warnings from older balances
const SYNC_LATE_DAYS = 3;
const PRICE_RISE_DAYS = 45;
const CARD_LIMIT_SHARE = 0.9;
const LARGE_CENTS = 30_000;
const LARGE_NEW_DAYS = 7;
const LARGE_COMPARE_DAYS = 90;
const MAX_KEY = 400;
const MAX_SAVED_BYTES = 8_000;

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const shortDate = (date) =>
  new Date(`${date}T12:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const inDays = (n) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);
const calendarLink = (date) => ({ kind: 'link', label: 'See calendar', hash: `#/calendar?month=${date.slice(0, 7)}` });
const reportLink = (label, range, text, accountId) =>
  ({ kind: 'link', label, hash: `#/transactions?${new URLSearchParams({ range, scope: `acct:${accountId}`, text })}` });
// Names of found bills are tidied up, so only a whole word is sure to match.
const longestWord = (name) => name.split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), '');

// ---------------------------------------------------------------------------
// What was dismissed, snoozed or turned off

function readSaved(db) {
  const saved = getUiSetting(db, SETTING);
  const object = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const s = object(saved);
  return {
    off: Array.isArray(s.off) ? s.off.filter((k) => Object.hasOwn(ATTENTION_KINDS, k)) : [],
    low_balance_cents: Number.isSafeInteger(s.low_balance_cents) && s.low_balance_cents >= 0
      ? s.low_balance_cents : DEFAULT_LOW_BALANCE_CENTS,
    away: object(s.away), // key -> day it comes back, or null for never
  };
}

function save(db, s) {
  // Old events never return, so the oldest entries can go when space runs out.
  const entries = Object.entries(s.away);
  while (JSON.stringify(entries).length > MAX_SAVED_BYTES) entries.shift();
  setUiSetting(db, SETTING, { ...s, away: Object.fromEntries(entries) });
}

const isAway = (away, key, today) => Object.hasOwn(away, key) && (away[key] === null || away[key] > today);

/** Dismisses an alert for good, or (`snooze`) until its kind's reminder day. */
export function putAway(db, { key, snooze = false } = {}, { today = localDate() } = {}) {
  const kind = typeof key === 'string' && key.length <= MAX_KEY ? key.split('|')[0] : '';
  if (!Object.hasOwn(ATTENTION_KINDS, kind)) throw new AttentionError('Choose an alert to put away.');
  const s = readSaved(db);
  delete s.away[key]; // re-added at the end, as the newest
  const until = snooze ? addDays(today, ATTENTION_KINDS[kind].snooze) : null;
  s.away[key] = until;
  save(db, s);
  return { key, until };
}

/** Brings back everything that was dismissed or snoozed. */
export function restoreAll(db) {
  save(db, { ...readSaved(db), away: {} });
}

/** `off`: kinds not to show. `low_balance`: dollars, as typed. */
export function saveAttentionSettings(db, { off, low_balance: low } = {}) {
  if (!Array.isArray(off) || off.some((k) => typeof k !== 'string' || !Object.hasOwn(ATTENTION_KINDS, k))) {
    throw new AttentionError('Choose which alerts to show.');
  }
  const text = String(low ?? '').trim().replace(/^\$\s*/, '');
  const cents = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text) ? Math.round(Number(text.replace(/,/g, '')) * 100) : -1;
  if (cents < 0 || cents > MAX_LOW_BALANCE_CENTS) throw new AttentionError('Enter an amount like 100 or 250.50.');
  save(db, { ...readSaved(db), off: [...new Set(off)], low_balance_cents: cents });
}

// ---------------------------------------------------------------------------
// The checks. Each returns { key, level, title, detail, action }.

function billsDue(items, today) {
  const out = [];
  for (const p of items) {
    // Charged to a card: nothing to do until the card itself is due.
    if (p.direction !== 'out' || p.on_card) continue;
    const isCard = p.kind === 'card';
    const amount = p.amount_cents == null ? null
      : `${p.amount_is_estimate ? 'About ' : ''}${formatMoney(p.amount_cents, p.currency)}${p.source === 'card' ? ' minimum' : ''}`;
    const statement = p.statement_balance_cents ? `${formatMoney(p.statement_balance_cents, p.currency)} statement` : null;
    const detail = [amount, statement].filter(Boolean).join(' · ') || 'Amount not known yet';
    if (p.status === 'overdue') {
      out.push({
        key: `bill_due|overdue|${p.key}|${p.date}`, rank: 0, date: p.date, level: 'urgent',
        title: `${p.name} payment is overdue`, detail: `${detail} · was due ${shortDate(p.date)}`, action: calendarLink(p.date),
      });
    } else if (p.status === 'expected') {
      const days = daysBetween(today, p.date);
      if (days < 0 || days > (isCard ? CARD_DUE_DAYS : BILL_DUE_DAYS)) continue;
      out.push({
        key: `bill_due|${p.key}|${p.date}`, rank: 2, date: p.date, level: days <= 1 ? 'warning' : 'info',
        title: `${p.name}${isCard && !/payment/i.test(p.name) ? ' payment' : ''} is due ${inDays(days)}`, detail, action: calendarLink(p.date),
      });
    }
  }
  return out;
}

function lowBalances(db, accounts, items, floor, today) {
  const recent = db.prepare('SELECT 1 FROM transactions WHERE account_id = ? AND date >= ? LIMIT 1');
  // The last day it was fine tells one dip from the next.
  const lastFine = db.prepare(
    `SELECT MAX(as_of_date) FROM balance_snapshots
      WHERE account_id = ? AND as_of_date <= ? AND MIN(current_cents, COALESCE(available_cents, current_cents)) >= ?`
  ).pluck();
  const main = mainCurrency(accounts);
  const out = [];
  for (const a of accounts) {
    if (a.type !== 'depository' || ![null, undefined, '', 'checking'].includes(a.subtype)) continue;
    if (a.balance_cents == null || !a.balance_date || daysBetween(a.balance_date, today) > FRESH_DAYS) continue;
    if (!recent.get(a.id, addDays(today, -60))) continue; // an unused account
    const balance = Math.min(a.balance_cents, a.available_cents ?? a.balance_cents);

    // Money in counts before money out on the same day.
    const soon = items
      .filter((i) => i.account_id === a.id && i.source !== 'card' && i.status === 'expected' && i.amount_cents != null
        && i.date <= addDays(today, COVER_DAYS))
      .sort((x, y) => x.date.localeCompare(y.date) || x.direction.localeCompare(y.direction));
    let left = balance;
    const short = balance < 0 ? null : soon.find((i) => (left += i.direction === 'in' ? i.amount_cents : -i.amount_cents) < 0);
    // The limit is an amount in the main currency; elsewhere only below zero counts.
    const limit = a.currency === main ? floor : 0;
    const has = `${formatMoney(balance, a.currency)} available`;
    if (short) {
      out.push({
        key: `low_balance|cover|${a.id}|${short.key}|${short.date}`, rank: 1, date: short.date, level: 'warning',
        title: `${a.display_name} may not cover ${short.name}`,
        detail: `${has} · ${short.amount_is_estimate ? 'about ' : ''}${formatMoney(short.amount_cents, a.currency)} due ${shortDate(short.date)}`,
        action: calendarLink(short.date),
      });
    } else if (balance < limit || balance < 0) {
      out.push({
        key: `low_balance|below|${a.id}|${lastFine.get(a.id, today, limit) ?? ''}`, rank: 1, date: today,
        level: balance < 0 ? 'urgent' : 'warning',
        title: `${a.display_name} is ${balance < 0 ? 'below zero' : 'running low'}`,
        detail: balance < 0 ? `${formatMoney(balance, a.currency)} balance` : has,
        action: calendarLink(today),
      });
    }
  }
  return out;
}

function banksBehind(connections, today) {
  const out = [];
  for (const c of connections) {
    if (c.waiting_accounts) {
      out.push({
        key: `bank|new|${c.id}|${c.waiting_accounts}`, rank: 3.4, date: today, level: 'info',
        title: `${c.waiting_accounts === 1 ? 'An account' : `${c.waiting_accounts} accounts`} from ${c.display_name} to look at`,
        detail: 'Choose whether to add them to your dashboard', action: { kind: 'link', label: 'Choose', hash: '#/settings' },
      });
    }
    if (c.provider !== 'plaid' && !c.account_count) continue;
    const last = (c.last_synced_at ?? c.created_at)?.slice(0, 10);
    const late = last ? daysBetween(last, today) : 0;
    const name = c.display_name || 'A bank';
    const since = c.last_synced_at ? `Last updated ${shortDate(last)}` : 'Not updated yet';
    // The last good sync names the outage; a working sync ends it.
    const base = { key: `bank|${c.id}|${c.last_synced_at ?? ''}`, rank: 1.5, date: last ?? today, level: 'warning' };
    if (c.provider !== 'plaid' && c.status === 'needs_reauth') {
      // One bank behind a feed can stop while the rest go on, so the last sync does not name the outage.
      out.push({
        ...base, key: `bank|${c.id}|${c.last_error_code}|${c.last_error_message}`.slice(0, MAX_KEY),
        title: c.error_help?.title ?? `${name} needs you to sign in again`, detail: since, action: { kind: 'link', label: 'See how', hash: '#/settings' },
      });
    } else if (c.status === 'needs_reauth') {
      out.push({ ...base, title: `${name} needs you to sign in again`, detail: since, action: { kind: 'link', label: 'Reconnect', hash: '#/settings' } });
    } else if (c.status !== 'active' && late >= 2) {
      out.push({ ...base, title: `${name} stopped updating`, detail: since, action: { kind: 'link', label: 'See why', hash: '#/settings' } });
    } else if (c.status === 'active' && late > SYNC_LATE_DAYS) {
      out.push({ ...base, title: `${name} has not updated for ${late} days`, detail: since, action: { kind: 'sync', label: 'Sync now' } });
    }
  }
  return out;
}

/** Accounts kept up with bank files or by hand, not updated for over a month. */
function oldBalances(accounts) {
  const old = accounts.filter((a) => a.balance_is_old).sort((a, b) => a.balance_date.localeCompare(b.balance_date));
  if (!old.length) return [];
  return [{
    key: `bank|old|${old.map((a) => `${a.id}:${a.balance_date}`).join(',')}`.slice(0, MAX_KEY), rank: 3.5, date: old[0].balance_date, level: 'info',
    title: old.length === 1 ? `${old[0].display_name} has an old balance` : `${old.length} accounts have old balances`,
    detail: `${old.length === 1 ? 'From' : 'Oldest from'} ${shortDate(old[0].balance_date)}, so totals may be off`,
    action: { kind: 'link', label: 'Import a newer file', hash: '#/import' },
  }];
}

const EVERY = { weekly: 'a week', biweekly: 'every 2 weeks', semimonthly: 'twice a month', monthly: 'a month', quarterly: 'every 3 months', yearly: 'a year' };

function priceRises(recurring, today) {
  return recurring
    .filter((r) => r.price_rise && daysBetween(r.price_rise.date, today) <= PRICE_RISE_DAYS)
    .map((r) => ({
      // Not the date: it can move when a pending charge posts.
      key: `price_rise|${r.key}|${r.price_rise.to_cents}`, rank: 4, date: r.price_rise.date, level: 'info',
      title: `${r.name} went up by ${formatMoney(r.price_rise.to_cents - r.price_rise.from_cents, r.currency)}`,
      detail: `${formatMoney(r.price_rise.from_cents, r.currency)} to ${formatMoney(r.price_rise.to_cents, r.currency)} ${EVERY[r.frequency]}`,
      action: reportLink('See charges', 'last_12m', longestWord(r.name), r.account_id),
    }));
}

function cardsNearLimit(db, accounts, today) {
  const lastFine = db.prepare(
    `SELECT MAX(as_of_date) FROM balance_snapshots
      WHERE account_id = ? AND as_of_date <= ? AND current_cents < ? * credit_limit_cents`
  ).pluck();
  return accounts
    .filter((a) => a.is_card && a.utilization != null && a.utilization >= CARD_LIMIT_SHARE)
    .map((a) => ({
      key: `card_limit|${a.id}|${lastFine.get(a.id, today, CARD_LIMIT_SHARE) ?? ''}`, rank: 3, date: today, level: 'warning',
      title: a.utilization > 1 ? `${a.display_name} is over its limit` : `${a.display_name} is close to its limit`,
      detail: `${formatMoney(a.balance_cents, a.currency)} of ${formatMoney(a.credit_limit_cents, a.currency)} used`,
      action: { kind: 'link', label: 'Payoff plan', hash: '#/cards' },
    }));
}

/** The biggest one-off charge of the week, if nothing in the 3 months before it comes close. */
function largeCharges(db, environment, accounts, items, today, accountIds) {
  const currency = mainCurrency(accounts); // amounts in others can't be compared
  const regular = new Set(items.filter((i) => i.transaction_id != null).map((i) => i.transaction_id));
  const from = addDays(today, -(LARGE_COMPARE_DAYS + LARGE_NEW_DAYS));
  const visible = `FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND a.type IN ('depository', 'credit')`;
  // Without two months of history everything would look unusual.
  const first = db.prepare(`SELECT MIN(t.date) ${visible}`).pluck().get({ environment });
  if (!first || first > addDays(today, -60)) return [];
  const charges = db
    .prepare(
      `SELECT t.id, t.account_id, t.date, -t.amount_cents AS cents, COALESCE(t.merchant_name, t.description) AS name ${visible}
          AND a.currency = @currency AND t.amount_cents < 0 AND ${IS_SPENDING} AND t.date >= @from AND t.date <= @today
        ORDER BY cents DESC, t.date DESC, t.id`
    )
    .all({ environment, currency, from, today })
    .filter((t) => !regular.has(t.id) && (!accountIds || accountIds.includes(t.account_id)));
  const top = charges[0];
  if (!top || top.cents < LARGE_CENTS || daysBetween(top.date, today) > LARGE_NEW_DAYS) return [];
  const before = charges.find((t) => daysBetween(t.date, today) > LARGE_NEW_DAYS);
  if (before && top.cents < before.cents * 1.5) return [];
  return [{
    // Not the transaction's id: it changes when a pending charge posts.
    key: `large_charge|${top.account_id}|${top.cents}`, rank: 5, date: top.date, level: 'info',
    title: `Large charge: ${formatMoney(top.cents, currency)}`,
    detail: `${top.name} on ${shortDate(top.date)}`,
    action: reportLink('See charge', 'last_30', top.name, top.account_id),
  }];
}

function suggestionsWaiting(db, today) {
  const waiting = waitingSuggestions(db);
  if (!waiting.length) return [];
  const [newest] = waiting;
  const apps = [...new Set(waiting.map((s) => s.app_name))];
  return [{
    key: `suggestion|${newest.id}`, rank: 2.5, date: today, level: 'info',
    title: `${apps.length === 1 ? apps[0] : 'AI apps'} suggested ${waiting.length === 1 ? 'a change' : `${waiting.length} changes`}`,
    detail: `${newest.title}${waiting.length > 1 ? `, and ${waiting.length - 1} more` : ''}. Nothing changes until you approve.`,
    action: { kind: 'link', label: 'Review', hash: '#/categories' },
  }];
}

function backupProblem(problem) {
  if (!problem) return [];
  return [{
    key: `backup|${problem.last_day ?? ''}`, rank: 1.7, date: problem.last_day ?? '', level: 'warning',
    title: 'Your weekly backup is not working',
    detail: problem.last_day ? `The last good one is from ${shortDate(problem.last_day)}` : 'None has been saved yet',
    action: { kind: 'link', label: 'Fix it', hash: '#/settings?show=backups' },
  }];
}

function newBankFiles(files) {
  if (!files.length) return [];
  return [{
    // The newest file names the event: a newer one brings the alert back.
    key: `bank_files|${files[0].id}`, rank: 3.2, date: files[0].saved_at.slice(0, 10), level: 'info',
    title: files.length === 1 ? 'A bank file is ready to review' : `${files.length} bank files are ready to review`,
    detail: files.length === 1 ? files[0].filename : `${files[0].filename} and ${files.length - 1} more`,
    action: { kind: 'link', label: 'Review', hash: '#/import' },
  }];
}

/** One alert for budgets already over and one for those heading there, however many there are. */
function budgetsOver(db, environment, today) {
  if (!hasBudget(db)) return [];
  const b = budgetOverview(db, environment, { today });
  const lines = [...(b.all_spending ? [b.all_spending] : []), ...b.lines];
  const alert = (status, many, one, detail, extra) => {
    const hit = lines.filter((l) => l.status === status);
    if (!hit.length) return [];
    return [{
      // Changing the amount, or another category joining in, is a new event.
      key: `budget|${status}|${b.month}|${hit.map((l) => `${l.category}:${l.budget_cents}`).sort().join(',')}`.slice(0, MAX_KEY),
      date: today,
      title: hit.length === 1 ? `${hit[0].label} is ${one}` : `${hit.length} budgets are ${many}`,
      detail: hit.length === 1 ? detail(hit[0]) : hit.slice(0, 3).map((l) => l.label).join(', ') + (hit.length > 3 ? ` and ${hit.length - 3} more` : ''),
      action: { kind: 'link', label: 'See budget', hash: '#/budget' },
      ...extra,
    }];
  };
  const whole = (cents) => formatMoney(cents, b.currency, { maximumFractionDigits: 0 });
  const spent = (l) => `${whole(l.spent_cents)} spent of ${whole(l.budget_cents)}`;
  return [
    ...alert('over', 'over', 'over budget', spent, { rank: 3.2, level: 'warning' }),
    ...alert('ahead', 'on pace to go over', 'on pace to go over budget', spent, { rank: 4.5, level: 'info' }),
  ];
}

/** Goals that are reached, past their date or behind. Each says so once per plan. */
function goalNews(db, environment, today) {
  if (!hasGoals(db)) return [];
  const o = goalsOverview(db, environment, { today });
  const whole = (cents) => formatMoney(cents, o.currency, { maximumFractionDigits: 0 });
  const say = {
    reached: (g) => ({ rank: 5.5, level: 'info', title: `${g.name}: you have saved enough`, detail: `${whole(g.saved_cents)} of ${whole(g.target_cents)}` }),
    late: (g) => ({ rank: 4.6, level: 'info', title: `${g.name}: the date has come`, detail: `${whole(g.remaining_cents)} still to save. Pick a new date?` }),
    behind: (g) => ({ rank: 4.7, level: 'info', title: `${g.name} is falling behind`, detail: `${whole(g.weekly_cents)} a week from now gets there by ${shortDate(g.target_date)}` }),
  };
  return o.goals.filter((g) => say[g.status]).map((g) => ({
    key: `goal|${g.status}|${g.id}|${g.target_cents}|${g.target_date ?? ''}|${g.started_on}`, date: today,
    action: { kind: 'link', label: 'See goals', hash: '#/goals' }, ...say[g.status](g),
  }));
}

// ---------------------------------------------------------------------------

/**
 * Everything that needs attention now, most pressing first. `folders`
 * ({ backup, bank_files }) is what the weekly backup and the watched folder
 * report, where the app runs on a computer with folders. `accountIds` keeps
 * only what is about those accounts, plus what is about the app itself; the
 * budget covers everyone, so it is left out then.
 */
export function needsAttention(db, environment, { today = localDate(), folders = null, accountIds = null } = {}) {
  assertDate(today, 'today');
  const saved = readSaved(db);
  const accounts = accountsDetailed(db, environment, { today }).filter((a) => !accountIds || accountIds.includes(a.id));
  const { items, recurring } = upcomingPayments(db, environment, {
    from: addDays(today, -(LARGE_COMPARE_DAYS + LARGE_NEW_DAYS)), to: addDays(today, COVER_DAYS), today, accountIds,
  });
  const found = {
    bill_due: () => billsDue(items, today),
    low_balance: () => lowBalances(db, accounts, items, saved.low_balance_cents, today),
    bank: () => [...banksBehind(listConnectionsWithLiabilities(db, environment), today), ...oldBalances(accounts)],
    price_rise: () => priceRises(recurring, today),
    budget: () => (accountIds ? [] : budgetsOver(db, environment, today)),
    goal: () => (accountIds ? [] : goalNews(db, environment, today)),
    card_limit: () => cardsNearLimit(db, accounts, today),
    large_charge: () => largeCharges(db, environment, accounts, items, today, accountIds),
    suggestion: () => suggestionsWaiting(db, today),
    backup: () => backupProblem(folders.backup),
    bank_files: () => newBankFiles(folders.bank_files),
  };
  const kinds = Object.keys(ATTENTION_KINDS).filter((kind) => folders || !ATTENTION_KINDS[kind].folders);
  const all = kinds
    .filter((kind) => !saved.off.includes(kind))
    .flatMap((kind) => found[kind]().map((a) => ({ kind, ...a, snooze_until: addDays(today, ATTENTION_KINDS[kind].snooze) })))
    .sort((a, b) => a.rank - b.rank || a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
  const open = all.filter((a) => !isAway(saved.away, a.key, today));
  return {
    as_of: today,
    items: open.map(({ rank, date, ...a }) => a),
    put_away_count: all.length - open.length,
    kinds: kinds.map((kind) => ({ kind, label: ATTENTION_KINDS[kind].label, on: !saved.off.includes(kind) })),
    low_balance_cents: saved.low_balance_cents,
  };
}

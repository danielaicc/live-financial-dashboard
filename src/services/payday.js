/**
 * "OK until payday": about how much is free to spend before the next payday,
 * and how the money in everyday accounts should look over the next 30 days.
 *
 *   free = money now - bills due through payday - usual everyday spending
 *          - the amount the person wants to keep
 *
 * The answer is a range, never one exact number: everyday spending is an
 * estimate, and an exact "left to spend" invites spending all of it. When a
 * balance is too old to trust there is no answer at all.
 *
 * Bills, card due dates and paychecks come from upcomingPayments(). Plain SQL
 * and no Node imports, so it runs on every runtime. Amounts are integer cents.
 */
import { accountsDetailed } from './reports.js';
import { addDays } from './classification.js';
import { inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
import { localDate } from './sync.js';
import { getUiSetting } from './uiSettings.js';
import { daysBetween, isCardPayment, listScheduledPayments, loadTransactions, upcomingPayments } from './upcoming.js';

export const PAYDAY_SETTINGS_KEY = 'payday';

const CHART_DAYS = 30;
const PAYDAY_SEARCH_DAYS = 45; // monthly pay can be more than 30 days away
const NO_PAYDAY_DAYS = 14; // looks this far ahead when no payday is known
const HISTORY_DAYS = 90; // everyday spending is learned from these
const MIN_HISTORY_DAYS = 45;
const OLD_BALANCE_DAYS = 7;
const LATE_DAYS = 7; // a bill not seen this long after its day is still expected to leave
const INTEREST_DAYS = 65; // about two card statements

const NOT_EVERYDAY = /savings|\bcd\b|certificate|money market|hsa|health|529|escrow/i;

function readSettings(db) {
  const saved = getUiSetting(db, PAYDAY_SETTINGS_KEY) ?? {};
  const keep = Number(saved.keep_cents);
  return {
    keep_cents: Number.isSafeInteger(keep) && keep > 0 ? keep : 0,
    include_everyday: saved.include_everyday !== false,
    account_ids: Array.isArray(saved.account_ids) ? saved.account_ids.map(Number) : null,
  };
}

/** The accounts bills are paid from: the ones chosen, or every checking account. */
function pickAccounts(accounts, chosenIds) {
  // Cash typed in by hand has no balance to go by, so it never counts.
  const bank = accounts.filter((a) => a.type === 'depository' && !(a.subtype === 'cash' && a.balance_cents == null));
  const chosen = bank.filter((a) => chosenIds?.includes(a.id));
  if (chosen.length) return { bank, used: chosen };
  const everyday = bank.filter((a) => !NOT_EVERYDAY.test(`${a.subtype ?? ''} ${a.name}`));
  return { bank, used: everyday.length ? everyday : bank };
}

/**
 * What a card payment will probably be. The bank only reports the minimum, but
 * someone who pays in full loses the whole statement balance.
 */
function cardPayment(item, card, transactions, today) {
  const d = card.card_details ?? {};
  const paysInterest = transactions.some((t) => t.account_id === card.id && t.is_interest && daysBetween(t.date, today) <= INTEREST_DAYS);
  const minimum = d.minimum_payment_cents || null;
  const last = d.last_payment_amount_cents > (minimum ?? 0) ? d.last_payment_amount_cents : null;
  // A later payment has no statement yet: go by what is owed beyond this statement.
  const isLater = item.date !== d.next_payment_due_date;
  const paidSince = Boolean(d.last_payment_date && d.last_statement_issue_date && d.last_payment_date >= d.last_statement_issue_date);
  const owed = Math.max(0, isLater
    ? (card.balance_cents ?? 0) - (paidSince || d.next_payment_due_date < today ? 0 : d.last_statement_balance_cents ?? 0)
    : d.last_statement_balance_cents ?? card.balance_cents ?? 0);
  if (last && !paysInterest) return { cents: owed, basis: 'in_full' };
  if (last) return { cents: Math.min(last, owed), basis: 'last_payment' };
  if (minimum) return { cents: Math.min(minimum, owed || minimum), basis: 'minimum' };
  return { cents: null, basis: 'unknown' };
}

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.round((sorted.length - 1) * q)];
};

/**
 * What usually leaves the accounts besides the known bills: groceries, gas,
 * cash, money sent to savings or friends. For a stretch of n days it looks at
 * every n-day stretch of the last three months and takes the middle half.
 */
function everydaySpending(transactions, { ids, billIds, today, longest }) {
  const own = transactions.filter((t) => ids.has(t.account_id));
  const from = [addDays(today, -HISTORY_DAYS), own[0]?.date ?? today].sort()[1];
  const days = daysBetween(from, today);
  if (days < MIN_HISTORY_DAYS) return null;

  const staysHere = (t) => t.is_transfer && own.some((o) => o.account_id !== t.account_id
    && o.amount_cents === -t.amount_cents && Math.abs(daysBetween(o.date, t.date)) <= 4);
  let spent = own.filter((t) => t.date >= from && t.date < today && t.amount_cents < 0
    && !billIds.has(t.id) && !isCardPayment(t) && !staysHere(t));
  // A car repair is not everyday spending: leave out anything bigger than a
  // whole month of all the rest, unless amounts like it come back.
  let total = spent.reduce((s, t) => s - t.amount_cents, 0);
  const oneOff = new Set();
  const biggestFirst = [...spent].sort((a, b) => a.amount_cents - b.amount_cents);
  for (const [i, t] of biggestFirst.entries()) {
    const rest = total + t.amount_cents;
    const isRare = -t.amount_cents > 2 * -(biggestFirst[i + 1]?.amount_cents ?? 0);
    if (rest <= 0 || !isRare || -t.amount_cents <= (rest / days) * 30) break;
    oneOff.add(t.id);
    total = rest;
  }
  spent = spent.filter((t) => !oneOff.has(t.id));

  const daily = Array(days).fill(0);
  for (const t of spent) daily[daysBetween(from, t.date)] -= t.amount_cents;
  const byLength = [{ low_cents: 0, high_cents: 0 }];
  for (let n = 1; n <= longest; n++) {
    // Not enough history for stretches this long: scale up a shorter one.
    const size = Math.min(n, days - 14);
    const sums = [];
    let sum = 0;
    daily.forEach((cents, i) => {
      sum += cents - (i >= size ? daily[i - size] : 0);
      if (i >= size - 1) sums.push(sum);
    });
    const before = byLength[n - 1];
    byLength.push({
      low_cents: Math.max(before.low_cents, Math.round((quantile(sums, 0.25) * n) / size)),
      high_cents: Math.max(before.high_cents, Math.round((quantile(sums, 0.75) * n) / size)),
    });
  }
  return { byLength, monthly_cents: Math.round((total / days) * 30), left_out_count: oneOff.size, from };
}

/** Rounded down to an amount that does not look more exact than it is. */
function roundDown(cents, size) {
  const step = size < 20000 ? 1000 : size < 200000 ? 5000 : size < 2000000 ? 10000 : 100000;
  return Math.floor(cents / step) * step;
}

/** Whether a purchase today fits: `yes`, `tight` or `no`, and from when it would. */
function canAfford(cents, { free, days, keep }) {
  // The least left over on any day from day i on.
  const room = (key) => {
    const out = [];
    for (let i = days.length - 1, least = Infinity; i >= 0; i--) out[i] = least = Math.min(least, days[i][key] - keep);
    return out;
  };
  const low = room('low_cents');
  const high = room('high_cents');
  const verdict = cents <= Math.min(free.low_cents, low[0]) ? 'yes' : cents <= Math.min(free.high_cents, high[0]) ? 'tight' : 'no';
  // Fits before payday, but bills after it would then be a problem.
  const problemLater = verdict !== 'yes' && cents <= (verdict === 'tight' ? free.low_cents : free.high_cents);
  const from = verdict === 'no' ? days.find((d, i) => i > 0 && cents <= low[i] && d.date > free.until)?.date ?? null : null;
  const lowest = days.reduce((a, b) => (b.low_cents < a.low_cents ? b : a));
  return { amount_cents: cents, verdict, problem_date: problemLater ? lowest.date : null, fits_from: from };
}

/**
 * @param {number} [options.amountCents] a purchase to check ("Can I afford this?")
 * `state` is `ready`, `old_balance`, `no_balance` or `no_accounts`; only
 * `ready` has an answer (`free`, `days`, `lowest`).
 * @param {number[]} [options.accountIds] only these accounts, for one person's view
 */
export function okUntilPayday(db, environment, { today = localDate(), amountCents = null, accountIds = null } = {}) {
  const settings = readSettings(db);
  const everyAccount = accountsDetailed(db, environment).filter((a) => !accountIds || accountIds.includes(a.id));
  const currency = mainCurrency(everyAccount); // currencies are never added together
  const accounts = inCurrency(everyAccount, currency);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const { bank, used } = pickAccounts(accounts, settings.account_ids);
  const ids = new Set(used.map((a) => a.id));
  const isOld = (a) => a.balance_date && daysBetween(a.balance_date, today) > OLD_BALANCE_DAYS;

  const result = {
    as_of: today,
    currency,
    left_out_accounts: leftOutAccounts(everyAccount.filter((a) => a.type === 'depository'), currency),
    settings,
    // Typed-in payments belong to no account, so a person's view has to leave them out.
    typed_payments_left_out: accountIds ? listScheduledPayments(db).filter((p) => p.direction === 'out').length : 0,
    accounts: bank.map((a) => ({
      id: a.id,
      name: a.display_name,
      balance_cents: a.balance_cents,
      balance_date: a.balance_date,
      is_linked: a.connection_id != null,
      is_old: Boolean(isOld(a)),
      counted: ids.has(a.id),
    })),
    state: 'ready',
  };
  if (!used.length) return { ...result, state: 'no_accounts' };
  if (used.some((a) => a.balance_cents == null)) return { ...result, state: 'no_balance' };
  if (used.some(isOld)) return { ...result, state: 'old_balance' };

  // Pending card swipes are often missing from the balance but not from what is available.
  const cash = used.reduce((s, a) => s + Math.min(a.balance_cents, a.available_cents ?? a.balance_cents), 0);
  const transactions = loadTransactions(db, environment, { today, accountIds });
  const lastDay = addDays(today, PAYDAY_SEARCH_DAYS);
  const items = inCurrency(upcomingPayments(db, environment, { from: addDays(today, -HISTORY_DAYS), to: lastDay, today, accountIds }).items, currency);

  // Only what moves money in or out of the accounts being counted.
  const unknown = [];
  const waiting = [];
  const entries = [];
  for (const i of items) {
    if (i.status === 'paid' || i.on_card) continue;
    const account = byId.get(i.account_id);
    if (account && i.source !== 'card' && !ids.has(account.id)) continue;
    if (i.status === 'unconfirmed' && daysBetween(i.date, today) > LATE_DAYS) continue;
    const entry = {
      date: i.date < today ? today : i.date,
      due_date: i.date,
      name: i.name, kind: i.kind, direction: i.direction, source: i.source, key: i.key, scheduled_id: i.scheduled_id ?? null,
      frequency: i.frequency, amount_cents: i.amount_cents, amount_is_estimate: i.amount_is_estimate, status: i.status, basis: null,
    };
    if (i.direction === 'in') {
      if (i.status === 'expected') entries.push(entry);
      else waiting.push(entry);
      continue;
    }
    if (i.source === 'card') {
      const { cents, basis } = cardPayment(i, account, transactions, today);
      if (cents == null) unknown.push(i.name);
      if (!cents) continue;
      Object.assign(entry, { amount_cents: cents, basis, amount_is_estimate: basis !== 'minimum' });
    }
    entries.push(entry);
  }
  entries.sort((a, b) => a.date.localeCompare(b.date));
  // Cards the app knows no payment for at all.
  if (!entries.some((e) => e.kind === 'card' && e.source !== 'card')) {
    for (const a of accounts) if (a.is_card && a.balance_cents > 0 && !a.card_details?.next_payment_due_date) unknown.push(a.display_name);
  }

  // Payday is the next sizeable income, not the $40 someone pays back.
  const income = entries.filter((e) => e.direction === 'in');
  const biggest = Math.max(0, ...income.map((e) => e.amount_cents));
  const payday = income.find((e) => e.amount_cents >= biggest / 2) ?? null;
  const until = payday?.date ?? addDays(today, NO_PAYDAY_DAYS);

  const behind = Math.max(...used.map((a) => (a.balance_date ? Math.max(0, daysBetween(a.balance_date, today)) : 0)));
  const billIds = new Set(items.filter((i) => i.status === 'paid' && i.transaction_id).map((i) => i.transaction_id));
  const everyday = everydaySpending(transactions, { ids, billIds, today, longest: PAYDAY_SEARCH_DAYS + OLD_BALANCE_DAYS });
  const usual = (days) => (settings.include_everyday && everyday ? everyday.byLength[days + behind] : { low_cents: 0, high_cents: 0 });

  // Bills due on payday itself count too: they can leave before the pay lands.
  const bills = entries.filter((e) => e.direction === 'out' && e.date <= until);
  const billsCents = bills.reduce((s, e) => s + e.amount_cents, 0);
  const spending = usual(daysBetween(today, until));
  const left = cash - billsCents - settings.keep_cents;
  const free = { until, low_cents: left - spending.high_cents, high_cents: left - spending.low_cents };
  const size = Math.max(Math.abs(free.low_cents), Math.abs(free.high_cents));
  free.low_rounded_cents = roundDown(free.low_cents, size);
  free.high_rounded_cents = roundDown(free.high_cents, size);
  free.status = free.low_rounded_cents > 0 ? 'ok' : free.high_rounded_cents > 0 ? 'tight' : 'short';

  let balance = cash;
  const days = Array.from({ length: CHART_DAYS }, (_, n) => {
    const date = addDays(today, n);
    for (const e of entries) if (e.date === date) balance += e.direction === 'in' ? e.amount_cents : -e.amount_cents;
    const s = usual(n);
    return {
      date,
      low_cents: balance - s.high_cents,
      expected_cents: balance - Math.round((s.low_cents + s.high_cents) / 2),
      high_cents: balance - s.low_cents,
    };
  });
  const lowest = days.reduce((a, b) => (b.expected_cents < a.expected_cents ? b : a));
  const surelyBelow = days.find((d) => d.high_cents < settings.keep_cents);
  const maybeBelow = days.find((d) => d.low_cents < settings.keep_cents);

  return {
    ...result,
    cash_cents: cash,
    payday: payday && { date: payday.date, name: payday.name, amount_cents: payday.amount_cents, amount_is_estimate: payday.amount_is_estimate },
    free,
    bills,
    bills_cents: billsCents,
    everyday: everyday && {
      low_cents: spending.low_cents,
      high_cents: spending.high_cents,
      monthly_cents: everyday.monthly_cents,
      learned_from: everyday.from,
      left_out_count: everyday.left_out_count,
    },
    // Known, but left out of the answer
    other_income: income.filter((e) => e.date < until),
    late_income: waiting,
    unknown_cards: [...new Set(unknown)],
    // The next 30 days
    entries: entries.filter((e) => e.date <= days[days.length - 1].date),
    days,
    lowest,
    warning: surelyBelow ? { level: 'likely', date: surelyBelow.date } : maybeBelow ? { level: 'possible', date: maybeBelow.date } : null,
    purchase: amountCents > 0 ? canAfford(amountCents, { free, days, keep: settings.keep_cents }) : null,
  };
}

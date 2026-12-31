/**
 * Upcoming payments: what is due and when.
 *
 * Three sources, most of them needing no typing:
 *   card       due dates and minimum payments the bank reports for cards
 *   found      payments (and paychecks) that repeat in the transactions
 *   scheduled  payments the person added by hand
 *
 * Used by the Calendar page, the Overview panel and the MCP server, on every
 * runtime, so it only uses plain SQL and no Node imports. Amounts are positive
 * integer cents; `direction` says whether money goes out or comes in.
 */
import { localDate } from './sync.js';
import {
  CORRECTED_TRANSACTIONS,
  IS_EXCLUDED,
  IS_INCOME,
  IS_INTEREST,
  IS_TRANSFER,
  VISIBLE_SQL,
  accountGroup,
  addDays,
  assertDate,
  assertMonth,
  currentMonth,
  monthRange,
  shiftMonth,
} from './classification.js';
import { inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
import { accountsDetailed } from './reports.js';

export class UpcomingError extends Error {}

export const FREQUENCIES = {
  once: 'Once',
  weekly: 'Every week',
  biweekly: 'Every 2 weeks',
  semimonthly: 'Twice a month', // found in transactions only
  monthly: 'Every month',
  quarterly: 'Every 3 months',
  yearly: 'Every year',
};
const SCHEDULABLE = Object.keys(FREQUENCIES).filter((f) => f !== 'semimonthly');
const PER_YEAR = { once: 0, weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12, quarterly: 4, yearly: 1 };
const MONTH_STEP = { monthly: 1, quarterly: 3, yearly: 12 };

const HISTORY_DAYS = 800; // enough to see a yearly bill twice
const STALE_DAYS = 120; // stop guessing from data older than this
const MAX_RANGE_DAYS = 400;

const dayNumber = (date) => Date.parse(`${date}T00:00:00Z`) / 86400000;
export const daysBetween = (a, b) => dayNumber(b) - dayNumber(a);
const dayOf = (date) => Number(date.slice(8, 10));
const inMonth = (month, day) => `${month}-${String(Math.min(day, dayOf(monthRange(month).to))).padStart(2, '0')}`;
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// ---------------------------------------------------------------------------
// Finding payments that repeat

// Checked in this order. `gap` is the accepted number of days between two
// payments: banks post early or late around weekends and holidays.
const CADENCES = [
  { frequency: 'weekly', gap: [6, 8], min: 5, grace: 5 },
  { frequency: 'biweekly', gap: [13, 15], min: 4, grace: 6 },
  { frequency: 'semimonthly', gap: [12, 19], min: 5, grace: 7 },
  { frequency: 'monthly', gap: [26, 35], min: 3, grace: 12 },
  { frequency: 'quarterly', gap: [84, 98], min: 3, grace: 20 },
  { frequency: 'yearly', gap: [350, 380], min: 2, grace: 30 },
];

const SHOPPING = new Set(['FOOD_AND_DRINK', 'GENERAL_MERCHANDISE', 'TRANSPORTATION', 'TRAVEL', 'HOME_IMPROVEMENT']);
const BILL_WORDS = /\b(ELECTRIC|ENERGY|POWER|WATER|SEWER|UTILIT\w*|INSURANCE|MORTGAGE|RENT|LOAN|WIRELESS|MOBILE|INTERNET|BROADBAND|TUITION|DAYCARE|HOA)\b/;
const CARD_PAYMENT_WORDS = /\b(CARD|CRD|CREDIT)\b.*\b(PAYMENT|AUTOPAY|PYMT|PMT|EPAY)\b|\b(PAYMENT|AUTOPAY|PYMT|PMT|EPAY)\b.*\b(CARD|CRD)\b/;

/** "NETFLIX.COM 8662 #12" and "Netflix.com 0193" are the same payee. */
function payeeKey(text) {
  return String(text ?? '')
    .toUpperCase()
    .split(/[^\p{L}\p{N}&']+/u)
    .filter((w) => w && !/\d/.test(w))
    .slice(0, 6)
    .join(' ');
}
const titleCase = (s) => s.toLowerCase().replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase());

export function loadTransactions(db, environment, { today, accountIds }) {
  return db
    .prepare(
      `SELECT t.id, t.account_id, t.date, t.amount_cents, t.description, t.merchant_name,
              t.bank_merchant_name, t.category_primary, t.category_detailed, t.category_source, a.type AS account_type,
              ${IS_EXCLUDED} AS is_excluded, ${IS_TRANSFER} AS is_transfer, ${IS_INCOME} AS is_income, ${IS_INTEREST} AS is_interest
         FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND a.type IN ('depository', 'credit')
          AND t.date >= @from AND t.date <= @today AND t.amount_cents <> 0
        ORDER BY t.date, t.id`
    )
    .all({ environment, from: addDays(today, -HISTORY_DAYS), today })
    .filter((t) => !accountIds || accountIds.includes(t.account_id));
}

export const isCardPayment = (t) =>
  t.account_type === 'depository' && t.amount_cents < 0 &&
  (t.category_detailed === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
    || (t.category_source === 'bank' && CARD_PAYMENT_WORDS.test(String(t.description).toUpperCase())));

/** Whether a transaction could be a bill or a paycheck at all. */
function canRepeat(t) {
  if (t.is_interest || t.is_excluded) return false;
  if (t.amount_cents > 0) {
    // Refunds and card payments received are not income; bank interest is noise.
    return t.account_type === 'depository' && Boolean(t.is_income) && !t.is_transfer
      && !/INTEREST|DIVIDEND/.test(`${t.category_detailed ?? ''} ${t.description}`.toUpperCase());
  }
  return !t.is_transfer || isCardPayment(t);
}

/** Same price every time, allowing for one price change. */
function isSteady(amounts) {
  let changes = 0;
  for (let i = 1; i < amounts.length; i++) {
    const diff = Math.abs(amounts[i] - amounts[i - 1]);
    if (diff > amounts[i - 1] * 0.4) return false;
    if (diff > Math.max(2, amounts[i - 1] * 0.01)) changes++;
  }
  return changes === 0 || (changes === 1 && amounts.length >= 3);
}

/** The latest price rise of a bill that otherwise costs the same every time. */
function priceRise(txs, frequency) {
  const last = txs[txs.length - 1];
  if (last.amount_cents > 0 || isCardPayment(last)) return null;
  const amounts = txs.map((t) => Math.abs(t.amount_cents));
  const same = (a, b) => Math.abs(a - b) <= Math.max(2, b * 0.01);
  let i = amounts.length - 1;
  while (i > 0 && same(amounts[i - 1], amounts[amounts.length - 1])) i--;
  const before = amounts[i - 1];
  if (!i || amounts[i] - before < 50) return null;
  if (frequency !== 'yearly' && !(i >= 2 && same(amounts[i - 2], before))) return null;
  return { from_cents: before, to_cents: amounts[i], date: txs[i].date };
}

function amountsLookRegular(txs, frequency) {
  const amounts = txs.slice(-6).map((t) => Math.abs(t.amount_cents));
  if (isSteady(amounts)) return true;
  const last = txs[txs.length - 1];
  if (last.amount_cents > 0) return true; // pay often varies
  const category = last.category_primary ?? '';
  const text = `${last.merchant_name ?? ''} ${last.description}`.toUpperCase();
  if (isCardPayment(last)) return true;
  if (['RENT_AND_UTILITIES', 'LOAN_PAYMENTS'].includes(category) || /INSURANCE/.test(last.category_detailed ?? '') || BILL_WORDS.test(text)) return true;
  // Shopping at the same store about once a month is a habit, not a bill.
  if (SHOPPING.has(category) || frequency === 'yearly') return false;
  return (Math.max(...amounts) - Math.min(...amounts)) / median(amounts) <= 0.25;
}

function findCadence(txs) {
  const recent = txs.slice(-12);
  const gaps = recent.slice(1).map((t, i) => daysBetween(recent[i].date, t.date));
  return CADENCES.find(({ frequency, gap: [lo, hi], min }) => {
    if (txs.length < min || !gaps.length) return false;
    const good = gaps.filter((g) => g >= lo && g <= hi).length;
    // One skipped or odd month is fine once there is enough history.
    if (good / gaps.length < 0.8) return false;
    // Payday on the 1st and 15th is also about 14 days apart, but drifts longer.
    if (frequency === 'biweekly' && gaps.reduce((a, b) => a + b, 0) / gaps.length > 14.4) return false;
    if (frequency === 'yearly' && SHOPPING.has(txs[0].category_primary)) return false;
    return amountsLookRegular(txs, frequency);
  });
}

/** The `count` days of the month that best fit the dates ("the 31st" also fits Feb 28). */
function usualDays(dates, count) {
  const days = dates.slice(-8).map(dayOf);
  const distance = (a, b) => Math.min(Math.abs(a - b), 30.4 - Math.abs(a - b));
  const options = [...new Set(days)].sort((a, b) => b - a);
  let best = null;
  for (const a of options) {
    for (const b of count === 2 ? options : [a]) {
      const cost = days.reduce((sum, d) => sum + Math.min(distance(d, a), distance(d, b)), 0);
      if (!best || cost < best.cost) best = { cost, days: a === b ? [a] : [Math.min(a, b), Math.max(a, b)] };
    }
  }
  return best.days;
}

/** Expected dates after the last payment seen, up to and including `to`. */
function datesAfter(txs, frequency, to) {
  const last = txs[txs.length - 1].date;
  const out = [];
  if (frequency === 'weekly' || frequency === 'biweekly') {
    const step = frequency === 'weekly' ? 7 : 14;
    for (let d = addDays(last, step); d <= to; d = addDays(d, step)) out.push(d);
    return out;
  }
  const step = MONTH_STEP[frequency] ?? 1;
  const days = usualDays(txs.map((t) => t.date), frequency === 'semimonthly' ? 2 : 1);
  // The scheduled day the last payment belongs to: rent due on the 1st can
  // post on the 30th or the 3rd, and must not be expected twice.
  const month = currentMonth(last);
  const nominal = [-1, 0, 1]
    .flatMap((m) => days.map((day) => inMonth(shiftMonth(month, m), day)))
    .reduce((a, b) => (Math.abs(daysBetween(b, last)) < Math.abs(daysBetween(a, last)) ? b : a));
  for (let m = currentMonth(nominal); m <= currentMonth(to); m = shiftMonth(m, step)) {
    for (const day of days) {
      const d = inMonth(m, day);
      if (d > nominal && d > last && d <= to) out.push(d);
    }
  }
  return out;
}

function kindOf(t) {
  if (t.amount_cents > 0) return 'income';
  if (isCardPayment(t)) return 'card';
  if (t.category_primary === 'LOAN_PAYMENTS'
    || (t.category_source === 'bank' && /\b(MORTGAGE|LOAN)\b/.test(String(t.description).toUpperCase()))) return 'loan';
  if (t.category_primary === 'ENTERTAINMENT' || /SUBSCRIPTION|STREAMING/.test(t.category_detailed ?? '')) return 'subscription';
  return 'bill';
}

/** Payments and paychecks that repeat, worked out from the transactions. */
function findRecurring(transactions, { dataThrough }) {
  const byPayee = new Map();
  for (const t of transactions) {
    if (!canRepeat(t)) continue;
    // The bank's name, so renaming a shop keeps what was removed or changed here.
    const payee = payeeKey(t.bank_merchant_name || t.description);
    if (!payee) continue;
    const key = `${t.amount_cents > 0 ? 'in' : 'out'}|${payee}`;
    if (!byPayee.has(key)) byPayee.set(key, []);
    byPayee.get(key).push(t);
  }

  const found = [];
  const add = (key, txs) => {
    const cadence = findCadence(txs);
    if (!cadence) return false;
    const last = txs[txs.length - 1];
    const amounts = txs.slice(-6).map((t) => Math.abs(t.amount_cents));
    const steady = isSteady(amounts);
    const recent = amounts.slice(-3);
    const next = datesAfter(txs, cadence.frequency, addDays(last.date, MAX_RANGE_DAYS))[0];
    // Judge "stopped" by how far the data reaches, not by today: a file
    // imported last month says nothing about this month.
    const through = dataThrough.get(last.account_id) ?? last.date;
    found.push({
      key,
      name: last.merchant_name || titleCase(payeeKey(last.description)),
      kind: kindOf(last),
      direction: last.amount_cents > 0 ? 'in' : 'out',
      frequency: cadence.frequency,
      amount_cents: steady ? recent[recent.length - 1] : Math.round(recent.reduce((s, a) => s + a, 0) / recent.length),
      amount_is_estimate: !steady,
      account_id: last.account_id,
      active: Boolean(next) && daysBetween(next, through) <= cadence.grace,
      price_rise: priceRise(txs, cadence.frequency),
      transactions: txs,
    });
    return true;
  };

  for (const [key, txs] of byPayee) {
    if (add(key, txs)) continue;
    // Two subscriptions from one company: look at each price on its own.
    const byPrice = [];
    for (const t of txs) {
      const amount = Math.abs(t.amount_cents);
      const group = byPrice.find((g) => Math.abs(g.amount - amount) <= g.amount * 0.02);
      if (group) group.txs.push(t);
      else byPrice.push({ amount, txs: [t] });
    }
    if (byPrice.length > 1) for (const g of byPrice) if (g.txs.length >= 3) add(`${key}|${g.amount}`, g.txs);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Payments the person adds

function parseAmount(value) {
  const text = String(value ?? '').trim().replace(/^\$\s*/, '');
  const cents = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text) ? Math.round(Number(text.replace(/,/g, '')) * 100) : 0;
  if (cents <= 0 || cents > 1_000_000_000_000) throw new UpcomingError('Enter an amount like 120 or 120.50.');
  return cents;
}

function parseDay(value, label) {
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && addDays(value, 0) === value;
  if (!ok) throw new UpcomingError(`${label} must be a real date.`);
  return value;
}

function readScheduled(input) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new UpcomingError('Give the payment a name, like "Rent".');
  if (name.length > 100) throw new UpcomingError('That name is too long (100 characters at most).');
  const direction = input.direction || 'out';
  if (!['out', 'in'].includes(direction)) throw new UpcomingError('Choose whether the money goes out or comes in.');
  if (!SCHEDULABLE.includes(input.frequency)) throw new UpcomingError('Choose how often it happens.');
  const firstDate = parseDay(input.first_date, 'The date');
  const endDate = input.end_date && input.frequency !== 'once' ? parseDay(input.end_date, 'The last date') : null;
  if (endDate && endDate < firstDate) throw new UpcomingError('The last date must be after the first one.');
  return {
    name,
    direction,
    amount_cents: parseAmount(input.amount),
    frequency: input.frequency,
    first_date: firstDate,
    end_date: endDate,
  };
}

export function listScheduledPayments(db) {
  return db.prepare('SELECT * FROM scheduled_payments ORDER BY name COLLATE NOCASE, id').all();
}

const getScheduled = (db, id) => db.prepare('SELECT * FROM scheduled_payments WHERE id = ?').get(Number(id));

/** Adds a payment. `replaces_key` makes it take over from a found one. */
export function addScheduledPayment(db, input) {
  const p = readScheduled(input);
  const key = typeof input.replaces_key === 'string' && input.replaces_key ? input.replaces_key.slice(0, 300) : null;
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO scheduled_payments (name, direction, amount_cents, frequency, first_date, end_date, replaces_key)
       VALUES (@name, @direction, @amount_cents, @frequency, @first_date, @end_date, @replaces_key)`
    )
    .run({ ...p, replaces_key: key });
  return getScheduled(db, lastInsertRowid);
}

export function updateScheduledPayment(db, id, input) {
  if (!getScheduled(db, id)) return undefined;
  db.prepare(
    `UPDATE scheduled_payments SET name = @name, direction = @direction, amount_cents = @amount_cents,
            frequency = @frequency, first_date = @first_date, end_date = @end_date, updated_at = datetime('now')
      WHERE id = @id`
  ).run({ ...readScheduled(input), id: Number(id) });
  return getScheduled(db, id);
}

export function deleteScheduledPayment(db, id) {
  return db.prepare('DELETE FROM scheduled_payments WHERE id = ?').run(Number(id)).changes > 0;
}

/** "This is not a regular payment": leaves a found one out until it is put back. */
export function hideRecurring(db, { key, name }) {
  if (typeof key !== 'string' || !key || key.length > 300) throw new UpcomingError('Choose a payment to remove.');
  const label = (typeof name === 'string' && name.trim().slice(0, 100)) || 'Payment';
  db.prepare('INSERT INTO hidden_recurring (key, name) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET name = excluded.name').run(key, label);
}

export function unhideRecurring(db, key) {
  return db.prepare('DELETE FROM hidden_recurring WHERE key = ?').run(String(key ?? '')).changes > 0;
}

function scheduledDates(p, from, to) {
  const end = p.end_date && p.end_date < to ? p.end_date : to;
  if (p.frequency === 'once') return p.first_date >= from && p.first_date <= end ? [p.first_date] : [];
  const out = [];
  if (p.frequency === 'weekly' || p.frequency === 'biweekly') {
    const step = p.frequency === 'weekly' ? 7 : 14;
    const skip = Math.max(0, Math.ceil(daysBetween(p.first_date, from) / step));
    for (let d = addDays(p.first_date, skip * step); d <= end; d = addDays(d, step)) out.push(d);
    return out;
  }
  for (let m = currentMonth(p.first_date); m <= currentMonth(end); m = shiftMonth(m, MONTH_STEP[p.frequency])) {
    const d = inMonth(m, dayOf(p.first_date));
    if (d >= from && d <= end) out.push(d);
  }
  return out;
}

/** The transaction that looks like this added payment going through, if any. */
function matchTransaction(p, date, transactions, used) {
  const name = payeeKey(p.name);
  const window = p.frequency === 'weekly' ? 3 : 5;
  let best = null;
  for (const t of transactions) {
    if (used.has(t.id) || (t.amount_cents > 0) !== (p.direction === 'in')) continue;
    const away = Math.abs(daysBetween(date, t.date));
    if (away > window) continue;
    const off = Math.abs(Math.abs(t.amount_cents) - p.amount_cents) / p.amount_cents;
    const sameName = name && [t.merchant_name, t.bank_merchant_name, t.description].some((n) => payeeKey(n).includes(name));
    if (off > (sameName ? 0.35 : 0.005)) continue;
    const score = (sameName ? 0 : 10) + away;
    if (!best || score < best.score) best = { score, t };
  }
  return best?.t ?? null;
}

// ---------------------------------------------------------------------------
// Putting it together

function buildItems(db, environment, { from, to, today, accountIds }) {
  const accounts = accountsDetailed(db, environment).filter((a) => !accountIds || accountIds.includes(a.id));
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const currency = mainCurrency(accounts);
  const transactions = loadTransactions(db, environment, { today, accountIds });

  // How far each account's data reaches: its last sync, or its last transaction.
  const synced = new Map(
    db.prepare('SELECT id, last_synced_at FROM connections').all().map((c) => [c.id, c.last_synced_at?.slice(0, 10)])
  );
  const dataThrough = new Map();
  for (const t of transactions) dataThrough.set(t.account_id, t.date);
  for (const a of accounts) {
    const sync = synced.get(a.connection_id);
    if (sync && sync > (dataThrough.get(a.id) ?? '')) dataThrough.set(a.id, sync < today ? sync : today);
  }

  const items = [];
  const used = new Set(); // transactions already shown as someone's payment
  const push = (item) => {
    if (item.date < from || item.date > to) return;
    const account = byId.get(item.account_id);
    items.push({
      ...item,
      currency: account?.currency ?? currency,
      account_name: account?.display_name ?? null,
      // Bought with a card: it leaves the bank later, with the card payment.
      on_card: item.kind !== 'card' && Boolean(account?.is_card),
    });
  };

  // 1. Cards with a due date from the bank
  const dueCards = accounts.filter((a) => {
    const due = a.card_details?.next_payment_due_date;
    return a.is_card && due && daysBetween(due, today) <= STALE_DAYS;
  });
  for (const c of dueCards) {
    const d = c.card_details;
    const due = d.next_payment_due_date;
    const base = {
      source: 'card', kind: 'card', direction: 'out', name: c.display_name, account_id: c.id,
      frequency: 'monthly', key: `card|${c.id}`,
    };
    const nothingDue = d.minimum_payment_cents === 0 || (!d.minimum_payment_cents && d.last_statement_balance_cents === 0);
    if (!nothingDue) {
      const minimumPaid = d.minimum_payment_cents > 0 && d.last_payment_amount_cents >= d.minimum_payment_cents
        && Boolean(d.last_payment_date) && Boolean(d.last_statement_issue_date) && d.last_payment_date >= d.last_statement_issue_date;
      push({
        ...base,
        date: due,
        amount_cents: d.minimum_payment_cents,
        amount_is_estimate: false,
        statement_balance_cents: d.last_statement_balance_cents,
        status: d.is_overdue ? 'overdue' : minimumPaid ? 'paid' : due >= today ? 'expected' : 'unconfirmed',
      });
    }
    // Later statements do not exist yet, so only the day is known.
    if (c.balance_cents > 0) {
      for (let m = shiftMonth(currentMonth(due), 1); m <= currentMonth(to); m = shiftMonth(m, 1)) {
        const date = inMonth(m, dayOf(due));
        if (date >= today) push({ ...base, date, amount_cents: null, amount_is_estimate: true, statement_balance_cents: null, status: 'expected' });
      }
    }
  }

  // 2. Payments the person added (not tied to an account, so only for "all accounts")
  const scheduled = accountIds ? [] : listScheduledPayments(db);
  for (const p of scheduled) {
    for (const date of scheduledDates(p, addDays(from, -5), addDays(to, 5))) {
      const t = date <= addDays(today, 5) ? matchTransaction(p, date, transactions, used) : null;
      if (t) used.add(t.id);
      push({
        source: 'scheduled', kind: p.direction === 'in' ? 'income' : 'bill', direction: p.direction, name: p.name,
        key: `scheduled|${p.id}`, scheduled_id: p.id, frequency: p.frequency,
        account_id: t?.account_id ?? null,
        transaction_id: t?.id ?? null,
        date: t?.date ?? date,
        amount_cents: t ? Math.abs(t.amount_cents) : p.amount_cents,
        amount_is_estimate: false,
        status: t ? 'paid' : date >= today ? 'expected' : 'unconfirmed',
      });
    }
  }

  // 3. Payments that repeat in the transactions
  const hidden = db.prepare('SELECT key, name FROM hidden_recurring ORDER BY name COLLATE NOCASE').all();
  const hiddenKeys = new Set(hidden.map((x) => x.key));
  const cards = accounts.filter((a) => a.is_card);
  const alreadyDue = (r) => r.kind === 'card' && dueCards.length > 0 && (dueCards.length === cards.length
    || r.transactions.some((t) => dueCards.some(({ card_details: d }) => d.last_payment_date
      && d.last_payment_amount_cents === -t.amount_cents && Math.abs(daysBetween(d.last_payment_date, t.date)) <= 5)));
  const takenOver = (r) => scheduled.some((p) => {
    if (p.replaces_key === r.key) return true;
    const name = payeeKey(p.name);
    const payee = r.key.split('|')[1];
    return p.direction === r.direction && name && (payee.includes(name) || name.includes(payee))
      && Math.abs(p.amount_cents - r.amount_cents) <= r.amount_cents * 0.35;
  });
  const recurring = [];
  for (const r of findRecurring(transactions, { dataThrough })) {
    if (hiddenKeys.has(r.key) || alreadyDue(r)) continue;
    const { transactions: txs, active, price_rise, ...base } = r;
    for (const t of txs) {
      if (used.has(t.id)) continue;
      push({
        ...base, source: 'found', date: t.date, amount_cents: Math.abs(t.amount_cents), amount_is_estimate: false,
        account_id: t.account_id, transaction_id: t.id, status: 'paid',
      });
    }
    const last = txs[txs.length - 1].date;
    if (!active || takenOver(r) || daysBetween(last, today) > STALE_DAYS + 366 / PER_YEAR[r.frequency]) continue;
    const dates = datesAfter(txs, r.frequency, to > addDays(today, MAX_RANGE_DAYS) ? to : addDays(today, MAX_RANGE_DAYS));
    for (const date of dates) push({ ...base, source: 'found', date, status: date >= today ? 'expected' : 'unconfirmed' });
    recurring.push({
      ...base,
      source: 'found',
      currency: byId.get(r.account_id)?.currency ?? currency,
      account_name: byId.get(r.account_id)?.display_name ?? null,
      next_date: dates.find((d) => d >= today) ?? null,
      last_date: last,
      price_rise,
    });
  }
  for (const p of scheduled) {
    recurring.push({
      source: 'scheduled', key: `scheduled|${p.id}`, scheduled_id: p.id, name: p.name,
      kind: p.direction === 'in' ? 'income' : 'bill', direction: p.direction, frequency: p.frequency,
      amount_cents: p.amount_cents, amount_is_estimate: false, currency, account_id: null, account_name: null,
      first_date: p.first_date, end_date: p.end_date,
      next_date: scheduledDates(p, today, addDays(today, MAX_RANGE_DAYS))[0] ?? null,
      last_date: null,
    });
  }
  for (const r of recurring) r.monthly_cents = Math.round((r.amount_cents * PER_YEAR[r.frequency]) / 12);
  recurring.sort((a, b) => (a.next_date ?? '9999').localeCompare(b.next_date ?? '9999') || b.amount_cents - a.amount_cents);

  items.sort((a, b) => a.date.localeCompare(b.date) || a.direction.localeCompare(b.direction) * -1 || (b.amount_cents ?? 0) - (a.amount_cents ?? 0));
  return { items, recurring, hidden, accounts, currency };
}

/** What is still to come in a list of items, in one currency. Card purchases are kept apart so nothing is counted twice. */
function sumItems(items, currency) {
  const open = inCurrency(items, currency).filter((i) => i.status === 'expected' || i.status === 'overdue');
  const sum = (list) => list.reduce((s, i) => s + (i.amount_cents ?? 0), 0);
  const out = open.filter((i) => i.direction === 'out');
  return {
    due_cents: sum(out.filter((i) => !i.on_card)),
    charged_to_cards_cents: sum(out.filter((i) => i.on_card)),
    income_cents: sum(open.filter((i) => i.direction === 'in')),
    payment_count: out.length,
    unknown_amount_count: out.filter((i) => i.amount_cents == null).length,
  };
}

/**
 * Everything due (and already paid) between two days, or in one month.
 * Status of each item: `expected`, `paid`, `overdue` (the bank says so) or
 * `unconfirmed` (its day has passed but no matching transaction is here yet).
 */
export function upcomingPayments(db, environment, { month, from, to, accountIds = null, today = localDate() } = {}) {
  if (from || to) {
    from = parseDay(from ?? today, 'from');
    to = parseDay(to ?? addDays(from, 29), 'to');
  } else {
    ({ from, to } = monthRange(assertMonth(month || currentMonth(today))));
  }
  assertDate(today, 'today');
  if (to < from) throw new RangeError('The end date must be after the start date.');
  if (daysBetween(from, to) > MAX_RANGE_DAYS) throw new RangeError('Choose a range of about a year or less.');

  // One pass over a window that covers the range and the next 30 days.
  const soonEnd = addDays(today, 29);
  const all = buildItems(db, environment, {
    from: from < today ? from : today,
    to: to > soonEnd ? to : soonEnd,
    today,
    accountIds,
  });
  const items = all.items.filter((i) => i.date >= from && i.date <= to);
  const soon = all.items.filter((i) => i.date >= today && i.date <= soonEnd);

  const cashAccounts = inCurrency(all.accounts, all.currency).filter((a) => accountGroup(a) === 'cash' && a.balance_cents != null);
  const cash = cashAccounts.length ? cashAccounts.reduce((s, a) => s + a.balance_cents, 0) : null;
  const payday = inCurrency(soon, all.currency).find((i) => i.direction === 'in' && i.status === 'expected' && i.date > today)?.date ?? null;

  return {
    as_of: today,
    from,
    to,
    currency: all.currency,
    left_out_accounts: leftOutAccounts(all.accounts, all.currency),
    items,
    totals: sumItems(items, all.currency),
    next_30_days: {
      from: today,
      to: soonEnd,
      ...sumItems(soon, all.currency),
      cash_cents: cash,
      next_income_date: payday,
    },
    recurring: all.recurring,
    monthly_bills_cents: inCurrency(all.recurring, all.currency).filter((r) => r.direction === 'out').reduce((s, r) => s + r.monthly_cents, 0),
    hidden: all.hidden,
  };
}

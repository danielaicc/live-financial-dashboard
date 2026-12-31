/**
 * A simple monthly budget: an amount per category (and optionally one for all
 * spending), compared with what was spent.
 *
 * Spending is counted exactly as in Reports: same categories, same corrected
 * transactions, refunds taken off, transfers and card payments left out.
 *
 * "On pace" compares spending with what is usual by this day: the share of the
 * month gone by, or more when a category is always spent early (rent on the
 * 1st), so a bill that came as expected never looks like overspending.
 *
 * Plain SQL and no Node imports, so it runs on every runtime. Integer cents.
 */
import {
  CORRECTED_TRANSACTIONS,
  EXCLUDED_CATEGORY,
  INTEREST_CATEGORY,
  IS_SPENDING,
  VISIBLE_SQL,
  addDays,
  assertDate,
  assertMonth,
  categoryLabel,
  monthRange,
  shiftMonth,
  spendingCategorySql,
} from './classification.js';
import { leftOutAccounts, mainCurrency } from './currency.js';
import { parseCategory } from './corrections.js';
import { localDate } from './localDate.js';
import { accountsDetailed } from './reports.js';

export class BudgetError extends Error {}

/** The budget for everything together. */
export const ALL_SPENDING = 'ALL';

const HISTORY_MONTHS = 12;
const USUAL_MONTHS = 3; // suggestions and the usual pattern come from these
const MAX_AMOUNT_CENTS = 1_000_000_000;
const MAX_CHANGES = 200;
const QUIET_DAYS = 4; // one big shop on the 2nd says nothing about the month
const AHEAD_SHARE = 0.15; // how far past the mark counts as running ahead
const AHEAD_MIN_CENTS = 1000;
const SAME_PATTERN = 0.25; // months whose shares differ less follow a pattern
const MIN_SUGGESTION_CENTS = 1000;

// Money that Reports never counts as spending, so a budget for it would stay at zero.
const NEVER_SPENDING = new Set(['INCOME', 'TRANSFER_IN', 'TRANSFER_OUT', EXCLUDED_CATEGORY]);
const NEVER_SPENDING_DETAILED = new Set(['LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'BANK_FEES_INTEREST_CHARGE']);

const labelOf = (category) => (category === ALL_SPENDING ? 'All spending' : categoryLabel(category));

// ---------------------------------------------------------------------------
// The amounts

const allRows = (db) => db.prepare('SELECT category, from_month, amount_cents FROM budgets ORDER BY from_month').all();

/** category -> amount in force in `month`. */
function amountsIn(rows, month) {
  const amounts = new Map();
  for (const r of rows) {
    if (r.from_month > month) continue;
    if (r.amount_cents == null) amounts.delete(r.category);
    else amounts.set(r.category, r.amount_cents);
  }
  return amounts;
}

function parseBudgetCategory(db, value) {
  if (String(value ?? '').trim().toUpperCase() === ALL_SPENDING) return ALL_SPENDING;
  const { primary, detailed } = parseCategory(db, value);
  if (NEVER_SPENDING.has(primary) || NEVER_SPENDING_DETAILED.has(detailed)) {
    throw new BudgetError(`${categoryLabel(detailed ?? primary)} is not counted as spending, so it can't have a budget.`);
  }
  return detailed ?? primary;
}

/** Dollars as typed, to cents. Nothing typed means "no budget". */
function parseAmount(value) {
  const text = String(value ?? '').trim().replace(/^\$\s*/, '');
  if (!text) return null;
  const cents = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text) ? Math.round(Number(text.replace(/,/g, '')) * 100) : 0;
  if (cents <= 0 || cents > MAX_AMOUNT_CENTS) throw new BudgetError('Enter an amount like 400 or 62.50.');
  return cents;
}

/**
 * Sets, changes or removes budgets from this month on; earlier months keep
 * theirs. `changes`: [{ category, amount }], amount in dollars, empty to remove.
 * Returns the amounts from before in the same shape, for undo.
 */
export function saveBudget(db, changes, { today = localDate() } = {}) {
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_CHANGES) throw new BudgetError('Choose a category and an amount.');
  const wanted = changes.map((c) => ({ category: parseBudgetCategory(db, c?.category), cents: parseAmount(c?.amount) }));
  const month = today.slice(0, 7);
  const put = db.prepare(
    `INSERT INTO budgets (category, from_month, amount_cents) VALUES (?, ?, ?)
     ON CONFLICT (category, from_month) DO UPDATE SET amount_cents = excluded.amount_cents, updated_at = datetime('now')`
  );
  const drop = db.prepare('DELETE FROM budgets WHERE category = ? AND from_month = ?');
  return db.transaction(() => {
    const rows = allRows(db);
    const now = amountsIn(rows, month);
    const before = amountsIn(rows, shiftMonth(month, -1));
    const previous = [...new Set(wanted.map((w) => w.category))]
      .map((category) => ({ category, amount: now.has(category) ? (now.get(category) / 100).toFixed(2) : null }));
    for (const { category, cents } of wanted) {
      // Same as last month: no change to remember.
      if ((before.get(category) ?? null) === cents) drop.run(category, month);
      else put.run(category, month, cents);
    }
    return { month, previous };
  })();
}

// ---------------------------------------------------------------------------
// The spending

/** Spending per category and day. The same rows and categories as `by_category` in Reports. */
function dailySpending(db, environment, { from, to, currency }) {
  return db
    .prepare(
      `SELECT ${spendingCategorySql()} AS main, ${spendingCategorySql(true)} AS detailed, t.date, SUM(-t.amount_cents) AS cents
         FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND a.currency = @currency AND ${IS_SPENDING} AND t.date >= @from AND t.date <= @to
        GROUP BY main, detailed, t.date`
    )
    .all({ environment, currency, from, to })
    .map((r) => ({ ...r, month: r.date.slice(0, 7), day: Number(r.date.slice(8)) }));
}

const isIn = (category) => (r) => category === ALL_SPENDING || r.main === category || r.detailed === category;
const sum = (rows) => rows.reduce((s, r) => s + r.cents, 0);

/** The share of a month's spending that is usual by this day, 0 to 1. Never less than the share of the month gone by. */
function usualShare(rows, { month, day, days }) {
  const past = day / days;
  if (day >= days) return 1;
  const shares = [];
  for (let back = 1; back <= USUAL_MONTHS; back++) {
    const inMonth = rows.filter((r) => r.month === shiftMonth(month, -back));
    const total = sum(inMonth);
    if (total > 0) shares.push(Math.min(1, Math.max(0, sum(inMonth.filter((r) => r.day <= day)) / total)));
  }
  if (shares.length < 2 || Math.max(...shares) - Math.min(...shares) > SAME_PATTERN) return past;
  return Math.max(past, shares.reduce((a, b) => a + b, 0) / shares.length);
}

/** One budget against its spending. `now` ({ month, day, days }) only for the month still running. */
function compare(category, budget, rows, { month, now }) {
  const own = rows.filter(isIn(category));
  const spent = sum(own.filter((r) => r.month === month));
  const line = { category, label: labelOf(category), budget_cents: budget, spent_cents: spent, left_cents: budget - spent };
  if (!now) return { ...line, usual_by_now_cents: null, status: spent > budget ? 'over' : 'within', heading_over_cents: 0 };
  const usual = Math.round(budget * usualShare(own, now));
  const past = spent - usual;
  const ahead = now.day > QUIET_DAYS && now.day < now.days && past > Math.max(AHEAD_MIN_CENTS, budget * AHEAD_SHARE);
  return {
    ...line,
    usual_by_now_cents: usual,
    is_last_day: now.day === now.days,
    status: spent > budget ? 'over' : ahead ? 'ahead' : 'on_pace',
    // If the rest of the month goes as budgeted
    heading_over_cents: ahead ? past : 0,
  };
}

/** Adds up budgets without counting "Groceries" again inside "Food and drink". */
function plannedCategories(amounts, mainOf) {
  return [...amounts.keys()].filter((c) => c !== ALL_SPENDING && !(mainOf(c) !== c && amounts.has(mainOf(c))));
}

function monthTotals(amounts, rows, month, mainOf) {
  const inMonth = rows.filter((r) => r.month === month);
  if (amounts.has(ALL_SPENDING)) return { budget_cents: amounts.get(ALL_SPENDING), spent_cents: sum(inMonth) };
  const planned = plannedCategories(amounts, mainOf);
  return {
    budget_cents: planned.reduce((s, c) => s + amounts.get(c), 0),
    spent_cents: planned.reduce((s, c) => s + sum(inMonth.filter(isIn(c))), 0),
  };
}

// ---------------------------------------------------------------------------
// Suggested amounts

/** Up to an amount a person would pick: $437 becomes $450. */
function roundUp(cents) {
  const step = cents <= 10000 ? 500 : cents <= 50000 ? 1000 : cents <= 200000 ? 2500 : 5000;
  return Math.ceil(cents / step) * step;
}

/** What is usual per month, from the last full months, or the last 30 days when there are none. */
function usualSpending(db, environment, rows, { month, today }) {
  const first = db
    .prepare(`SELECT MIN(t.date) FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN connections c ON c.id = a.connection_id WHERE ${VISIBLE_SQL}`)
    .pluck()
    .get({ environment });
  const months = Array.from({ length: USUAL_MONTHS }, (_, i) => shiftMonth(month, -1 - i)).filter((m) => first && first <= `${m}-07`);
  const recent = months.length
    ? rows.filter((r) => months.includes(r.month))
    : rows.filter((r) => r.date > addDays(today, -30) && r.date <= today);
  const average = (list) => Math.round(sum(list) / Math.max(1, months.length));

  const usual = { [ALL_SPENDING]: average(recent) };
  for (const key of new Set(recent.flatMap((r) => [r.main, r.detailed]))) usual[key] = average(recent.filter(isIn(key)));
  const items = [...new Set(recent.map((r) => r.main))]
    .filter((c) => c !== 'UNCATEGORIZED' && c !== INTEREST_CATEGORY && usual[c] >= MIN_SUGGESTION_CENTS)
    .sort((a, b) => usual[b] - usual[a])
    .map((category) => ({
      category,
      label: labelOf(category),
      average_cents: usual[category],
      amount_cents: roundUp(usual[category]),
      // A trip in one month of three is not a monthly habit.
      is_regular: months.length < 2 || months.filter((m) => sum(recent.filter((r) => r.month === m && r.main === category)) > 0).length >= 2,
    }));
  return { usual, suggestions: { month_count: months.length, items } };
}

// ---------------------------------------------------------------------------

/** Whether any budget was ever set. */
export const hasBudget = (db) => Boolean(db.prepare('SELECT 1 FROM budgets LIMIT 1').get());

/**
 * The budget for one month (default: this month) against its spending.
 * A line's `status` is `on_pace`, `ahead` or `over` in the month still
 * running, and `within` or `over` once it has ended.
 */
export function budgetOverview(db, environment, { month, today = localDate() } = {}) {
  assertDate(today, 'today');
  const current = today.slice(0, 7);
  const shown = month ? assertMonth(month) : current;
  if (shown > current) throw new RangeError('Choose this month or an earlier one.');

  const accounts = accountsDetailed(db, environment);
  const currency = mainCurrency(accounts); // currencies are never added together
  const oldest = shiftMonth(current, -HISTORY_MONTHS);
  const rows = dailySpending(db, environment, {
    currency, from: monthRange(shown < oldest ? shown : oldest).from, to: monthRange(current).to,
  });
  const mains = new Map(rows.map((r) => [r.detailed, r.main]));
  const mainOf = (category) => {
    if (mains.has(category) && category !== 'UNCATEGORIZED') return mains.get(category);
    return category === ALL_SPENDING ? category : parseCategoryQuietly(db, category);
  };

  const saved = allRows(db);
  const amounts = amountsIn(saved, shown);
  const lastDay = Number(monthRange(shown).to.slice(8));
  const now = shown === current ? { month: shown, day: Number(today.slice(8)), days: lastDay } : null;
  const lines = [...amounts]
    .filter(([c]) => c !== ALL_SPENDING)
    .map(([category, cents]) => compare(category, cents, rows, { month: shown, now }))
    .sort((a, b) => b.budget_cents - a.budget_cents || a.label.localeCompare(b.label));

  const inMonth = rows.filter((r) => r.month === shown);
  const planned = plannedCategories(amounts, mainOf);
  const rest = inMonth.filter((r) => !planned.some((c) => isIn(c)(r)));
  const others = [...new Set(rest.map((r) => r.main))]
    .map((category) => ({ category, label: labelOf(category), spent_cents: sum(rest.filter((r) => r.main === category)) }))
    .sort((a, b) => b.spent_cents - a.spent_cents);

  const firstMonth = saved.find((r) => r.amount_cents != null)?.from_month ?? null;
  const history = [];
  for (let m = current; firstMonth && m >= firstMonth && m > oldest; m = shiftMonth(m, -1)) {
    const then = amountsIn(saved, m);
    if (!then.size) continue;
    const totals = monthTotals(then, rows, m, mainOf);
    history.push({ month: m, ...totals, left_cents: totals.budget_cents - totals.spent_cents });
  }

  return {
    as_of: today,
    month: shown,
    is_current: shown === current,
    first_month: firstMonth,
    day: now?.day ?? null,
    days_in_month: lastDay,
    currency,
    left_out_accounts: leftOutAccounts(accounts, currency),
    is_set: amounts.size > 0,
    spent_cents: sum(inMonth),
    all_spending: amounts.has(ALL_SPENDING) ? compare(ALL_SPENDING, amounts.get(ALL_SPENDING), rows, { month: shown, now }) : null,
    lines,
    totals: monthTotals(amounts, rows, shown, mainOf),
    not_budgeted: { spent_cents: sum(rest), categories: others },
    history,
    ...(now ? usualSpending(db, environment, rows, { month: shown, today }) : { usual: {}, suggestions: null }),
  };
}

function parseCategoryQuietly(db, category) {
  try {
    return parseCategory(db, category).primary;
  } catch {
    return category; // a code no transaction uses any more
  }
}

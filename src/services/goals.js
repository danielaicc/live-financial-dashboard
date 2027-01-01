/**
 * Savings goals, and the cushion: "You could cover 2.4 months".
 *
 *   cushion = money in the accounts you could use right away
 *             - money already set aside for goals
 *   months  = cushion / what usually goes out in a month
 *
 * Every goal gets a weekly amount. With a date it is what the date needs;
 * without one it is a share of what is usually left over, so the app never
 * suggests more than the person seems to have.
 *
 * When in doubt the cushion comes out smaller, never bigger: months are
 * rounded down and spending nobody sorted counts as a basic need.
 *
 * Plain SQL and no Node imports, so it runs on every runtime. Integer cents.
 */
import {
  CORRECTED_TRANSACTIONS, INTEREST_CATEGORY, IS_INCOME, IS_SPENDING, IS_TRANSFER, VISIBLE_SQL,
  addDays, assertDate, monthRange, shiftMonth, spendingCategorySql,
} from './classification.js';
import { inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
import { localDate } from './localDate.js';
import { accountsDetailed } from './reports.js';
import { getUiSetting } from './uiSettings.js';

export class GoalError extends Error {}

export const CUSHION_SETTINGS_KEY = 'cushion';

const DEFAULT_TARGET_MONTHS = 3;
const MAX_TARGET_MONTHS = 24;
const USUAL_MONTHS = 3; // the same months the budget learns from
const MONTH_COMPLETE_DAYS = 5; // a file that stops this close to the end covers the month
const MAX_GOALS = 50;
const MAX_NAME = 60;
const MAX_CENTS = 1_000_000_000_00;
const MAX_YEARS_AHEAD = 50;
const SPARE_SHARE = 0.5; // leaves room for a month that costs more
const WEEKLY_STEP_CENTS = 500;
const BEHIND_AFTER_DAYS = 14;
const BEHIND_SHARE = 0.1;
const BEHIND_MIN_CENTS = 2000;

// Money that costs something to take out, or is meant for one thing only.
const NOT_REACHABLE = /\bcds?\b|certificate|hsa|health|529|escrow/i;

// What is hard to stop paying. Anything not listed can wait for a while.
const BASIC_MAIN = new Set(['RENT_AND_UTILITIES', 'TRANSPORTATION', 'MEDICAL', 'LOAN_PAYMENTS', 'UNCATEGORIZED', INTEREST_CATEGORY]);
const BASIC_DETAILED = new Set([
  'FOOD_AND_DRINK_GROCERIES', 'GENERAL_SERVICES_INSURANCE', 'GENERAL_SERVICES_CHILDCARE', 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT',
]);
const isBasic = (r) => BASIC_MAIN.has(r.main) || BASIC_DETAILED.has(r.detailed)
  || (r.main === 'FOOD_AND_DRINK' && r.detailed === 'UNCATEGORIZED'); // could all be groceries

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const usable = (a) => Math.min(a.balance_cents, a.available_cents ?? a.balance_cents);

// ---------------------------------------------------------------------------
// A usual month

/** What usually comes in and goes out, from the last full months there are transactions for. */
function usualMonth(db, environment, { accounts, currency, today }) {
  const from = `FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id
      LEFT JOIN connections c ON c.id = a.connection_id
     WHERE ${VISIBLE_SQL} AND a.currency = @currency AND t.date <= @to`;
  const { first, last } = db.prepare(`SELECT MIN(t.date) AS first, MAX(t.date) AS last ${from}`).get({ environment, currency, to: today });
  if (!first) return null;
  // Someone who last added a file in October has no spending for November, not a cheap month.
  const lastMonth = last.slice(0, 7);
  const isComplete = lastMonth < today.slice(0, 7) && daysBetween(last, monthRange(lastMonth).to) <= MONTH_COMPLETE_DAYS;
  const after = isComplete ? shiftMonth(lastMonth, 1) : lastMonth;
  const months = Array.from({ length: USUAL_MONTHS }, (_, i) => shiftMonth(after, -1 - i)).filter((m) => first <= `${m}-07`);
  if (!months.length) return null;

  const range = { environment, currency, from: monthRange(months[months.length - 1]).from, to: monthRange(months[0]).to };
  const spending = db
    .prepare(
      `SELECT ${spendingCategorySql()} AS main, ${spendingCategorySql(true)} AS detailed, SUM(-t.amount_cents) AS cents
         ${from} AND t.date >= @from AND ${IS_SPENDING} GROUP BY main, detailed`
    )
    .all(range);
  const income = db.prepare(`SELECT COALESCE(SUM(t.amount_cents), 0) ${from} AND t.date >= @from AND ${IS_INCOME} AND NOT ${IS_TRANSFER}`).pluck().get(range);
  // Normally a card payment is not spending, because the purchases on the card
  // are. Without any card in the app, the payment is all there is to see.
  const cardPayments = accounts.some((a) => a.is_card) ? 0 : db
    .prepare(`SELECT COALESCE(SUM(-t.amount_cents), 0) ${from} AND t.date >= @from AND t.amount_cents < 0 AND t.category_detailed = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'`)
    .pluck().get(range);

  const sum = (rows) => rows.reduce((s, r) => s + r.cents, 0);
  const aMonth = (cents) => Math.round(cents / months.length);
  return {
    from: range.from,
    to: range.to,
    month_count: months.length,
    spending_cents: aMonth(sum(spending) + cardPayments),
    basics_cents: aMonth(Math.max(0, sum(spending.filter(isBasic))) + cardPayments),
    card_payments_cents: aMonth(cardPayments),
    income_cents: aMonth(income),
  };
}

// ---------------------------------------------------------------------------
// The goals

const allGoals = (db) => db.prepare('SELECT * FROM goals ORDER BY done_on IS NOT NULL, target_date IS NULL, target_date, id').all();

/** Accounts a goal can follow: savings, checking and investments. */
const followable = (accounts) => accounts.filter((a) => a.kind === 'asset' && ['cash', 'investments'].includes(a.group));

/** What is saved toward a goal, or null when its account is gone or has no balance. */
function savedFor(goal, byId) {
  if (!goal.follows_account) return goal.saved_cents;
  const account = byId.get(goal.account_id);
  return account?.balance_cents == null ? null : Math.max(0, usable(account));
}

function goalStatus(g, saved, today) {
  if (saved == null) return 'no_balance';
  if (saved >= g.target_cents) return 'reached';
  if (!g.target_date) return 'no_date';
  if (g.target_date <= today) return 'late';
  const elapsed = daysBetween(g.started_on, today);
  const toSave = g.target_cents - g.start_cents;
  const expected = g.start_cents + toSave * (elapsed / daysBetween(g.started_on, g.target_date));
  const slack = Math.max(BEHIND_MIN_CENTS, toSave * BEHIND_SHARE);
  return elapsed >= BEHIND_AFTER_DAYS && saved < expected - slack ? 'behind' : 'on_track';
}

/** Whole dollars, rounded up, so the last week is never short. */
const weeklyFor = (remaining, days) => Math.ceil(remaining / Math.max(1, days / 7) / 100) * 100;

// ---------------------------------------------------------------------------

function readSettings(db) {
  const saved = getUiSetting(db, CUSHION_SETTINGS_KEY) ?? {};
  const months = Number(saved.target_months);
  return {
    target_months: Number.isInteger(months) && months >= 1 && months <= MAX_TARGET_MONTHS ? months : DEFAULT_TARGET_MONTHS,
    account_ids: Array.isArray(saved.account_ids) ? saved.account_ids.map(Number) : null,
  };
}

/** One decimal, rounded down. */
const monthsCovered = (cents, monthly) => (monthly > 0 ? Math.floor((cents / monthly) * 10 + 1e-9) / 10 : null);

/**
 * `cushion.state` is `ready`, `no_accounts`, `no_balance` or `no_history`;
 * only `ready` has `months`. A goal's `weekly_cents` is null when there is
 * nothing to base it on.
 */
export function goalsOverview(db, environment, { today = localDate() } = {}) {
  assertDate(today, 'today');
  const everyAccount = accountsDetailed(db, environment, { today });
  const currency = mainCurrency(everyAccount); // currencies are never added together
  const accounts = inCurrency(everyAccount, currency);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const settings = readSettings(db);
  const usual = usualMonth(db, environment, { accounts, currency, today });

  const saved = allGoals(db);
  const active = saved.filter((g) => !g.done_on).map((g) => {
    const cents = savedFor(g, byId);
    const status = goalStatus(g, cents, today);
    const remaining = cents == null ? null : Math.max(0, g.target_cents - cents);
    return {
      id: g.id,
      name: g.name,
      target_cents: g.target_cents,
      saved_cents: cents,
      remaining_cents: remaining,
      target_date: g.target_date,
      started_on: g.started_on,
      follows_account: Boolean(g.follows_account),
      account_id: g.account_id,
      account_name: byId.get(g.account_id)?.display_name ?? null,
      balance_date: g.follows_account ? byId.get(g.account_id)?.balance_date ?? null : null,
      status,
      weekly_cents: ['on_track', 'behind'].includes(status) ? weeklyFor(remaining, daysBetween(today, g.target_date)) : null,
      finish_date: null,
    };
  });

  // --- The cushion
  // Cash typed in by hand has no balance to go by, so it never counts.
  const bank = accounts.filter((a) => a.type === 'depository' && !(a.subtype === 'cash' && a.balance_cents == null));
  const chosen = bank.filter((a) => settings.account_ids?.includes(a.id));
  const used = chosen.length ? chosen : bank.filter((a) => !NOT_REACHABLE.test(`${a.subtype ?? ''} ${a.name}`));
  const counted = new Set(used.map((a) => a.id));
  const withBalance = used.filter((a) => a.balance_cents != null);
  const cash = withBalance.reduce((s, a) => s + usable(a), 0);
  const isInside = (g) => !g.follows_account || counted.has(g.account_id);
  const setAside = active.filter((g) => g.saved_cents > 0 && isInside(g))
    .map((g) => ({ name: g.name, cents: Math.min(g.saved_cents, g.follows_account ? g.target_cents : g.saved_cents) }));
  const aside = setAside.reduce((s, g) => s + g.cents, 0);
  const amount = Math.max(0, cash - aside);
  const monthly = usual?.spending_cents ?? 0;
  const state = !used.length ? 'no_accounts' : !withBalance.length ? 'no_balance' : monthly <= 0 ? 'no_history' : 'ready';
  const target = state === 'ready' ? monthly * settings.target_months : null;
  const cushion = {
    state,
    target_months: settings.target_months,
    accounts: bank.map((a) => ({
      id: a.id, name: a.display_name, balance_cents: a.balance_cents == null ? null : usable(a), balance_date: a.balance_date,
      balance_is_old: a.balance_is_old, counted: counted.has(a.id),
    })),
    cash_cents: cash,
    set_aside_cents: aside,
    set_aside: setAside,
    cushion_cents: amount,
    cards_owed_cents: accounts.filter((a) => a.is_card).reduce((s, a) => s + Math.max(0, a.balance_cents ?? 0), 0),
    ...(state === 'ready' ? {
      months: monthsCovered(amount, monthly),
      days: Math.floor((amount / monthly) * 30),
      basics_months: monthsCovered(amount, usual.basics_cents),
      target_cents: target,
      remaining_cents: Math.max(0, target - amount),
      weekly_cents: null,
      finish_date: null,
    } : {}),
  };

  // --- Weekly amounts where no date sets them
  const weeklyLeft = usual && usual.income_cents > 0 ? Math.round(((usual.income_cents - usual.spending_cents) * 12) / 52) : null;
  const dated = active.reduce((s, g) => s + (g.weekly_cents ?? 0), 0);
  const open = [...active.filter((g) => g.status === 'no_date'), ...(cushion.remaining_cents > 0 ? [cushion] : [])];
  const share = open.length && weeklyLeft != null
    ? Math.floor((Math.max(0, weeklyLeft - dated) * SPARE_SHARE) / open.length / WEEKLY_STEP_CENTS) * WEEKLY_STEP_CENTS : 0;
  for (const g of share > 0 ? open : []) {
    g.weekly_cents = Math.min(share, g.remaining_cents);
    g.finish_date = addDays(today, Math.ceil(g.remaining_cents / g.weekly_cents) * 7);
  }

  return {
    as_of: today,
    currency,
    left_out_accounts: leftOutAccounts(everyAccount.filter((a) => a.type === 'depository'), currency),
    usual_month: usual,
    left_over_weekly_cents: weeklyLeft,
    dated_weekly_cents: dated,
    dates_fit: weeklyLeft == null || !dated ? null : dated <= weeklyLeft,
    cushion,
    goals: active,
    done: saved.filter((g) => g.done_on).map((g) => ({ id: g.id, name: g.name, target_cents: g.target_cents, done_on: g.done_on })),
    can_follow: followable(accounts).map((a) => ({
      id: a.id, name: a.display_name, balance_cents: a.balance_cents, goal_id: active.find((g) => g.account_id === a.id)?.id ?? null,
    })),
  };
}

/** Whether any goal is being saved for. */
export const hasGoals = (db) => Boolean(db.prepare('SELECT 1 FROM goals WHERE done_on IS NULL LIMIT 1').get());

// ---------------------------------------------------------------------------
// Changes

/** Dollars as typed, to cents; null when nothing was typed. */
function typedCents(value, message) {
  const text = String(value ?? '').trim().replace(/^\$\s*/, '');
  if (!text) return null;
  const cents = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text) ? Math.round(Number(text.replace(/,/g, '')) * 100) : -1;
  if (cents < 0 || cents > MAX_CENTS) throw new GoalError(message);
  return cents;
}

function readName(value) {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > MAX_NAME) throw new GoalError(`Give the goal a name of up to ${MAX_NAME} letters.`);
  return name;
}

function readTarget(value) {
  const cents = typedCents(value, 'Enter the amount you need, like 3000.');
  if (!cents) throw new GoalError('Enter the amount you need, like 3000.');
  return cents;
}

function readDate(value, today) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const isReal = /^\d{4}-\d{2}-\d{2}$/.test(text) && new Date(`${text}T00:00:00Z`).getTime() > 0
    && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;
  if (!isReal) throw new GoalError('Choose a date, or leave it empty.');
  if (text <= today) throw new GoalError('Choose a date after today, or leave it empty.');
  if (daysBetween(today, text) > MAX_YEARS_AHEAD * 366) throw new GoalError('Choose an earlier date.');
  return text;
}

function visibleAccounts(db, environment) {
  const all = accountsDetailed(db, environment);
  return inCurrency(all, mainCurrency(all));
}

/** The account to follow. Two goals on one balance would count the same money twice. */
function readAccount(db, environment, value, goalId) {
  const account = followable(visibleAccounts(db, environment)).find((a) => a.id === Number(value));
  if (!account) throw new GoalError('Choose one of your accounts.');
  const other = db.prepare('SELECT name FROM goals WHERE account_id = ? AND done_on IS NULL AND id IS NOT ?').get(account.id, goalId);
  if (other) throw new GoalError(`${account.display_name} is already used for ${other.name}.`);
  return account;
}

/** `input`: { name, target, date, account_id or saved }, amounts in dollars as typed. */
export function addGoal(db, environment, input = {}, { today = localDate() } = {}) {
  const name = readName(input.name);
  const target = readTarget(input.target);
  const date = readDate(input.date, today);
  const account = input.account_id ? readAccount(db, environment, input.account_id, null) : null;
  const saved = account ? 0 : typedCents(input.saved, 'Enter what you have saved so far, like 500, or leave it empty.') ?? 0;
  if (db.prepare('SELECT COUNT(*) FROM goals WHERE done_on IS NULL').pluck().get() >= MAX_GOALS) {
    throw new GoalError(`You can have up to ${MAX_GOALS} goals at a time.`);
  }
  const start = account ? Math.max(0, account.balance_cents == null ? 0 : usable(account)) : saved;
  return Number(db.prepare(
    `INSERT INTO goals (name, target_cents, target_date, follows_account, account_id, saved_cents, start_cents, started_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(name, target, date, account ? 1 : 0, account?.id ?? null, saved, start, today).lastInsertRowid);
}

const findGoal = (db, id) => db.prepare('SELECT * FROM goals WHERE id = ?').get(Number(id));

/**
 * Changes only the fields given: name, target, date, account_id (empty = keep
 * track by hand), saved, `add` or `take` (money in or out), done.
 * Returns false if there is no such goal.
 */
export function updateGoal(db, environment, id, input = {}, { today = localDate() } = {}) {
  const old = findGoal(db, id);
  if (!old) return false;
  const given = (key) => Object.hasOwn(input, key);
  const next = { ...old };
  if (given('name')) next.name = readName(input.name);
  if (given('target')) next.target_cents = readTarget(input.target);
  // A date that has passed may stay; only a new one must lie ahead.
  if (given('date') && (input.date || null) !== old.target_date) next.target_date = readDate(input.date, today);
  if (given('done')) next.done_on = input.done === true ? old.done_on ?? today : null;
  if (given('account_id')) {
    const accountId = input.account_id ? Number(input.account_id) : null;
    next.follows_account = accountId ? 1 : 0;
    next.account_id = accountId;
  }
  const byId = new Map(visibleAccounts(db, environment).map((a) => [a.id, a]));
  const moved = next.account_id !== old.account_id || next.follows_account !== old.follows_account;
  if (next.account_id && !next.done_on && (moved || old.done_on)) readAccount(db, environment, next.account_id, old.id);
  // Back to keeping track by hand: carry on from what the account held.
  if (moved && !next.follows_account) next.saved_cents = savedFor(old, byId) ?? old.saved_cents;

  if (given('saved') && !next.follows_account) {
    next.saved_cents = typedCents(input.saved, 'Enter what you have saved so far, like 500.') ?? 0;
  }
  if (given('add') || given('take')) {
    if (next.follows_account) throw new GoalError('This goal follows an account, so it updates with the balance.');
    const cents = typedCents(given('add') ? input.add : input.take, 'Enter an amount like 50 or 62.50.');
    if (!cents) throw new GoalError('Enter an amount like 50 or 62.50.');
    next.saved_cents += given('add') ? cents : -cents;
    if (next.saved_cents < 0) throw new GoalError('That is more than you have saved for this.');
    if (next.saved_cents > MAX_CENTS) throw new GoalError('Enter a smaller amount.');
  }
  // A new amount, date or way of counting starts a new plan from here.
  if (next.target_cents !== old.target_cents || next.target_date !== old.target_date || moved
    || (given('saved') && next.saved_cents !== old.saved_cents) || (old.done_on && !next.done_on)) {
    next.start_cents = savedFor(next, byId) ?? 0;
    next.started_on = today;
  }
  db.prepare(
    `UPDATE goals SET name = @name, target_cents = @target_cents, target_date = @target_date, follows_account = @follows_account,
            account_id = @account_id, saved_cents = @saved_cents, start_cents = @start_cents, started_on = @started_on,
            done_on = @done_on, updated_at = datetime('now') WHERE id = @id`
  ).run({
    id: old.id, name: next.name, target_cents: next.target_cents, target_date: next.target_date, follows_account: next.follows_account,
    account_id: next.account_id, saved_cents: next.saved_cents, start_cents: next.start_cents, started_on: next.started_on, done_on: next.done_on,
  });
  return true;
}

export const deleteGoal = (db, id) => db.prepare('DELETE FROM goals WHERE id = ?').run(Number(id)).changes > 0;

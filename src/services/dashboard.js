/**
 * The "big picture" numbers: balance sheet, cash flow, spending by category,
 * balance history and data freshness. Used by the MCP server (src/mcp/) so
 * any AI agent can show the dashboard and answer questions about it, and
 * ready to be reused by a web dashboard later.
 *
 * All functions take the better-sqlite3 `db` and the Plaid environment
 * ('sandbox' | 'production') and return money in integer cents, like the
 * rest of the app. Nothing here ever returns access tokens.
 */
import { listAccounts } from './queries.js';
import { listConnections } from './connections.js';
import { explainPlaidError } from '../plaid/errors.js';
import { localDate } from './sync.js';
import { displayName } from './accountSettings.js';

// Moving money between your own accounts, and paying off a credit card, is
// not income or spending. (The card purchases themselves already count.)
// Bounced payments ("Returned Payment") are money moving back, not spending
// (same rule as services/reports.js).
const NOT_CASH_FLOW_SQL = `COALESCE(t.category_primary, '') NOT IN ('TRANSFER_IN', 'TRANSFER_OUT')
  AND COALESCE(t.category_detailed, '') <> 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'
  AND NOT (COALESCE(t.category_primary, '') = 'BANK_FEES' AND COALESCE(t.category_detailed, '') <> 'BANK_FEES_INTEREST_CHARGE'
           AND UPPER(COALESCE(t.description, '')) LIKE '%RETURN%' AND UPPER(COALESCE(t.description, '')) NOT LIKE '%FEE%')
  AND NOT (a.kind = 'liability' AND UPPER(COALESCE(t.description, '')) LIKE 'RETURNED PAYMENT%')`;
// Paychecks, interest, etc. Uncategorized money in also counts as income.
const IS_INCOME_SQL = `(COALESCE(t.category_primary, '') = 'INCOME' OR (t.category_primary IS NULL AND t.amount_cents > 0))`;
const VISIBLE_SQL = `a.is_hidden = 0 AND (a.connection_id IS NULL OR c.environment = @environment)`;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Dates

export const currentMonth = (today = localDate()) => today.slice(0, 7);

export function assertMonth(month) {
  if (!MONTH_RE.test(month)) throw new RangeError(`Month must look like 2026-11 (got "${month}").`);
  return month;
}

export function assertDate(date, name = 'date') {
  if (date != null && !DATE_RE.test(date)) throw new RangeError(`${name} must look like 2026-11-30 (got "${date}").`);
  return date;
}

/** First and last day of a YYYY-MM month. */
export function monthRange(month) {
  assertMonth(month);
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/** The month `delta` months away from `month` (negative = earlier). */
export function shiftMonth(month, delta) {
  const [y, m] = assertMonth(month).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function addDays(date, delta) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Balance sheet

/** Which bucket of the balance sheet an account belongs to. */
export function accountGroup(a) {
  if (a.kind === 'liability') return a.type === 'credit' ? 'credit_cards' : 'loans';
  if (a.type === 'depository') return 'cash';
  if (a.type === 'investment') return 'investments';
  return 'other_assets';
}

/**
 * Net worth and its parts, from the latest balance of each account plus
 * `owedToPeopleCents`, the money still owed on manual loans (money
 * someone paid for you that you'll repay). Gifts are not owed, so they don't change net worth.
 */
export function balanceSheet(accounts, owedToPeopleCents = 0) {
  const t = {
    cash_cents: 0,
    investments_cents: 0,
    other_assets_cents: 0,
    credit_cards_cents: 0,
    loans_cents: 0,
    owed_to_people_cents: 0,
  };
  for (const a of accounts) {
    if (a.current_cents == null) continue;
    t[`${accountGroup(a)}_cents`] += a.current_cents;
  }
  t.owed_to_people_cents = Math.max(0, owedToPeopleCents || 0);
  const assets = t.cash_cents + t.investments_cents + t.other_assets_cents;
  const debt = t.credit_cards_cents + t.loans_cents + t.owed_to_people_cents;
  return { ...t, total_assets_cents: assets, total_debt_cents: debt, net_worth_cents: assets - debt };
}

/** Accounts with their latest balance and the balance-sheet group they count toward. */
export function accountsWithGroups(db, environment) {
  return listAccounts(db, environment).map((a) => ({ ...a, group: accountGroup(a) }));
}

// ---------------------------------------------------------------------------
// Cash flow and spending

/** Income, spending and net for each of the last `months` months (oldest first). */
export function cashFlowByMonth(db, environment, { months = 6, endMonth = currentMonth() } = {}) {
  const n = Math.min(Math.max(Number(months) || 6, 1), 36);
  const firstMonth = shiftMonth(endMonth, -(n - 1));
  const rows = db
    .prepare(
      `SELECT substr(t.date, 1, 7) AS month,
              SUM(CASE WHEN ${IS_INCOME_SQL} THEN t.amount_cents ELSE 0 END) AS income_cents,
              SUM(CASE WHEN ${IS_INCOME_SQL} THEN 0 ELSE -t.amount_cents END) AS spending_cents,
              COUNT(*) AS transaction_count
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND ${NOT_CASH_FLOW_SQL}
          AND t.date >= @from AND t.date <= @to
        GROUP BY month`
    )
    .all({ environment, from: monthRange(firstMonth).from, to: monthRange(endMonth).to });
  const byMonth = new Map(rows.map((r) => [r.month, r]));

  const result = [];
  for (let i = 0; i < n; i++) {
    const month = shiftMonth(firstMonth, i);
    const r = byMonth.get(month) ?? { income_cents: 0, spending_cents: 0, transaction_count: 0 };
    result.push({
      month,
      income_cents: r.income_cents,
      spending_cents: r.spending_cents,
      net_cents: r.income_cents - r.spending_cents,
      transaction_count: r.transaction_count,
    });
  }
  return result;
}

/**
 * Spending per category between two dates, biggest first. Refunds reduce
 * their category's total. Transfers, card payments and income are left out.
 */
export function spendingByCategory(db, environment, { from, to, detailed = false } = {}) {
  assertDate(from, 'from');
  assertDate(to, 'to');
  const column = detailed ? 't.category_detailed' : 't.category_primary';
  const rows = db
    .prepare(
      `SELECT COALESCE(${column}, 'UNCATEGORIZED') AS category,
              -SUM(t.amount_cents) AS spending_cents,
              COUNT(*) AS transaction_count
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND ${NOT_CASH_FLOW_SQL} AND NOT ${IS_INCOME_SQL}
          AND (@from IS NULL OR t.date >= @from) AND (@to IS NULL OR t.date <= @to)
        GROUP BY category
        ORDER BY spending_cents DESC`
    )
    .all({ environment, from: from ?? null, to: to ?? null });
  const total = rows.reduce((s, r) => s + Math.max(0, r.spending_cents), 0);
  return rows.map((r) => ({
    ...r,
    label: categoryLabel(r.category),
    share: total > 0 ? Math.round((Math.max(0, r.spending_cents) / total) * 1000) / 1000 : 0,
  }));
}

/** "FOOD_AND_DRINK_RESTAURANT" -> "Food and drink restaurant". */
export function categoryLabel(category) {
  if (!category) return 'Uncategorized';
  const words = category.toLowerCase().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Flexible transaction search for answering questions. Newest first. */
export function searchTransactions(
  db,
  environment,
  { from, to, accountId, category, text, minAmountCents, maxAmountCents, direction, includePending = true, limit = 50 } = {}
) {
  assertDate(from, 'from');
  assertDate(to, 'to');
  const where = [VISIBLE_SQL];
  if (from) where.push('t.date >= @from');
  if (to) where.push('t.date <= @to');
  if (accountId != null) where.push('t.account_id = @accountId');
  if (category) {
    if (String(category).toUpperCase() === 'UNCATEGORIZED') {
      where.push(`(t.category_primary IS NULL OR t.category_primary = 'UNCATEGORIZED')`);
    } else {
      where.push('(t.category_primary = @category OR t.category_detailed = @category)');
    }
  }
  if (text) where.push(`(t.description LIKE @text ESCAPE '\\' OR t.merchant_name LIKE @text ESCAPE '\\')`);
  // Amount filters apply to the size of the transaction, in or out.
  if (minAmountCents != null) where.push('ABS(t.amount_cents) >= @minAmountCents');
  if (maxAmountCents != null) where.push('ABS(t.amount_cents) <= @maxAmountCents');
  if (direction === 'in') where.push('t.amount_cents > 0');
  if (direction === 'out') where.push('t.amount_cents < 0');
  if (!includePending) where.push('t.pending = 0');

  const params = {
    environment,
    from: from ?? null,
    to: to ?? null,
    accountId: accountId ?? null,
    category: category ? String(category).toUpperCase() : null,
    text: text ? `%${String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null,
    minAmountCents: minAmountCents ?? null,
    maxAmountCents: maxAmountCents ?? null,
  };
  const sql = `FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${where.join(' AND ')}`;

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS match_count,
              COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents END), 0) AS money_in_cents,
              COALESCE(-SUM(CASE WHEN t.amount_cents < 0 THEN t.amount_cents END), 0) AS money_out_cents ${sql}`
    )
    .get(params);
  const transactions = db
    .prepare(
      `SELECT t.id, t.date, t.amount_cents, t.currency, t.description, t.merchant_name,
              t.category_primary, t.category_detailed, t.pending, t.source,
              t.account_id, a.name AS account_name, a.mask AS account_mask, COALESCE(c.institution_name, a.manual_institution) AS institution_name
         ${sql}
        ORDER BY t.date DESC, t.id DESC
        LIMIT @limit`
    )
    .all({ ...params, limit: Math.min(Math.max(Number(limit) || 50, 1), 500) });
  return { ...totals, returned: transactions.length, transactions };
}

// ---------------------------------------------------------------------------
// History and data status

/**
 * Daily totals over time from saved balance snapshots. A day with no
 * snapshot for an account reuses that account's previous balance.
 * (History starts the first day the app synced each account.)
 */
export function balanceHistory(db, environment, { days = 90, accountId, today = localDate() } = {}) {
  const n = Math.min(Math.max(Number(days) || 90, 2), 730);
  const start = addDays(today, -(n - 1));
  const accounts = listAccounts(db, environment).filter((a) => accountId == null || a.id === accountId);
  const ids = accounts.map((a) => a.id);
  if (!ids.length) return [];
  const byId = new Map(accounts.map((a) => [a.id, a]));

  const snaps = db
    .prepare(
      `SELECT account_id, as_of_date, current_cents FROM balance_snapshots
        WHERE account_id IN (${ids.map(() => '?').join(',')}) AND as_of_date <= ?
        ORDER BY as_of_date`
    )
    .all(...ids, today);

  const latest = new Map();
  let i = 0;
  const points = [];
  for (let d = 0; d < n; d++) {
    const date = addDays(start, d);
    while (i < snaps.length && snaps[i].as_of_date <= date) {
      latest.set(snaps[i].account_id, snaps[i].current_cents);
      i++;
    }
    if (!latest.size) continue;
    const rows = [...latest].map(([id, current_cents]) => ({ ...byId.get(id), current_cents }));
    const s = balanceSheet(rows);
    points.push({
      date,
      cash_cents: s.cash_cents,
      total_assets_cents: s.total_assets_cents,
      total_debt_cents: s.total_debt_cents,
      // Manual loans aren't in snapshots, so this is net worth of linked accounts.
      net_worth_cents: s.net_worth_cents,
    });
  }
  return points;
}

/** How fresh the data is and whether any bank connection needs attention. */
export function dataStatus(db, environment) {
  const connections = listConnections(db, environment).map((c) => {
    const errorHelp = c.status !== 'active' && c.last_error_code
      ? explainPlaidError(c.last_error_code, { message: c.last_error_message })
      : null;
    return {
      id: c.id,
      institution: c.institution_name,
      status: c.status,
      status_text: c.status === 'active' ? 'Working' : errorHelp?.title ?? 'Connection error',
      needs_attention: c.status !== 'active',
      last_error: c.last_error_code ? `${c.last_error_code}: ${c.last_error_message ?? ''}`.trim() : null,
      error_help: errorHelp,
      last_synced_at: c.last_synced_at,
      account_count: c.account_count,
    };
  });
  const range = db
    .prepare(
      `SELECT MIN(t.date) AS first_date, MAX(t.date) AS last_date, COUNT(*) AS transaction_count
         FROM transactions t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL}`
    )
    .get({ environment });
  const lastSync = connections.map((c) => c.last_synced_at).filter(Boolean).sort().pop() ?? null;
  return {
    environment,
    last_synced_at: lastSync,
    connections,
    transactions: range,
  };
}

// ---------------------------------------------------------------------------
// The whole dashboard

/**
 * Everything the dashboard shows, in one object. `manual` is the manual
 * entries module (or null when not installed).
 */
export function buildDashboard(db, environment, { manual = null, month, today = localDate() } = {}) {
  const thisMonth = month ? assertMonth(month) : currentMonth(today);
  const accounts = accountsWithGroups(db, environment);
  const manualSummary = manual ? manual.manualEntriesSummary(db) : null;
  const sheet = balanceSheet(accounts, manualSummary?.loansOutstandingCents ?? 0);

  const flow = cashFlowByMonth(db, environment, { months: 6, endMonth: thisMonth });
  const current = flow[flow.length - 1];
  const previous = flow[flow.length - 2];
  const { from, to } = monthRange(thisMonth);
  const categories = spendingByCategory(db, environment, { from, to });
  const prevRange = monthRange(shiftMonth(thisMonth, -1));
  const prevCategories = new Map(
    spendingByCategory(db, environment, prevRange).map((c) => [c.category, c.spending_cents])
  );

  const status = dataStatus(db, environment);
  const notices = [];
  for (const c of status.connections) {
    if (c.needs_attention) {
      notices.push({
        level: 'warning',
        message: `${c.institution ?? 'A bank'} needs attention (${c.status}). Open the app, go to Settings and click Reconnect.`,
      });
    }
  }
  if (!accounts.length) notices.push({ level: 'info', message: 'No accounts linked yet.' });
  if (environment === 'sandbox') notices.push({ level: 'info', message: 'Sandbox mode: this is Plaid test data, not real accounts.' });
  if (!manual) notices.push({ level: 'info', message: 'Manual entries (loans and gifts) are not installed yet.' });

  return {
    as_of: today,
    month: thisMonth,
    environment,
    balance_sheet: sheet,
    this_month: {
      income_cents: current.income_cents,
      spending_cents: current.spending_cents,
      net_cents: current.net_cents,
      last_month_spending_cents: previous.spending_cents,
      spending_change_cents: current.spending_cents - previous.spending_cents,
    },
    top_categories: categories.slice(0, 8).map((c) => ({
      category: c.category,
      label: c.label,
      spending_cents: c.spending_cents,
      share: c.share,
      last_month_cents: prevCategories.get(c.category) ?? 0,
    })),
    cash_flow: flow,
    accounts: accounts.map((a) => ({
      id: a.id,
      name: displayName(a),
      institution: a.institution_name ?? 'Your own account',
      mask: a.mask,
      group: a.group,
      balance_cents: a.current_cents,
      available_cents: a.available_cents,
      credit_limit_cents: a.credit_limit_cents,
      balance_date: a.balance_date,
    })),
    manual_entries: manualSummary
      ? {
          installed: true,
          loans_outstanding_cents: manualSummary.loansOutstandingCents,
          loans_total_cents: manualSummary.loansTotalCents,
          loans_repaid_cents: manualSummary.loansRepaidCents,
          gifts_total_cents: manualSummary.giftsTotalCents,
          by_person: manualSummary.byCounterparty
            .filter((p) => p.outstandingCents > 0 || p.giftsCents > 0)
            .map((p) => ({
              counterparty: p.counterparty,
              outstanding_cents: p.outstandingCents,
              gifts_cents: p.giftsCents,
            })),
        }
      : { installed: false },
    // Placeholders for features on the roadmap, so agents can say so plainly.
    budgets: { installed: false },
    alerts: { installed: false },
    recent_transactions: searchTransactions(db, environment, { limit: 8 }).transactions,
    data_status: { last_synced_at: status.last_synced_at, connections: status.connections },
    notices,
  };
}

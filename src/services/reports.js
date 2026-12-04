/**
 * The numbers behind the web dashboard and reports: overview for any
 * selection of accounts (all, a group, one card), a filterable report over
 * any date range, interest and fees per card, and card details.
 *
 * Money is integer cents. "Spending" leaves out transfers between your own
 * accounts and credit card payments (so nothing is counted twice) and
 * includes interest and fees, because those are real costs.
 */
import { listAccounts } from './queries.js';
import { listConnections } from './connections.js';
import { localDate } from './sync.js';
import { LIABILITIES_STATUS_TEXT } from './liabilities.js';
import { explainPlaidError } from '../plaid/errors.js';
import { displayName, listGroups } from './accountSettings.js';
import {
  assertDate,
  assertMonth,
  balanceSheet,
  accountGroup,
  categoryLabel,
  currentMonth,
  monthRange,
  shiftMonth,
} from './dashboard.js';

// --- How transactions are classified (all SQL on aliases t, a, c) ----------
const VISIBLE = `a.is_hidden = 0 AND (a.connection_id IS NULL OR c.environment = @environment)`;
const IN_SELECTION = `(@accountIds IS NULL OR t.account_id IN (SELECT value FROM json_each(@accountIds)))`;
export const IS_INTEREST = `(COALESCE(t.category_detailed, '') = 'BANK_FEES_INTEREST_CHARGE'
  OR (a.kind = 'liability' AND COALESCE(t.category_primary, '') <> 'INCOME'
      AND (UPPER(COALESCE(t.description, '')) LIKE '%INTEREST CHARGE%' OR UPPER(COALESCE(t.description, '')) LIKE '%PURCHASE INTEREST%'
           OR UPPER(COALESCE(t.description, '')) LIKE '%INTEREST CHARGED%')))`;
// Plaid files bounced payments ("Returned Payment", "Returned Insufficient
// Funds - ACH Txn") under bank fees, but they are money moving back, not a fee.
// A "Returned Payment" on a card is a card payment that bounced, so it is a
// transfer too.
const IS_RETURNED_PAYMENT = `((COALESCE(t.category_primary, '') = 'BANK_FEES' AND NOT ${IS_INTEREST}
    AND UPPER(COALESCE(t.description, '')) LIKE '%RETURN%' AND UPPER(COALESCE(t.description, '')) NOT LIKE '%FEE%')
  OR (a.kind = 'liability' AND UPPER(COALESCE(t.description, '')) LIKE 'RETURNED PAYMENT%'))`;
export const IS_TRANSFER = `(COALESCE(t.category_primary, '') IN ('TRANSFER_IN', 'TRANSFER_OUT')
  OR COALESCE(t.category_detailed, '') = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' OR ${IS_RETURNED_PAYMENT})`;
export const IS_INCOME = `(COALESCE(t.category_primary, '') = 'INCOME' OR (t.category_primary IS NULL AND t.amount_cents > 0))`;
export const IS_FEE = `(COALESCE(t.category_primary, '') = 'BANK_FEES' AND NOT ${IS_INTEREST} AND NOT ${IS_RETURNED_PAYMENT})`;
/** The category name used for card interest in breakdowns and filters. */
export const INTEREST_CATEGORY = 'CARD_INTEREST';
const IS_SPENDING = `(NOT ${IS_TRANSFER} AND NOT ${IS_INCOME})`;
const FROM = `FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN connections c ON c.id = a.connection_id`;

// Sums used by every breakdown.
const SUMS = `
  COUNT(*) AS transaction_count,
  COALESCE(SUM(CASE WHEN ${IS_SPENDING} THEN -t.amount_cents END), 0) AS spending_cents,
  COALESCE(SUM(CASE WHEN ${IS_INCOME} AND NOT ${IS_TRANSFER} THEN t.amount_cents END), 0) AS income_cents,
  COALESCE(SUM(CASE WHEN ${IS_INTEREST} THEN -t.amount_cents END), 0) AS interest_cents,
  COALESCE(SUM(CASE WHEN ${IS_FEE} THEN -t.amount_cents END), 0) AS fees_cents,
  COALESCE(SUM(CASE WHEN t.category_detailed = 'INCOME_INTEREST_EARNED' THEN t.amount_cents END), 0) AS interest_earned_cents,
  COALESCE(SUM(CASE WHEN ${IS_TRANSFER} THEN ABS(t.amount_cents) END), 0) AS transfers_cents,
  COALESCE(SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents END), 0) AS money_in_cents,
  COALESCE(-SUM(CASE WHEN t.amount_cents < 0 THEN t.amount_cents END), 0) AS money_out_cents`;

export const REPORT_TYPES = {
  all: 'All transactions',
  spending: 'Spending',
  income: 'Income',
  interest: 'Interest charges',
  fees: 'Fees',
  interest_fees: 'Interest and fees',
  transfers: 'Transfers and card payments',
};
const TYPE_SQL = {
  all: '1 = 1',
  spending: IS_SPENDING,
  income: `(${IS_INCOME} AND NOT ${IS_TRANSFER})`,
  interest: IS_INTEREST,
  fees: IS_FEE,
  interest_fees: `(${IS_INTEREST} OR ${IS_FEE})`,
  transfers: IS_TRANSFER,
};
const SORTS = {
  date_desc: 't.date DESC, t.id DESC',
  date_asc: 't.date ASC, t.id ASC',
  amount_desc: 'ABS(t.amount_cents) DESC, t.date DESC',
  amount_asc: 'ABS(t.amount_cents) ASC, t.date DESC',
};

const withSums = (r) => ({
  ...r,
  net_cents: (r.income_cents ?? 0) - (r.spending_cents ?? 0),
  interest_and_fees_cents: (r.interest_cents ?? 0) + (r.fees_cents ?? 0),
});

// --- Accounts ---------------------------------------------------------------

/** Accounts with balance, nickname, display name, groups and card details. */
export function accountsDetailed(db, environment) {
  const groups = listGroups(db);
  const details = new Map(db.prepare('SELECT * FROM credit_card_details').all().map((d) => [d.account_id, d]));
  const conns = new Map(listConnectionsWithLiabilities(db, environment).map((c) => [c.id, c]));
  return listAccounts(db, environment).map((a) => {
    const d = details.get(a.id);
    const conn = conns.get(a.connection_id);
    const isCard = a.type === 'credit';
    const limit = a.credit_limit_cents;
    return {
      id: a.id,
      name: a.name,
      nickname: a.nickname ?? null,
      display_name: displayName(a),
      institution: a.institution_name ?? 'Your own account',
      connection_id: a.connection_id,
      mask: a.mask,
      type: a.type,
      subtype: a.subtype,
      kind: a.kind,
      group: accountGroup(a),
      is_card: isCard,
      groups: groups.filter((g) => g.account_ids.includes(a.id)).map((g) => ({ id: g.id, name: g.name })),
      balance_cents: a.current_cents,
      available_cents: a.available_cents,
      credit_limit_cents: limit,
      utilization: isCard && limit > 0 && a.current_cents != null ? Math.round((a.current_cents / limit) * 1000) / 1000 : null,
      balance_date: a.balance_date,
      card_details: isCard
        ? {
            status: conn?.liabilities_status ?? null,
            status_text: LIABILITIES_STATUS_TEXT[conn?.liabilities_status] ?? 'Not checked yet; it is checked on the next sync.',
            purchase_apr: d?.purchase_apr ?? null,
            aprs: d?.aprs_json ? JSON.parse(d.aprs_json) : [],
            last_statement_balance_cents: d?.last_statement_balance_cents ?? null,
            last_statement_issue_date: d?.last_statement_issue_date ?? null,
            minimum_payment_cents: d?.minimum_payment_cents ?? null,
            next_payment_due_date: d?.next_payment_due_date ?? null,
            last_payment_amount_cents: d?.last_payment_amount_cents ?? null,
            last_payment_date: d?.last_payment_date ?? null,
            is_overdue: d?.is_overdue == null ? null : Boolean(d.is_overdue),
            statement_interest_cents: d?.statement_interest_cents ?? null,
            updated_at: d?.updated_at ?? null,
          }
        : null,
    };
  });
}

export function listConnectionsWithLiabilities(db, environment) {
  const extra = new Map(
    db.prepare('SELECT id, liabilities_status, liabilities_error, liabilities_updated_at FROM connections').all().map((r) => [r.id, r])
  );
  return listConnections(db, environment).map((c) => {
    const errorHelp = c.status !== 'active' && c.last_error_code
      ? explainPlaidError(c.last_error_code, { message: c.last_error_message })
      : null;
    const statusText = c.status === 'active'
      ? 'Working'
      : errorHelp?.title || (c.status === 'needs_reauth' ? 'The bank needs you to sign in again' : 'Connection error');
    return {
      ...c,
      status_text: statusText,
      error_help: errorHelp,
      liabilities_status: extra.get(c.id)?.liabilities_status ?? null,
      liabilities_status_text: LIABILITIES_STATUS_TEXT[extra.get(c.id)?.liabilities_status] ?? null,
      liabilities_updated_at: extra.get(c.id)?.liabilities_updated_at ?? null,
    };
  });
}

// --- Filters ----------------------------------------------------------------

function buildFilter(environment, f = {}) {
  assertDate(f.from, 'from');
  assertDate(f.to, 'to');
  const type = f.type || 'all';
  if (!TYPE_SQL[type]) throw new RangeError(`type must be one of: ${Object.keys(TYPE_SQL).join(', ')}.`);
  const where = [VISIBLE, IN_SELECTION, TYPE_SQL[type]];
  if (f.from) where.push('t.date >= @from');
  if (f.to) where.push('t.date <= @to');
  const categoryFilter = f.category ? String(f.category).toUpperCase() : null;
  if (categoryFilter === INTEREST_CATEGORY) where.push(IS_INTEREST);
  else if (categoryFilter === 'UNCATEGORIZED') where.push(`(t.category_primary IS NULL OR t.category_primary = 'UNCATEGORIZED') AND NOT ${IS_INTEREST}`);
  else if (categoryFilter) where.push(`(t.category_primary = @category OR t.category_detailed = @category) AND NOT ${IS_INTEREST}`);
  if (f.text) where.push(`(t.description LIKE @text ESCAPE '\\' OR t.merchant_name LIKE @text ESCAPE '\\')`);
  if (f.minAmountCents != null) where.push('ABS(t.amount_cents) >= @minAmountCents');
  if (f.maxAmountCents != null) where.push('ABS(t.amount_cents) <= @maxAmountCents');
  if (f.direction === 'in') where.push('t.amount_cents > 0');
  if (f.direction === 'out') where.push('t.amount_cents < 0');
  if (f.pending === false) where.push('t.pending = 0');
  return {
    where: where.join(' AND '),
    params: {
      environment,
      accountIds: f.accountIds ? JSON.stringify(f.accountIds) : null,
      from: f.from ?? null,
      to: f.to ?? null,
      category: f.category ? String(f.category).toUpperCase() : null,
      text: f.text ? `%${String(f.text).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null,
      minAmountCents: f.minAmountCents ?? null,
      maxAmountCents: f.maxAmountCents ?? null,
    },
  };
}

// --- The report ----------------------------------------------------------------

/**
 * Everything for the reports page, for any date range and filter:
 * totals, breakdowns by category, account, month and merchant, and a page of
 * matching transactions.
 */
export function report(db, environment, f = {}) {
  const { where, params } = buildFilter(environment, f);
  const accounts = new Map(accountsDetailed(db, environment).map((a) => [a.id, a]));
  // Card interest gets its own category instead of hiding inside "Bank fees".
  const column = `CASE WHEN ${IS_INTEREST} THEN '${INTEREST_CATEGORY}' ELSE ${f.detailed ? 't.category_detailed' : 't.category_primary'} END`;

  const summary = withSums(db.prepare(`SELECT ${SUMS} ${FROM} WHERE ${where}`).get(params));
  const span = db.prepare(`SELECT MIN(t.date) AS first_date, MAX(t.date) AS last_date ${FROM} WHERE ${where}`).get(params);
  const months = monthsBetween(f.from ?? span.first_date, f.to ?? span.last_date);
  summary.months = months;
  summary.avg_monthly_spending_cents = months ? Math.round(summary.spending_cents / months) : 0;

  const byCategory = db
    .prepare(
      `SELECT COALESCE(${column}, 'UNCATEGORIZED') AS category, ${SUMS} ${FROM}
        WHERE ${where} AND ${IS_SPENDING} GROUP BY category ORDER BY spending_cents DESC`
    )
    .all(params)
    .map((r) => ({
      category: r.category,
      label: r.category === INTEREST_CATEGORY ? 'Card interest' : categoryLabel(r.category),
      spending_cents: r.spending_cents,
      transaction_count: r.transaction_count,
      share: summary.spending_cents > 0 ? Math.round((Math.max(0, r.spending_cents) / summary.spending_cents) * 1000) / 1000 : 0,
    }));

  const byAccount = db
    .prepare(`SELECT t.account_id, ${SUMS} ${FROM} WHERE ${where} GROUP BY t.account_id ORDER BY spending_cents DESC`)
    .all(params)
    .map((r) => {
      const a = accounts.get(r.account_id);
      return withSums({ ...r, display_name: a?.display_name ?? `Account ${r.account_id}`, is_card: a?.is_card ?? false });
    });

  const byMonth = db
    .prepare(`SELECT substr(t.date, 1, 7) AS month, ${SUMS} ${FROM} WHERE ${where} GROUP BY month ORDER BY month`)
    .all(params)
    .map(withSums);

  const topMerchants = db
    .prepare(
      `SELECT COALESCE(t.merchant_name, t.description) AS merchant,
              -SUM(t.amount_cents) AS spending_cents, COUNT(*) AS transaction_count
         ${FROM} WHERE ${where} AND ${IS_SPENDING} AND NOT ${IS_INTEREST} AND NOT ${IS_FEE}
        GROUP BY merchant ORDER BY spending_cents DESC LIMIT 15`
    )
    .all(params);

  const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 5000);
  const offset = Math.max(Number(f.offset) || 0, 0);
  const transactions = listReportTransactions(db, params, where, { sort: f.sort, limit, offset }).map((t) => ({
    ...t,
    account_name: accounts.get(t.account_id)?.display_name ?? t.account_name,
  }));

  return {
    filter: { ...f, accountIds: f.accountIds ?? null, type: f.type || 'all' },
    summary: { ...summary, ...span },
    by_category: byCategory,
    by_account: byAccount,
    by_month: byMonth,
    top_merchants: topMerchants,
    transactions,
    page: { limit, offset, returned: transactions.length, total: summary.transaction_count },
  };
}

function listReportTransactions(db, params, where, { sort, limit, offset }) {
  return db
    .prepare(
      `SELECT t.id, t.date, t.amount_cents, t.currency, t.description, t.merchant_name,
              t.category_primary, t.category_detailed, t.pending, t.source, t.account_id,
              a.name AS account_name, a.mask AS account_mask, COALESCE(c.institution_name, a.manual_institution) AS institution_name,
              CASE WHEN ${IS_INTEREST} THEN 'interest' WHEN ${IS_FEE} THEN 'fee'
                   WHEN ${IS_TRANSFER} THEN 'transfer' WHEN ${IS_INCOME} THEN 'income' ELSE 'spending' END AS kind
         ${FROM} WHERE ${where}
        ORDER BY ${SORTS[sort] ?? SORTS.date_desc}
        LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit, offset });
}

/** Rows for a CSV download of a report (every matching transaction). */
export function reportCsv(db, environment, f = {}) {
  const { transactions } = report(db, environment, { ...f, limit: 5000, offset: 0 });
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    // Leading = + - @ would run as a formula in Excel; prefix them.
    const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [['Date', 'Account', 'Description', 'Merchant', 'Category', 'Detailed category', 'Kind', 'Amount', 'Pending']];
  for (const t of transactions) {
    lines.push([
      t.date, t.account_name, t.description, t.merchant_name, categoryLabel(t.category_primary),
      t.category_detailed, t.kind, (t.amount_cents / 100).toFixed(2), t.pending ? 'yes' : '',
    ]);
  }
  return lines.map((l) => l.map(esc).join(',')).join('\n') + '\n';
}

function monthsBetween(from, to) {
  if (!from || !to) return 0;
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const days = (Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000 + 1;
  return Math.max(1, Math.round((days / 30.44) * 10) / 10);
}

// --- Interest and fees ------------------------------------------------------------

/**
 * Interest and fees per card and per month, the charges themselves, and the
 * card's APR when Plaid shares it.
 */
export function interestReport(db, environment, { from, to, accountIds = null, today = localDate() } = {}) {
  const end = to ?? today;
  const start = from ?? `${shiftMonth(end.slice(0, 7), -11)}-01`;
  const base = { from: start, to: end, accountIds };
  const r = report(db, environment, { ...base, type: 'interest_fees', limit: 1000, sort: 'date_desc' });
  const accounts = new Map(accountsDetailed(db, environment).map((a) => [a.id, a]));

  const months = [];
  for (let m = start.slice(0, 7); m <= end.slice(0, 7); m = shiftMonth(m, 1)) months.push(m);
  const perCardMonth = db
    .prepare(
      `SELECT t.account_id, substr(t.date, 1, 7) AS month,
              COALESCE(SUM(CASE WHEN ${IS_INTEREST} THEN -t.amount_cents END), 0) AS interest_cents,
              COALESCE(SUM(CASE WHEN ${IS_FEE} THEN -t.amount_cents END), 0) AS fees_cents
         ${FROM} WHERE ${buildFilter(environment, { ...base, type: 'interest_fees' }).where}
        GROUP BY t.account_id, month`
    )
    .all(buildFilter(environment, base).params);

  const cards = r.by_account.map((row) => {
    const a = accounts.get(row.account_id);
    const series = months.map((m) => {
      const x = perCardMonth.find((p) => p.account_id === row.account_id && p.month === m);
      return { month: m, interest_cents: x?.interest_cents ?? 0, fees_cents: x?.fees_cents ?? 0 };
    });
    const last3 = paceWindow(series, today).reduce((s, x) => s + x.interest_cents, 0);
    return {
      account_id: row.account_id,
      display_name: row.display_name,
      interest_cents: row.interest_cents,
      fees_cents: row.fees_cents,
      total_cents: row.interest_cents + row.fees_cents,
      months_with_interest: series.filter((x) => x.interest_cents > 0).length,
      pace_per_year_cents: Math.round((last3 / Math.max(1, paceWindow(series, today).length)) * 12),
      balance_cents: a?.balance_cents ?? null,
      purchase_apr: a?.card_details?.purchase_apr ?? null,
      aprs: a?.card_details?.aprs ?? [],
      apr_status_text: a?.card_details?.status_text ?? null,
      series,
    };
  }).sort((x, y) => y.total_cents - x.total_cents);

  const totalByMonth = months.map((m) => ({
    month: m,
    interest_cents: cards.reduce((s, c) => s + (c.series.find((x) => x.month === m)?.interest_cents ?? 0), 0),
    fees_cents: cards.reduce((s, c) => s + (c.series.find((x) => x.month === m)?.fees_cents ?? 0), 0),
  }));
  const paceMonths = paceWindow(totalByMonth, today);
  const last3 = paceMonths.reduce((s, x) => s + x.interest_cents, 0);

  return {
    from: start,
    to: end,
    totals: {
      interest_cents: r.summary.interest_cents,
      fees_cents: r.summary.fees_cents,
      total_cents: r.summary.interest_cents + r.summary.fees_cents,
      avg_monthly_interest_cents: months.length ? Math.round(r.summary.interest_cents / months.length) : 0,
      // A year at the pace of the last 3 complete months.
      pace_per_year_cents: Math.round((last3 / Math.max(1, paceMonths.length)) * 12),
    },
    by_card: cards,
    by_month: totalByMonth,
    charges: r.transactions,
  };
}

/** The last 3 complete months in a series (the current month is still running). */
function paceWindow(series, today) {
  const complete = series.filter((x) => x.month < today.slice(0, 7));
  return (complete.length ? complete : series).slice(-3);
}

// --- Overview -------------------------------------------------------------------

/**
 * The top-level dashboard for a selection of accounts (null = all): balances,
 * this month vs last, categories, 12-month trend, interest, cards, upcoming
 * payments, recent transactions and plain-English insights.
 */
export function overview(db, environment, { month, accountIds = null, manual = null, today = localDate() } = {}) {
  const thisMonth = month ? assertMonth(month) : currentMonth(today);
  const lastMonth = shiftMonth(thisMonth, -1);
  const all = accountsDetailed(db, environment);
  const selected = accountIds ? all.filter((a) => accountIds.includes(a.id)) : all;
  const manualSummary = manual ? manual.manualEntriesSummary(db) : null;
  const sheet = balanceSheet(
    all.map((a) => ({ ...a, current_cents: a.balance_cents, institution_name: a.institution })),
    manualSummary?.loansOutstandingCents ?? 0
  );

  const sel = { accountIds };
  const cur = report(db, environment, { ...sel, ...monthRange(thisMonth), limit: 10 });
  const prev = report(db, environment, { ...sel, ...monthRange(lastMonth), limit: 1 });
  // Same point in last month, for a fair "so far" comparison.
  const dayOfMonth = thisMonth === currentMonth(today) ? Number(today.slice(8, 10)) : 31;
  const prevSoFarTo = `${lastMonth}-${String(Math.min(dayOfMonth, Number(monthRange(lastMonth).to.slice(8)))).padStart(2, '0')}`;
  const prevSoFar = report(db, environment, { ...sel, from: monthRange(lastMonth).from, to: prevSoFarTo, limit: 1 });

  const trendFrom = monthRange(shiftMonth(thisMonth, -11)).from;
  const trend = report(db, environment, { ...sel, from: trendFrom, to: monthRange(thisMonth).to, limit: 1 });
  const byMonth = new Map(trend.by_month.map((m) => [m.month, m]));
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const m = shiftMonth(thisMonth, -i);
    const x = byMonth.get(m);
    months.push({
      month: m,
      spending_cents: x?.spending_cents ?? 0,
      income_cents: x?.income_cents ?? 0,
      interest_cents: x?.interest_cents ?? 0,
      fees_cents: x?.fees_cents ?? 0,
      net_cents: x?.net_cents ?? 0,
    });
  }
  const ytd = report(db, environment, { ...sel, from: `${thisMonth.slice(0, 4)}-01-01`, to: monthRange(thisMonth).to, limit: 1 });
  const prevCats = new Map(prev.by_category.map((c) => [c.category, c.spending_cents]));

  const cards = selected.filter((a) => a.is_card).map((a) => {
    const spend = cur.by_account.find((x) => x.account_id === a.id);
    return {
      ...a,
      spending_this_month_cents: spend?.spending_cents ?? 0,
      interest_this_month_cents: spend?.interest_cents ?? 0,
      interest_12m_cents: trend.by_account.find((x) => x.account_id === a.id)?.interest_cents ?? 0,
    };
  });
  const selection = {
    count: selected.length,
    cards: cards.length,
    card_debt_cents: cards.reduce((s, c) => s + (c.balance_cents ?? 0), 0),
    credit_limit_cents: cards.reduce((s, c) => s + (c.credit_limit_cents ?? 0), 0),
    cash_cents: selected.filter((a) => a.type === 'depository').reduce((s, a) => s + (a.balance_cents ?? 0), 0),
  };
  selection.utilization = selection.credit_limit_cents > 0
    ? Math.round((selection.card_debt_cents / selection.credit_limit_cents) * 1000) / 1000
    : null;

  const upcoming = cards
    .filter((c) => c.card_details?.next_payment_due_date && c.card_details.next_payment_due_date >= today)
    .map((c) => ({
      account_id: c.id,
      display_name: c.display_name,
      due_date: c.card_details.next_payment_due_date,
      minimum_payment_cents: c.card_details.minimum_payment_cents,
      statement_balance_cents: c.card_details.last_statement_balance_cents,
    }))
    .sort((x, y) => x.due_date.localeCompare(y.due_date));

  const result = {
    as_of: today,
    month: thisMonth,
    environment,
    balance_sheet: sheet,
    selection,
    this_month: {
      ...pick(cur.summary),
      last_month: pick(prev.summary),
      last_month_same_point: pick(prevSoFar.summary),
    },
    year_to_date: pick(ytd.summary),
    last_12_months: pick(trend.summary),
    categories: cur.by_category.slice(0, 10).map((c) => ({ ...c, last_month_cents: prevCats.get(c.category) ?? 0 })),
    months,
    cards,
    upcoming_payments: upcoming,
    recent_transactions: cur.transactions,
    top_merchants: cur.top_merchants.slice(0, 8),
    connections: listConnectionsWithLiabilities(db, environment),
  };
  result.insights = insights(result);
  return result;
}

const pick = (s) => ({
  spending_cents: s.spending_cents,
  income_cents: s.income_cents,
  net_cents: s.net_cents,
  interest_cents: s.interest_cents,
  fees_cents: s.fees_cents,
  interest_and_fees_cents: s.interest_and_fees_cents,
  transaction_count: s.transaction_count,
});

const dollars = (cents) =>
  (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/** Short, plain-English observations for the top of the dashboard. */
export function insights(o) {
  const out = [];
  const tm = o.this_month;
  const same = tm.last_month_same_point.spending_cents;
  if (same > 0 && tm.spending_cents > 0) {
    const change = (tm.spending_cents - same) / same;
    if (Math.abs(change) >= 0.1) {
      out.push({
        level: change > 0 ? 'warning' : 'good',
        text: `Spending so far this month is ${dollars(tm.spending_cents)}, ${Math.round(Math.abs(change) * 100)}% ${change > 0 ? 'more' : 'less'} than at this point last month.`,
      });
    }
  }
  if (o.last_12_months.interest_cents > 0) {
    const top = [...o.cards].sort((a, b) => b.interest_12m_cents - a.interest_12m_cents)[0];
    out.push({
      level: 'warning',
      text: `You paid ${dollars(o.last_12_months.interest_cents)} in card interest over the last 12 months` +
        (top && top.interest_12m_cents > 0 ? `, most on ${top.display_name} (${dollars(top.interest_12m_cents)}).` : '.'),
    });
  }
  for (const c of o.cards) {
    if (c.utilization != null && c.utilization >= 0.7) {
      out.push({ level: 'warning', text: `${c.display_name} is at ${Math.round(c.utilization * 100)}% of its limit.` });
    }
    if (c.card_details?.is_overdue) out.push({ level: 'warning', text: `${c.display_name} has an overdue payment.` });
  }
  for (const p of o.upcoming_payments) {
    const days = Math.round((Date.parse(p.due_date) - Date.parse(o.as_of)) / 86400000);
    if (days <= 7) {
      out.push({
        level: 'info',
        text: `${p.display_name} payment due ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}` +
          (p.minimum_payment_cents != null ? ` (minimum ${dollars(p.minimum_payment_cents)}).` : '.'),
      });
    }
  }
  const top = o.categories[0];
  if (top && top.spending_cents > 0) {
    out.push({ level: 'info', text: `Biggest category this month: ${top.label}, ${dollars(top.spending_cents)}.` });
  }
  if (o.connections.some((c) => c.status !== 'active')) {
    out.push({ level: 'warning', text: 'A bank connection needs a fresh login. Open Banks & sync to reconnect it.' });
  }
  if (o.cards.length && o.connections.some((c) => c.liabilities_status === 'consent_required')) {
    out.push({ level: 'info', text: 'Turn on interest rates in Banks & sync to see each card\'s APR, minimum payment and due date.' });
  }
  return out;
}

/** Categories that appear in your data, for filter menus. */
export function categoriesInUse(db, environment) {
  return db
    .prepare(
      `SELECT t.category_primary AS category, t.category_detailed AS detailed, COUNT(*) AS n ${FROM}
        WHERE ${VISIBLE} AND t.category_primary IS NOT NULL
        GROUP BY category, detailed ORDER BY category, n DESC`
    )
    .all({ environment })
    .reduce((acc, r) => {
      if (r.detailed === 'BANK_FEES_INTEREST_CHARGE') return acc;
      let p = acc.find((x) => x.category === r.category);
      if (!p) acc.push((p = { category: r.category, label: categoryLabel(r.category), detailed: [] }));
      if (r.detailed) p.detailed.push({ category: r.detailed, label: categoryLabel(r.detailed), count: r.n });
      return acc;
    }, [{ category: INTEREST_CATEGORY, label: 'Card interest', detailed: [] }]);
}

/**
 * The numbers behind the web dashboard and reports: overview for any
 * selection of accounts (all, a group, one card), a filterable report over
 * any date range, interest and fees per card, and card details.
 *
 * Money is integer cents. "Spending" leaves out transfers between your own
 * accounts and credit card payments (so nothing is counted twice) and
 * includes interest and fees, because those are real costs.
 */
import { isOldBalance } from './fileBalances.js';
import { listAccounts } from './queries.js';
import { listConnections } from './connections.js';
import { SIMPLEFIN } from '../providers/simplefin.js';
import { localDate } from './sync.js';
import { LIABILITIES_STATUS_TEXT } from './liabilities.js';
import { explainPlaidError } from '../plaid/errors.js';
import { displayName, listGroups } from './accountSettings.js';
import { toCheck } from './corrections.js';
import { NOT_LABELLED, accountOwners, listPeople, ownerLabels } from './people.js';
import { formatMoney, inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
import {
  CORRECTED_TRANSACTIONS,
  VISIBLE_SQL,
  IS_INTEREST,
  IS_TRANSFER,
  IS_INCOME,
  IS_FEE,
  IS_SPENDING,
  IS_EXCLUDED,
  INTEREST_CATEGORY,
  spendingCategorySql,
  categoryFilterSql,
  assertDate,
  assertMonth,
  balanceSheet,
  accountGroup,
  categoryLabel,
  currentMonth,
  monthRange,
  shiftMonth,
  addDays,
} from './classification.js';

export { IS_INTEREST, IS_TRANSFER, IS_INCOME, IS_FEE, INTEREST_CATEGORY };

// --- How transactions are classified (all SQL on aliases t, a, c) ----------
const IN_SELECTION = `(@accountIds IS NULL OR t.account_id IN (SELECT value FROM json_each(@accountIds)))`;
const FROM = `FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id LEFT JOIN connections c ON c.id = a.connection_id`;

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
export function accountsDetailed(db, environment, { includeHidden = false, today } = {}) {
  const groups = listGroups(db);
  const owners = accountOwners(db);
  const details = new Map(db.prepare('SELECT * FROM credit_card_details').all().map((d) => [d.account_id, d]));
  const conns = new Map(listConnectionsWithLiabilities(db, environment).map((c) => [c.id, c]));
  return listAccounts(db, environment, { includeHidden }).map((a) => {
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
      is_hidden: Boolean(a.is_hidden),
      mask: a.mask,
      type: a.type,
      subtype: a.subtype,
      kind: a.kind,
      currency: a.currency,
      group: accountGroup(a),
      is_card: isCard,
      groups: groups.filter((g) => g.account_ids.includes(a.id)).map((g) => ({ id: g.id, name: g.name })),
      owner: owners.get(a.id) ?? null, // { key, name }; see people.js
      balance_cents: a.current_cents,
      available_cents: a.available_cents,
      credit_limit_cents: limit,
      utilization: isCard && limit > 0 && a.current_cents != null ? Math.round((a.current_cents / limit) * 1000) / 1000 : null,
      balance_date: a.balance_date,
      balance_is_old: isOldBalance(a, today),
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
      ? c.provider === SIMPLEFIN.id
        ? SIMPLEFIN.explain(c.last_error_code, c.last_error_message)
        : explainPlaidError(c.last_error_code, { message: c.last_error_message })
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

function parseSearchAmountCents(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  // Match optional leading currency/sign like "$42.50", "-42.50", "1,200", "42"
  const m = s.match(/^[+\-$€£\s]*(-?[\d,]+(?:\.\d{1,2})?)$/);
  if (!m) return null;
  const num = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(num) || num === 0) return null;
  return Math.round(Math.abs(num) * 100);
}

function buildFilter(environment, f = {}) {
  assertDate(f.from, 'from');
  assertDate(f.to, 'to');
  const type = f.type || 'all';
  if (!TYPE_SQL[type]) throw new RangeError(`type must be one of: ${Object.keys(TYPE_SQL).join(', ')}.`);
  const where = [VISIBLE_SQL, IN_SELECTION, TYPE_SQL[type]];
  if (f.from) where.push('t.date >= @from');
  if (f.to) where.push('t.date <= @to');
  const catSql = categoryFilterSql(f.category);
  if (catSql) where.push(catSql);
  const rawText = f.text ? String(f.text).trim() : '';
  const textAmountCents = parseSearchAmountCents(rawText);
  if (rawText) {
    const clauses = [
      `t.description LIKE @text ESCAPE '\\'`,
      `t.merchant_name LIKE @text ESCAPE '\\'`,
      `t.bank_merchant_name LIKE @text ESCAPE '\\'`,
      `t.note LIKE @text ESCAPE '\\'`,
      `a.name LIKE @text ESCAPE '\\'`,
      `a.nickname LIKE @text ESCAPE '\\'`,
      `COALESCE(NULLIF(c.nickname, ''), c.institution_name, a.manual_institution, '') LIKE @text ESCAPE '\\'`,
      `REPLACE(COALESCE(t.category_primary, ''), '_', ' ') LIKE @textWords ESCAPE '\\'`,
      `REPLACE(COALESCE(t.category_detailed, ''), '_', ' ') LIKE @textWords ESCAPE '\\'`,
    ];
    if (textAmountCents != null) clauses.push('ABS(t.amount_cents) = @textAmountCents');
    where.push(`(${clauses.join(' OR ')})`);
  }
  if (f.minAmountCents != null) where.push('ABS(t.amount_cents) >= @minAmountCents');
  if (f.maxAmountCents != null) where.push('ABS(t.amount_cents) <= @maxAmountCents');
  if (f.direction === 'in') where.push('t.amount_cents > 0');
  if (f.direction === 'out') where.push('t.amount_cents < 0');
  if (f.pending === false) where.push('t.pending = 0');
  const escLike = (v) => `%${v.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const normalizedWords = rawText.replace(/\s*&\s*/g, ' and ').replace(/\s+/g, ' ');
  return {
    where: where.join(' AND '),
    params: {
      environment,
      accountIds: f.accountIds ? JSON.stringify(f.accountIds) : null,
      from: f.from ?? null,
      to: f.to ?? null,
      category: f.category ? String(f.category).toUpperCase() : null,
      text: rawText ? escLike(rawText) : null,
      textWords: rawText ? escLike(normalizedWords) : null,
      textAmountCents,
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
  const { where, params: filterParams } = buildFilter(environment, f);
  const allAccounts = accountsDetailed(db, environment);
  const accounts = new Map(allAccounts.map((a) => [a.id, a]));
  const selected = f.accountIds ? allAccounts.filter((a) => f.accountIds.includes(a.id)) : allAccounts;
  // Totals add up one currency. The list and its count still show every match.
  const currency = mainCurrency(selected);
  const params = { ...filterParams, currency };
  const summed = `${where} AND a.currency = @currency`;
  const categoryExpr = spendingCategorySql(f.detailed);

  const summary = withSums(db.prepare(`SELECT ${SUMS} ${FROM} WHERE ${summed}`).get(params));
  summary.transaction_count = db.prepare(`SELECT COUNT(*) AS n ${FROM} WHERE ${where}`).get(params).n;
  const span = db.prepare(`SELECT MIN(t.date) AS first_date, MAX(t.date) AS last_date ${FROM} WHERE ${where}`).get(params);
  const overall = db.prepare(`SELECT MIN(t.date) AS first_date, MAX(t.date) AS last_date ${FROM} WHERE ${VISIBLE_SQL}`).get({ environment });
  const todayStr = f.today || localDate();
  let effectiveFrom = f.from ?? span.first_date;
  let effectiveTo = f.to ?? span.last_date;
  if (effectiveFrom && overall?.first_date && overall.first_date > effectiveFrom) {
    effectiveFrom = overall.first_date;
  }
  if (effectiveTo && effectiveTo > todayStr && (!span.last_date || span.last_date <= todayStr)) {
    effectiveTo = todayStr;
  }
  const spanDays = daysBetween(effectiveFrom, effectiveTo);
  const months = spanDays > 0 ? Math.max(1, Math.round((spanDays / 30.44) * 10) / 10) : 0;
  summary.span_days = spanDays;
  summary.months = months;
  summary.show_monthly_average = spanDays >= 28 && months >= 1;
  summary.avg_monthly_spending_cents = months ? Math.round(summary.spending_cents / months) : 0;

  const byCategory = db
    .prepare(
      `SELECT ${categoryExpr} AS category, ${SUMS} ${FROM}
        WHERE ${summed} AND ${IS_SPENDING} GROUP BY category ORDER BY spending_cents DESC`
    )
    .all(params)
    .map((r) => ({
      category: r.category,
      label: categoryLabel(r.category),
      spending_cents: r.spending_cents,
      transaction_count: r.transaction_count,
      share: summary.spending_cents > 0 ? Math.round((Math.max(0, r.spending_cents) / summary.spending_cents) * 1000) / 1000 : 0,
    }));

  const byAccount = db
    .prepare(`SELECT t.account_id, ${SUMS} ${FROM} WHERE ${summed} GROUP BY t.account_id ORDER BY spending_cents DESC`)
    .all(params)
    .map((r) => {
      const a = accounts.get(r.account_id);
      return withSums({ ...r, display_name: a?.display_name ?? `Account ${r.account_id}`, is_card: a?.is_card ?? false });
    });

  const byMonth = db
    .prepare(`SELECT substr(t.date, 1, 7) AS month, ${SUMS} ${FROM} WHERE ${summed} GROUP BY month ORDER BY month`)
    .all(params)
    .map(withSums);

  const topMerchants = db
    .prepare(
      `SELECT COALESCE(t.merchant_name, t.description) AS merchant,
              -SUM(t.amount_cents) AS spending_cents, COUNT(*) AS transaction_count
         ${FROM} WHERE ${summed} AND ${IS_SPENDING} AND NOT ${IS_INTEREST} AND NOT ${IS_FEE}
        GROUP BY merchant ORDER BY spending_cents DESC LIMIT 15`
    )
    .all(params);

  const limit = Math.min(Math.max(Number(f.limit) || 100, 1), CSV_ROW_LIMIT);
  const offset = Math.max(Number(f.offset) || 0, 0);
  const transactions = listReportTransactions(db, params, where, { sort: f.sort, limit, offset }).map((t) => ({
    ...t,
    account_name: accounts.get(t.account_id)?.display_name ?? t.account_name,
  }));

  return {
    filter: { ...f, accountIds: f.accountIds ?? null, type: f.type || 'all' },
    currency,
    left_out_accounts: leftOutAccounts(selected, currency),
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
              t.note, t.category_source, t.category_rule_id, t.bank_category_primary, t.bank_category_detailed, t.bank_merchant_name,
              a.name AS account_name, a.mask AS account_mask, COALESCE(NULLIF(c.nickname, ''), c.institution_name, a.manual_institution) AS institution_name,
              CASE WHEN ${IS_INTEREST} THEN 'interest' WHEN ${IS_FEE} THEN 'fee'
                   WHEN ${IS_TRANSFER} THEN 'transfer' WHEN ${IS_INCOME} THEN 'income' WHEN ${IS_EXCLUDED} THEN 'excluded' ELSE 'spending' END AS kind
         ${FROM} WHERE ${where}
        ORDER BY ${SORTS[sort] ?? SORTS.date_desc}
        LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit, offset });
}

export const CSV_ROW_LIMIT = 5000;

/** CSV download plus row-count metadata so callers can report truncation. */
export function reportCsvWithMeta(db, environment, f = {}) {
  const { transactions, page } = report(db, environment, { ...f, limit: CSV_ROW_LIMIT, offset: 0 });
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    // Leading = + - @ would run as a formula in Excel; prefix them.
    const safe = /^[=+\-@]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [['Date', 'Account', 'Description', 'Merchant', 'Category', 'Detailed category', 'Kind', 'Amount', 'Pending', 'Note']];
  for (const t of transactions) {
    lines.push([
      t.date, t.account_name, t.description, t.merchant_name, categoryLabel(t.category_primary),
      t.category_detailed, t.kind, (t.amount_cents / 100).toFixed(2), t.pending ? 'yes' : '', t.note,
    ]);
  }
  const csv = lines.map((l) => l.map(esc).join(',')).join('\n') + '\n';
  return {
    csv,
    total: page.total,
    exported: transactions.length,
    truncated: page.total > transactions.length,
  };
}

/** Rows for a CSV download of a report (up to CSV_ROW_LIMIT matching rows). */
export function reportCsv(db, environment, f = {}) {
  return reportCsvWithMeta(db, environment, f).csv;
}

function daysBetween(from, to) {
  if (!from || !to) return 0;
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  const days = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000) + 1;
  return Math.max(0, days);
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

const TIMELINE_RECONSTRUCT_GROUPS = new Set(['cash', 'credit_cards', 'loans']);

/**
 * The top-level dashboard for a selection of accounts (null = all): balances,
 * live rolling 30-day cash flow, all accounts with timeline coverage, latest
 * activity, 12-month trend, upcoming payments, sync freshness, and actionable
 * insights (plus calendar-month fields for backward compatibility).
 * `ownerAccountIds` are the accounts behind one label (people.js), if the
 * person is filtering by one: the balance sheet is then for those, not for the
 * whole household.
 */
export function overview(db, environment, { month, accountIds = null, ownerAccountIds = null, manual = null, today = localDate() } = {}) {
  const thisMonth = month ? assertMonth(month) : currentMonth(today);
  const lastMonth = shiftMonth(thisMonth, -1);
  const all = accountsDetailed(db, environment, { today });
  const selected = accountIds ? all.filter((a) => accountIds.includes(a.id)) : all;
  const currency = mainCurrency(selected);
  const manualSummary = manual ? manual.manualEntriesSummary(db) : null;
  const sheet = balanceSheet(
    all.filter((a) => !ownerAccountIds || ownerAccountIds.includes(a.id)).map((a) => ({ ...a, current_cents: a.balance_cents, institution_name: a.institution })),
    ownerAccountIds ? 0 : manualSummary?.loansOutstandingCents ?? 0
  );
  const selectedSheet = balanceSheet(
    selected.map((a) => ({ ...a, current_cents: a.balance_cents, institution_name: a.institution })),
    accountIds ? 0 : manualSummary?.loansOutstandingCents ?? 0
  );

  const sel = { accountIds };
  const cur = report(db, environment, { ...sel, ...monthRange(thisMonth), limit: 10 });
  const prev = report(db, environment, { ...sel, ...monthRange(lastMonth), limit: 1 });
  // Same point in last month, for a fair "so far" comparison.
  const dayOfMonth = thisMonth === currentMonth(today) ? Number(today.slice(8, 10)) : 31;
  const prevSoFarTo = `${lastMonth}-${String(Math.min(dayOfMonth, Number(monthRange(lastMonth).to.slice(8)))).padStart(2, '0')}`;
  const prevSoFar = report(db, environment, { ...sel, from: monthRange(lastMonth).from, to: prevSoFarTo, limit: 1 });

  // Live rolling 30-day window anchored on `today` (never empty on the 1st of a month).
  const rollFrom = addDays(today, -29);
  const priorRollFrom = addDays(today, -59);
  const priorRollTo = addDays(today, -30);
  const roll = report(db, environment, { ...sel, from: rollFrom, to: today, limit: 1 });
  const priorRoll = report(db, environment, { ...sel, from: priorRollFrom, to: priorRollTo, limit: 1 });
  const priorRollCats = new Map(priorRoll.by_category.map((c) => [c.category, c.spending_cents]));

  // Always show the latest transactions across the selection regardless of month boundary.
  const latestTx = report(db, environment, { ...sel, to: today, limit: 10, sort: 'date_desc' });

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

  // Per-account transaction spans and earliest snapshots so each account reports its real timeline coverage.
  const txRangeRows = db
    .prepare(
      `SELECT t.account_id, MIN(t.date) AS first_tx_date, MAX(t.date) AS last_tx_date, COUNT(*) AS tx_count
         FROM transactions t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND t.date <= @today
        GROUP BY t.account_id`
    )
    .all({ environment, today });
  const txMetaByAccount = new Map(txRangeRows.map((r) => [r.account_id, r]));

  const snapRangeRows = db
    .prepare(
      `SELECT s.account_id, MIN(s.as_of_date) AS first_snap_date
         FROM balance_snapshots s
         JOIN accounts a ON a.id = s.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND s.as_of_date <= @today AND s.current_cents IS NOT NULL
        GROUP BY s.account_id`
    )
    .all({ environment, today });
  const snapMetaByAccount = new Map(snapRangeRows.map((r) => [r.account_id, r.first_snap_date]));

  const rollByAccount = new Map(roll.by_account.map((x) => [x.account_id, x]));
  const trendByAccount = new Map(trend.by_account.map((x) => [x.account_id, x]));
  const curByAccount = new Map(cur.by_account.map((x) => [x.account_id, x]));

  const enrichedAccounts = selected.map((a) => {
    const group = accountGroup(a);
    const txMeta = txMetaByAccount.get(a.id);
    const firstSnap = snapMetaByAccount.get(a.id) ?? null;
    const firstTx = txMeta?.first_tx_date ?? null;
    const historyStartsOn =
      TIMELINE_RECONSTRUCT_GROUPS.has(group) && firstTx && (!firstSnap || firstTx < firstSnap)
        ? firstTx
        : firstSnap ?? firstTx ?? a.balance_date ?? null;
    const rollSpend = rollByAccount.get(a.id);
    const curSpend = curByAccount.get(a.id);
    const trendAcct = trendByAccount.get(a.id);
    return {
      ...a,
      group,
      spending_30d_cents: rollSpend?.spending_cents ?? 0,
      spending_this_month_cents: curSpend?.spending_cents ?? 0,
      interest_this_month_cents: curSpend?.interest_cents ?? 0,
      interest_12m_cents: trendAcct?.interest_cents ?? 0,
      first_transaction_date: firstTx,
      last_transaction_date: txMeta?.last_tx_date ?? null,
      transaction_count: txMeta?.tx_count ?? 0,
      first_snapshot_date: firstSnap,
      history_starts_on: historyStartsOn,
    };
  });

  const cards = enrichedAccounts.filter((a) => a.is_card);
  const summedCards = inCurrency(cards, currency);
  const selection = {
    count: selected.length,
    cards: cards.length,
    card_debt_cents: summedCards.reduce((s, c) => s + (c.balance_cents ?? 0), 0),
    credit_limit_cents: summedCards.reduce((s, c) => s + (c.credit_limit_cents ?? 0), 0),
    cash_cents: selectedSheet.cash_cents,
    investments_cents: selectedSheet.investments_cents,
    real_estate_cents: selectedSheet.real_estate_cents,
    other_assets_cents: selectedSheet.other_assets_cents,
    loans_cents: selectedSheet.loans_cents,
    total_assets_cents: selectedSheet.total_assets_cents,
    total_debt_cents: selectedSheet.total_debt_cents,
    net_worth_cents: selectedSheet.net_worth_cents,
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

  const connections = listConnectionsWithLiabilities(db, environment);
  let earliestTxDate = null;
  let latestTxDate = null;
  let totalTxCount = 0;
  for (const a of enrichedAccounts) {
    if (a.first_transaction_date && (!earliestTxDate || a.first_transaction_date < earliestTxDate)) {
      earliestTxDate = a.first_transaction_date;
    }
    if (a.last_transaction_date && (!latestTxDate || a.last_transaction_date > latestTxDate)) {
      latestTxDate = a.last_transaction_date;
    }
    totalTxCount += a.transaction_count;
  }
  const lastSyncedAt = connections.map((c) => c.last_synced_at).filter(Boolean).sort().pop() ?? null;
  const syncStatus = {
    last_synced_at: lastSyncedAt,
    total_connections: connections.length,
    active_connections: connections.filter((c) => c.status === 'active').length,
    needs_attention_count: connections.filter((c) => c.status !== 'active').length,
    earliest_transaction_date: earliestTxDate,
    latest_transaction_date: latestTxDate,
    total_transactions: totalTxCount,
  };

  const rolling30d = {
    from: rollFrom,
    to: today,
    ...pick(roll.summary),
    savings_rate:
      roll.summary.income_cents > 0
        ? Math.round((roll.summary.net_cents / roll.summary.income_cents) * 1000) / 1000
        : null,
    prior_30d: {
      from: priorRollFrom,
      to: priorRollTo,
      ...pick(priorRoll.summary),
    },
  };

  const result = {
    as_of: today,
    month: thisMonth,
    environment,
    currency,
    left_out_accounts: leftOutAccounts(selected, currency),
    balance_sheet: sheet,
    by_person: accountIds ? [] : netWorthByPerson(db, all),
    selection,
    this_month: {
      ...pick(cur.summary),
      last_month: pick(prev.summary),
      last_month_same_point: pick(prevSoFar.summary),
    },
    rolling_30d: rolling30d,
    year_to_date: pick(ytd.summary),
    last_12_months: pick(trend.summary),
    categories: cur.by_category.slice(0, 10).map((c) => ({ ...c, last_month_cents: prevCats.get(c.category) ?? 0 })),
    rolling_categories: roll.by_category
      .slice(0, 10)
      .map((c) => ({ ...c, prior_30d_cents: priorRollCats.get(c.category) ?? 0 })),
    months,
    accounts: enrichedAccounts,
    cards,
    upcoming_payments: upcoming,
    recent_transactions: cur.transactions,
    latest_transactions: latestTx.transactions,
    top_merchants: cur.top_merchants.slice(0, 8),
    rolling_merchants: roll.top_merchants.slice(0, 8),
    connections,
    sync_status: syncStatus,
    to_check: toCheckCounts(db, environment, today),
  };
  result.insights = insights(result);
  result.live_insights = liveInsights(result);
  return result;
}

/**
 * Each label's share of net worth, for a household that uses labels. Adds up
 * to the net worth of `accounts` (from accountsDetailed), in one currency.
 * Money owed to people belongs to no account, so it is in none of them.
 */
export function netWorthByPerson(db, accounts) {
  if (!listPeople(db).length) return [];
  const currency = mainCurrency(accounts);
  return ownerLabels(db)
    .map((label) => {
      const own = accounts.filter((a) => (a.owner?.key ?? NOT_LABELLED) === label.key);
      const sheet = balanceSheet(own.map((a) => ({ ...a, current_cents: a.balance_cents })), 0, currency);
      return {
        ...label,
        account_count: own.length,
        total_assets_cents: sheet.total_assets_cents,
        total_debt_cents: sheet.total_debt_cents,
        net_worth_cents: sheet.net_worth_cents,
      };
    })
    .filter((l) => l.account_count || l.key !== NOT_LABELLED);
}

function toCheckCounts(db, environment, today) {
  const { total_groups: shops, total_transactions: transactions } = toCheck(db, environment, { today, limit: 0 });
  return { shops, transactions };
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

const wholeAmount = (currency) => (cents) => formatMoney(cents, currency, { maximumFractionDigits: 0 });

const monthDisplay = (ym) =>
  new Date(`${ym}-15T12:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Short, plain-English observations for calendar-month callers (API/MCP compatibility). */
export function insights(o) {
  const dollars = wholeAmount(o.currency);
  const out = [];
  const tm = o.this_month;
  const isCurrent = o.month === currentMonth(o.as_of);
  const prevMonth = shiftMonth(o.month, -1);
  const baseline = isCurrent ? tm.last_month_same_point.spending_cents : tm.last_month.spending_cents;
  if (baseline > 0 && tm.spending_cents > 0) {
    const diff = tm.spending_cents - baseline;
    const change = diff / baseline;
    const useDollars = baseline < 5000 || Math.abs(change) >= 3;
    if (useDollars) {
      if (Math.abs(diff) >= 2500) {
        const verb = diff > 0 ? 'more' : 'less';
        out.push({
          level: diff > 0 ? 'warning' : 'good',
          text: isCurrent
            ? `Spending so far this month is ${dollars(tm.spending_cents)}, ${dollars(Math.abs(diff))} ${verb} than at this point last month (${dollars(baseline)}).`
            : `Spending in ${monthDisplay(o.month)} was ${dollars(tm.spending_cents)}, ${dollars(Math.abs(diff))} ${verb} than in ${monthDisplay(prevMonth)} (${dollars(baseline)}).`,
        });
      }
    } else if (Math.abs(change) >= 0.1) {
      const pctText = `${Math.round(Math.abs(change) * 100)}%`;
      const verb = change > 0 ? 'more' : 'less';
      out.push({
        level: change > 0 ? 'warning' : 'good',
        text: isCurrent
          ? `Spending so far this month is ${dollars(tm.spending_cents)}, ${pctText} ${verb} than at this point last month.`
          : `Spending in ${monthDisplay(o.month)} was ${dollars(tm.spending_cents)}, ${pctText} ${verb} than in ${monthDisplay(prevMonth)}.`,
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
    out.push({
      level: 'info',
      text: isCurrent
        ? `Biggest category this month: ${top.label}, ${dollars(top.spending_cents)}.`
        : `Biggest category in ${monthDisplay(o.month)}: ${top.label}, ${dollars(top.spending_cents)}.`,
    });
  }
  if (o.connections.some((c) => c.status !== 'active')) {
    out.push({ level: 'warning', text: 'A bank connection needs a fresh login. Open Banks & sync to reconnect it.' });
  }
  if (o.cards.length && o.connections.some((c) => c.liabilities_status === 'consent_required')) {
    out.push({ level: 'info', text: 'Turn on interest rates in Banks & sync to see each card\'s APR, minimum payment and due date.' });
  }
  return out;
}

/**
 * Prioritized, live-oriented observations with optional quick actions for the
 * homepage. `attention` marks the ones Needs attention (attention.js) shows too.
 */
export function liveInsights(o) {
  const dollars = wholeAmount(o.currency);
  const out = [];

  if (o.connections.some((c) => c.status !== 'active')) {
    const broken = o.connections.filter((c) => c.status !== 'active');
    const names = broken.map((c) => c.display_name || c.institution_name || 'A bank').slice(0, 2).join(', ');
    out.push({
      level: 'warning',
      attention: true,
      text: `${names} ${broken.length === 1 ? 'needs' : 'need'} a fresh login to stay live.`,
      action: { kind: 'link', label: 'Reconnect', hash: '#/settings' },
    });
  }

  for (const c of o.cards) {
    if (c.card_details?.is_overdue) {
      out.push({
        level: 'warning',
        attention: true,
        text: `${c.display_name} has an overdue payment.`,
        action: { kind: 'link', label: 'Payoff plan', hash: '#/cards' },
      });
    }
  }

  for (const p of o.upcoming_payments) {
    const days = Math.round((Date.parse(p.due_date) - Date.parse(o.as_of)) / 86400000);
    if (days >= 0 && days <= 14) {
      const duePhrase = days === 0 ? 'due today' : `due in ${days} day${days === 1 ? '' : 's'}`;
      out.push({
        level: days <= 3 ? 'warning' : 'info',
        attention: days <= 5,
        text: `${p.display_name} ${duePhrase}` +
          (p.minimum_payment_cents != null ? ` (minimum ${dollars(p.minimum_payment_cents)}).` : '.'),
        action: { kind: 'link', label: 'Payoff plan', hash: '#/cards' },
      });
    }
  }

  for (const c of o.cards) {
    if (c.utilization != null && c.utilization >= 0.7) {
      out.push({
        level: 'warning',
        attention: c.utilization >= 0.9,
        text: `${c.display_name} is at ${Math.round(c.utilization * 100)}% of its credit limit.`,
        action: { kind: 'link', label: 'Payoff plan', hash: '#/cards' },
      });
    }
  }

  const old = (o.accounts || []).filter((a) => a.balance_is_old);
  if (old.length) {
    const names = old.slice(0, 2).map((a) => a.display_name).join(' and ') + (old.length > 2 ? ` and ${old.length - 2} more` : '');
    out.push({
      level: 'warning',
      attention: true,
      text: `${names} ${old.length === 1 ? 'has a balance' : 'have balances'} more than a month old, so your totals may be off.`,
      action: { kind: 'link', label: 'Import a newer file', hash: '#/import' },
    });
  }

  const r30 = o.rolling_30d;
  if (r30) {
    const prevSpend = r30.prior_30d?.spending_cents ?? 0;
    if (prevSpend > 0 && r30.spending_cents > 0) {
      const diff = r30.spending_cents - prevSpend;
      const change = diff / prevSpend;
      const useDollars = prevSpend < 5000 || Math.abs(change) >= 3;
      if (useDollars) {
        if (Math.abs(diff) >= 2500) {
          out.push({
            level: diff > 0 ? 'warning' : 'good',
            text: `Last 30 days spending is ${dollars(r30.spending_cents)}, ${dollars(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} than the prior 30 days (${dollars(prevSpend)}).`,
          });
        }
      } else if (Math.abs(change) >= 0.1) {
        out.push({
          level: change > 0 ? 'warning' : 'good',
          text: `Last 30 days spending is ${dollars(r30.spending_cents)}, ${Math.round(Math.abs(change) * 100)}% ${change > 0 ? 'more' : 'less'} than the prior 30 days.`,
        });
      }
    }
  }

  if (o.last_12_months.interest_cents > 0) {
    const top = [...o.cards].sort((a, b) => b.interest_12m_cents - a.interest_12m_cents)[0];
    out.push({
      level: 'warning',
      text: `You paid ${dollars(o.last_12_months.interest_cents)} in card interest over the last 12 months` +
        (top && top.interest_12m_cents > 0 ? `, most on ${top.display_name} (${dollars(top.interest_12m_cents)}).` : '.'),
      action: { kind: 'link', label: 'Payoff plan', hash: '#/cards' },
    });
  }

  if (o.sync_status?.active_connections > 0 && o.sync_status.earliest_transaction_date) {
    const spanDays = Math.round((Date.parse(o.as_of) - Date.parse(o.sync_status.earliest_transaction_date)) / 86400000);
    if (spanDays >= 0 && spanDays <= 45) {
      out.push({
        level: 'info',
        text: `Only ${Math.max(1, spanDays)} days of bank history loaded so far. Pull full history to extend your timeline up to 2 years.`,
        action: { kind: 'full_history', label: 'Pull full history' },
      });
    }
  }

  if (o.cards.length && o.connections.some((c) => c.liabilities_status === 'consent_required')) {
    out.push({
      level: 'info',
      text: 'Turn on interest rates in Banks & sync to see each card\'s APR, minimum payment and due date.',
      action: { kind: 'link', label: 'Banks & sync', hash: '#/settings' },
    });
  }

  const { shops = 0, transactions = 0 } = o.to_check ?? {};
  if (shops > 0) {
    out.push({
      level: 'info',
      text: `${transactions} transaction${transactions === 1 ? '' : 's'} may be in the wrong category. Fixing ${shops === 1 ? 'one shop' : `${shops} shops`} sorts ${transactions === 1 ? 'it' : 'them'} out.`,
      action: { kind: 'link', label: 'Check now', hash: '#/categories' },
    });
  }

  const topCat = o.rolling_categories?.[0];
  if (topCat && topCat.spending_cents > 0 && out.length < 4) {
    out.push({
      level: 'info',
      text: `Top category over the last 30 days: ${topCat.label} (${dollars(topCat.spending_cents)}).`,
    });
  }

  return out;
}

/** Categories that appear in your data, for filter menus. */
export function categoriesInUse(db, environment) {
  return db
    .prepare(
      `SELECT t.category_primary AS category, t.category_detailed AS detailed, COUNT(*) AS n ${FROM}
        WHERE ${VISIBLE_SQL} AND t.category_primary IS NOT NULL
        GROUP BY category, detailed ORDER BY category, n DESC`
    )
    .all({ environment })
    .reduce((acc, r) => {
      if (r.detailed === 'BANK_FEES_INTEREST_CHARGE') return acc;
      let p = acc.find((x) => x.category === r.category);
      if (!p) acc.push((p = { category: r.category, label: categoryLabel(r.category), detailed: [] }));
      if (r.detailed) p.detailed.push({ category: r.detailed, label: categoryLabel(r.detailed, r.category), count: r.n });
      return acc;
    }, [{ category: INTEREST_CATEGORY, label: categoryLabel(INTEREST_CATEGORY), detailed: [] }]);
}

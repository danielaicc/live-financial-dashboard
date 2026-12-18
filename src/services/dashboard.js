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
import {
  VISIBLE_SQL,
  currentMonth,
  assertMonth,
  assertDate,
  monthRange,
  shiftMonth,
  addDays,
  accountGroup,
  balanceSheet,
  categoryLabel,
} from './classification.js';
import { report } from './reports.js';

export { currentMonth, assertMonth, assertDate, monthRange, shiftMonth, accountGroup, balanceSheet, categoryLabel };

/** Accounts with their latest balance and the balance-sheet group they count toward. */
export function accountsWithGroups(db, environment) {
  return listAccounts(db, environment).map((a) => ({ ...a, group: accountGroup(a) }));
}

// ---------------------------------------------------------------------------
// Cash flow, spending, and transaction search (delegated to reports.js so web
// screens and AI tools always compute the exact same numbers)

/** Income, spending and net for each of the last `months` months (oldest first). */
export function cashFlowByMonth(db, environment, { months = 6, endMonth = currentMonth() } = {}) {
  const n = Math.min(Math.max(Number(months) || 6, 1), 36);
  const firstMonth = shiftMonth(endMonth, -(n - 1));
  const rep = report(db, environment, {
    from: monthRange(firstMonth).from,
    to: monthRange(endMonth).to,
    limit: 1,
  });
  const byMonth = new Map(rep.by_month.map((r) => [r.month, r]));

  const result = [];
  for (let i = 0; i < n; i++) {
    const month = shiftMonth(firstMonth, i);
    const r = byMonth.get(month);
    result.push({
      month,
      income_cents: r?.income_cents ?? 0,
      spending_cents: r?.spending_cents ?? 0,
      net_cents: r?.net_cents ?? 0,
      transaction_count: r?.transaction_count ?? 0,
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
  return report(db, environment, { from, to, detailed, limit: 1 }).by_category;
}

/** Flexible transaction search for answering questions. Newest first. */
export function searchTransactions(
  db,
  environment,
  { from, to, accountId, category, text, minAmountCents, maxAmountCents, direction, includePending = true, limit = 50 } = {}
) {
  const rep = report(db, environment, {
    from,
    to,
    accountIds: accountId != null ? [accountId] : null,
    category,
    text,
    minAmountCents,
    maxAmountCents,
    direction,
    pending: includePending ? undefined : false,
    limit: Math.min(Math.max(Number(limit) || 50, 1), 500),
    sort: 'date_desc',
  });
  return {
    match_count: rep.summary.transaction_count,
    money_in_cents: rep.summary.money_in_cents,
    money_out_cents: rep.summary.money_out_cents,
    returned: rep.transactions.length,
    transactions: rep.transactions,
  };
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

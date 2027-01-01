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
import { formatMoney, inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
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
import { needsAttention } from './attention.js';
import { budgetOverview } from './budget.js';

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
  return balanceHistoryDetailed(db, environment, { days, accountId, today }).points;
}

const RECONSTRUCTABLE_GROUPS = new Set(['cash', 'credit_cards', 'loans']);

/**
 * Full balance history payload including all balance-sheet buckets, the date
 * history starts, and events marking accounts that first appeared part-way
 * through the series (so charts can explain step changes instead of faking gains).
 *
 * For transaction-driven accounts (checking/savings, credit cards, loans),
 * daily balances earlier than the first saved balance snapshot — as well as
 * gaps between snapshots — are reconstructed from posted transactions so an
 * account's timeline spans as far back as its transaction history rather than
 * starting only on the day the account was added.
 */
export function balanceHistoryDetailed(db, environment, { days = 90, accountId, accountIds = null, manual = null, today = localDate() } = {}) {
  const filterId = accountId != null && accountId !== '' ? Number(accountId) : null;
  const accounts = listAccounts(db, environment).filter((a) =>
    (filterId == null || a.id === filterId) && (!accountIds || accountIds.includes(a.id)));
  const ids = accounts.map((a) => a.id);
  const owedToPeopleCents =
    filterId == null && !accountIds && manual ? manual.manualEntriesSummary(db)?.loansOutstandingCents ?? 0 : 0;

  if (!ids.length) {
    return {
      points: [],
      starts_on: null,
      first_snapshot_on: null,
      has_reconstructed_history: false,
      reconstructed_before: null,
      period_change_cents: 0,
      period_change_pct: null,
      events: [],
      current_net_worth_cents: -owedToPeopleCents,
      accounts: [],
    };
  }
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const currency = mainCurrency(accounts);
  const placeholders = ids.map(() => '?').join(',');

  const rawSnaps = db
    .prepare(
      `SELECT account_id, as_of_date, current_cents FROM balance_snapshots
        WHERE account_id IN (${placeholders}) AND as_of_date <= ?
        ORDER BY as_of_date`
    )
    .all(...ids, today);

  const txDays = db
    .prepare(
      `SELECT account_id, date, SUM(amount_cents) AS net_cents, COUNT(*) AS tx_count
         FROM transactions
        WHERE account_id IN (${placeholders}) AND pending = 0 AND date <= ?
        GROUP BY account_id, date
        ORDER BY account_id, date`
    )
    .all(...ids, today);

  const realSnapsByAccount = new Map();
  let firstSnapshotOn = null;
  for (const s of rawSnaps) {
    if (s.current_cents == null) continue;
    if (!firstSnapshotOn || s.as_of_date < firstSnapshotOn) firstSnapshotOn = s.as_of_date;
    let list = realSnapsByAccount.get(s.account_id);
    if (!list) {
      list = [];
      realSnapsByAccount.set(s.account_id, list);
    }
    // Keep the last snapshot if multiple rows ever share a date.
    if (list.length && list[list.length - 1].as_of_date === s.as_of_date) {
      list[list.length - 1] = s;
    } else {
      list.push(s);
    }
  }

  const txDaysByAccount = new Map();
  const txMetaByAccount = new Map();
  for (const row of txDays) {
    let list = txDaysByAccount.get(row.account_id);
    if (!list) {
      list = [];
      txDaysByAccount.set(row.account_id, list);
    }
    list.push(row);
    const meta = txMetaByAccount.get(row.account_id);
    if (!meta) {
      txMetaByAccount.set(row.account_id, { firstDate: row.date, count: row.tx_count });
    } else {
      meta.count += row.tx_count;
    }
  }

  const effectiveSnaps = [];
  const accountTimelineMeta = new Map();
  let hasReconstructedHistory = false;
  let reconstructedBefore = null;

  for (const acct of accounts) {
    const group = accountGroup(acct);
    const canReconstruct = RECONSTRUCTABLE_GROUPS.has(group);
    const realSnaps = realSnapsByAccount.get(acct.id) ?? [];
    const anchors = realSnaps.length
      ? realSnaps
      : acct.current_cents != null
        ? [{ account_id: acct.id, as_of_date: acct.balance_date && acct.balance_date <= today ? acct.balance_date : today, current_cents: acct.current_cents }]
        : [];
    const acctTxDays = txDaysByAccount.get(acct.id) ?? [];
    const txMeta = txMetaByAccount.get(acct.id) ?? { firstDate: null, count: 0 };
    const firstRealDate = realSnaps[0]?.as_of_date ?? anchors[0]?.as_of_date ?? null;

    const acctEffective = anchors.map((s) => ({
      account_id: acct.id,
      as_of_date: s.as_of_date,
      current_cents: s.current_cents,
      reconstructed: false,
    }));

    let isReconstructed = false;

    if (canReconstruct && anchors.length > 0 && acctTxDays.length > 0) {
      // Transactions use +amount_cents for money IN and -amount_cents for money OUT:
      //   asset (checking/savings): bal(D) = bal(D-1) + net(D)  => bal(D-1) = bal(D) - net(D)
      //   liability (card/loan):    owed(D) = owed(D-1) - net(D) => owed(D-1) = owed(D) + net(D)
      const sign = acct.kind === 'liability' ? -1 : 1;
      const txByDate = new Map(acctTxDays.map((r) => [r.date, r.net_cents]));

      // Reconstruct backward prior to the earliest anchor snapshot.
      const s0 = anchors[0];
      const strictlyBefore = acctTxDays.filter((r) => r.date < s0.as_of_date);
      if (strictlyBefore.length > 0) {
        isReconstructed = true;
        hasReconstructedHistory = true;
        if (!reconstructedBefore || s0.as_of_date > reconstructedBefore) {
          reconstructedBefore = s0.as_of_date;
        }
        let bal = s0.current_cents;
        if (txByDate.has(s0.as_of_date)) {
          bal -= sign * txByDate.get(s0.as_of_date);
        }
        for (let k = strictlyBefore.length - 1; k >= 0; k--) {
          acctEffective.push({
            account_id: acct.id,
            as_of_date: strictlyBefore[k].date,
            current_cents: bal,
            reconstructed: true,
          });
          bal -= sign * strictlyBefore[k].net_cents;
        }
      }

      // Accounts kept up to date from bank files only have a balance for some
      // days. Between two of them, work back from the later one the same way.
      if (acct.connection_id == null) {
        let k = 0;
        for (let n = 1; n < anchors.length; n++) {
          const until = anchors[n].as_of_date;
          while (k < acctTxDays.length && acctTxDays[k].date <= anchors[n - 1].as_of_date) k++;
          const from = k;
          while (k < acctTxDays.length && acctTxDays[k].date < until) k++;
          let bal = anchors[n].current_cents - sign * (txByDate.get(until) ?? 0);
          for (let j = k - 1; j >= from; j--) {
            acctEffective.push({ account_id: acct.id, as_of_date: acctTxDays[j].date, current_cents: bal, reconstructed: true });
            bal -= sign * acctTxDays[j].net_cents;
          }
        }
      }
    }

    acctEffective.sort((a, b) => (a.as_of_date < b.as_of_date ? -1 : a.as_of_date > b.as_of_date ? 1 : 0));
    accountTimelineMeta.set(acct.id, {
      history_starts_on: acctEffective[0]?.as_of_date ?? null,
      first_snapshot_date: firstRealDate,
      first_transaction_date: txMeta.firstDate,
      transaction_count: txMeta.count,
      is_reconstructed: isReconstructed,
    });
    effectiveSnaps.push(...acctEffective);
  }

  effectiveSnaps.sort((a, b) =>
    a.as_of_date !== b.as_of_date ? (a.as_of_date < b.as_of_date ? -1 : 1) : a.account_id - b.account_id
  );

  // Track the first effective appearance of every account in the timeline.
  const firstSeenByAccount = new Map();
  let globalStartsOn = null;
  for (const s of effectiveSnaps) {
    if (s.current_cents == null) continue;
    if (!globalStartsOn || s.as_of_date < globalStartsOn) globalStartsOn = s.as_of_date;
    if (!firstSeenByAccount.has(s.account_id)) {
      firstSeenByAccount.set(s.account_id, { date: s.as_of_date, cents: s.current_cents });
    }
  }

  let n;
  if (days === 'all') {
    if (globalStartsOn) {
      const [sy, sm, sd] = globalStartsOn.split('-').map(Number);
      const [ty, tm, td] = today.split('-').map(Number);
      const diff = Math.floor((Date.UTC(ty, tm - 1, td) - Date.UTC(sy, sm - 1, sd)) / 86400000) + 1;
      n = Math.min(Math.max(diff, 2), 3650);
    } else {
      n = 730;
    }
  } else {
    n = Math.min(Math.max(Number(days) || 90, 2), 3650);
  }

  const start = addDays(today, -(n - 1));
  const latest = new Map();
  let i = 0;
  const points = [];
  for (let d = 0; d < n; d++) {
    const date = addDays(start, d);
    while (i < effectiveSnaps.length && effectiveSnaps[i].as_of_date <= date) {
      if (effectiveSnaps[i].current_cents != null) {
        latest.set(effectiveSnaps[i].account_id, effectiveSnaps[i].current_cents);
      }
      i++;
    }
    if (!latest.size) continue;
    const rows = [...latest].map(([id, current_cents]) => ({ ...byId.get(id), current_cents }));
    const s = balanceSheet(rows, owedToPeopleCents, currency);
    points.push({
      date,
      cash_cents: s.cash_cents,
      investments_cents: s.investments_cents,
      real_estate_cents: s.real_estate_cents,
      other_assets_cents: s.other_assets_cents,
      credit_cards_cents: s.credit_cards_cents,
      loans_cents: s.loans_cents,
      owed_to_people_cents: s.owed_to_people_cents,
      total_assets_cents: s.total_assets_cents,
      total_debt_cents: s.total_debt_cents,
      net_worth_cents: s.net_worth_cents,
    });
  }

  const windowStart = points[0]?.date ?? null;
  const events = [];
  if (globalStartsOn && windowStart) {
    for (const [acctId, info] of firstSeenByAccount.entries()) {
      // Flag accounts whose timeline starts after overall history began so step changes are explained.
      if (info.date > globalStartsOn && info.date >= windowStart && info.date <= today) {
        const acct = byId.get(acctId);
        if (!inCurrency([acct], currency).length) continue;
        const signedDelta = acct.kind === 'liability' ? -info.cents : info.cents;
        events.push({
          date: info.date,
          account_id: acctId,
          name: displayName(acct),
          kind: acct.kind,
          group: accountGroup(acct),
          delta_cents: signedDelta,
        });
      }
    }
    events.sort((a, b) => (a.date === b.date ? a.account_id - b.account_id : a.date < b.date ? -1 : 1));
  }

  const currentSheet = balanceSheet(accounts, owedToPeopleCents);
  const firstPt = points[0] ?? null;
  const lastPt = points[points.length - 1] ?? null;
  const periodChangeCents = firstPt && lastPt ? lastPt.net_worth_cents - firstPt.net_worth_cents : 0;
  const periodChangePct =
    firstPt && lastPt && Math.abs(firstPt.net_worth_cents) > 0
      ? Number(((periodChangeCents / Math.abs(firstPt.net_worth_cents)) * 100).toFixed(1))
      : null;

  return {
    currency,
    points,
    starts_on: globalStartsOn,
    first_snapshot_on: firstSnapshotOn,
    has_reconstructed_history: hasReconstructedHistory,
    reconstructed_before: reconstructedBefore,
    period_change_cents: periodChangeCents,
    period_change_pct: periodChangePct,
    events,
    current_net_worth_cents: currentSheet.net_worth_cents,
    accounts: accounts.map((a) => {
      const meta = accountTimelineMeta.get(a.id) ?? {};
      return {
        id: a.id,
        name: displayName(a),
        group: accountGroup(a),
        kind: a.kind,
        balance_cents: a.current_cents,
        history_starts_on: meta.history_starts_on ?? null,
        first_snapshot_date: meta.first_snapshot_date ?? null,
        first_transaction_date: meta.first_transaction_date ?? null,
        transaction_count: meta.transaction_count ?? 0,
        is_reconstructed: Boolean(meta.is_reconstructed),
      };
    }),
  };
}

/** How fresh the data is and whether any bank connection needs attention. */
export function dataStatus(db, environment) {
  const connections = listConnections(db, environment).map((c) => {
    const errorHelp = c.status !== 'active' && c.last_error_code
      ? explainPlaidError(c.last_error_code, { message: c.last_error_message })
      : null;
    return {
      id: c.id,
      institution: c.display_name ?? c.institution_name,
      institution_name: c.institution_name,
      nickname: c.nickname ?? null,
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

/** The month's budgets in short, for the dashboard data. The `budget` AI tool has the rest. */
function budgetSummary(db, environment, { month, today }) {
  if (month > currentMonth(today)) return { installed: true, is_set: false, categories: [] };
  const b = budgetOverview(db, environment, { month, today });
  return {
    installed: true,
    is_set: b.is_set,
    categories: [b.all_spending, ...b.lines].filter(Boolean).map(({ category, label, budget_cents, spent_cents, status }) =>
      ({ category, label, budget_cents, spent_cents, status })),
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
  const currency = mainCurrency(accounts);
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
  const leftOut = leftOutAccounts(accounts, currency);
  if (leftOut.length) {
    const list = leftOut.map((a) => `${a.name} (${a.balance_cents == null ? a.currency : formatMoney(a.balance_cents, a.currency)})`).join(', ');
    notices.push({ level: 'warning', message: `Totals are in ${currency} and leave out accounts in other currencies: ${list}.` });
  }
  if (!manual) notices.push({ level: 'info', message: 'Manual entries (loans and gifts) are not installed yet.' });

  return {
    as_of: today,
    month: thisMonth,
    environment,
    currency,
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
      currency: a.currency,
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
    budgets: budgetSummary(db, environment, { month: thisMonth, today }),
    // What the Overview shows under "Needs attention", without what was dismissed.
    alerts: {
      installed: true,
      items: needsAttention(db, environment, { today }).items.map(({ kind, title, detail }) => ({ kind, title, detail })),
    },
    recent_transactions: searchTransactions(db, environment, { limit: 8 }).transactions,
    data_status: { last_synced_at: status.last_synced_at, connections: status.connections },
    notices,
  };
}

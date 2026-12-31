/**
 * The MCP server: lets any AI agent (Claude, ChatGPT, ...) show your
 * finance dashboard and answer questions about your money.
 *
 * Every tool here is read-only. To add a feature later (investments,
 * budgets, alerts), add a function in src/services/ and register a tool for
 * it below; see docs/MCP.md, "Adding a tool".
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  accountsWithGroups,
  balanceHistoryDetailed,
  buildDashboard,
  cashFlowByMonth,
  currentMonth,
  dataStatus,
  monthRange,
  searchTransactions,
  shiftMonth,
  spendingByCategory,
} from '../services/dashboard.js';
import { listProperties, netWorthBreakdown } from '../services/properties.js';
import { hasManualEntriesTable, loadManualEntries } from '../services/manualEntriesBridge.js';
import { displayName, listGroups, resolveAccountIds } from '../services/accountSettings.js';
import { REPORT_TYPES, accountsDetailed, interestReport, overview, report } from '../services/reports.js';
import { cardPayoffPlan } from '../services/payoff.js';
import { loansOverview } from '../services/loans.js';
import { getCreditProfile } from '../services/creditProfile.js';
import { upcomingPayments } from '../services/upcoming.js';
import { readPackageInfo } from '../updates.js';
import { dashboardMarkdown, dollarsToCents, loansSummary, money, toDollars, upcomingSummary } from './format.js';
import { DASHBOARD_UI_URI, RESOURCE_MIME_TYPE, dashboardHtml } from './ui.js';

export const SERVER_NAME = 'personal-finance-dashboard';
export const SERVER_VERSION = readPackageInfo().version;

const INSTRUCTIONS = `The owner's personal finance data, from their own self-hosted app (bank and card accounts linked through Plaid or imported from bank files, real estate properties with multi-source valuations, plus loans and gifts entered by hand).
- When asked to "show my dashboard" or for the big picture, call show_dashboard.
- For questions, prefer the specific tools: spending_by_category, search_transactions, cash_flow, list_accounts, balance_history, net_worth_breakdown, list_properties, credit_profile, list_manual_entries, data_status.
- Cards have short names (nicknames) and the owner can group accounts (e.g. "Business cards"). Tools that take \`account\` accept a nickname, the last 4 digits, the bank name or an id; \`group\` takes a group name.
- For credit cards (balance, limit, how much of the limit is used, APR, minimum payment, due date, interest paid), call card_details. For credit scores, score trend, live utilization, and credit-report factors, call credit_profile. For interest and fees over time, call interest_report. For any filtered report over dates, accounts, groups, categories or types (spending, income, interest, fees, transfers), call report.
- APRs, minimum payments and due dates come from the bank through Plaid and may be missing until the owner turns on "interest rates" in the app's Settings; interest actually charged is always available from transactions.
- For mortgages, car loans and student loans (payoff date, interest left, what an extra payment saves), call loan_payoff.
- For what is due and when (bills, subscriptions, card and loan payments, expected paychecks), call upcoming_payments. Repeating payments are worked out from past transactions, so call their dates and amounts expected, not certain.
- Amounts are US dollars. For transactions, positive = money in, negative = money out. Debt balances are positive amounts owed.
- Spending and income leave out transfers between accounts and credit card payments, so nothing is counted twice.
- Mortgages are counted in loans and property values in real_estate so home equity is never double-counted.
- If data_status shows a connection needing attention, mention it: numbers for that bank may be stale.
- Budgets and alerts are not built yet; say so if asked.`;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('A month, like 2026-11');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Wraps data as a tool result: JSON for the agent, plus an optional readable summary. */
function result(data, summary) {
  const dollars = toDollars(data);
  const text = summary ? `${summary}\n\n${JSON.stringify(dollars)}` : JSON.stringify(dollars);
  return { content: [{ type: 'text', text }], structuredContent: dollars };
}

/**
 * Builds the MCP server. `environment` is 'sandbox' or 'production'.
 * `manual` overrides the manual entries module (tests); by default it is
 * loaded from src/services/manualEntries.js when installed.
 */
export async function createMcpServer({ db, environment, manual, today } = {}) {
  const manualModule = manual !== undefined ? manual : await loadManualEntries();
  const getManual = () => (manualModule && hasManualEntriesTable(db) ? manualModule : null);
  const todayFn = () => today ?? undefined;

  const server = new McpServer(
    { name: SERVER_NAME, title: 'Personal Finance Dashboard', version: SERVER_VERSION },
    { instructions: INSTRUCTIONS }
  );

  // --- The dashboard (with a visual version for agents that support MCP Apps)
  server.registerResource(
    'dashboard-ui',
    DASHBOARD_UI_URI,
    { title: 'Finance dashboard', description: 'Visual dashboard shown by show_dashboard', mimeType: RESOURCE_MIME_TYPE },
    async () => ({ contents: [{ uri: DASHBOARD_UI_URI, mimeType: RESOURCE_MIME_TYPE, text: dashboardHtml() }] })
  );

  server.registerTool(
    'show_dashboard',
    {
      title: 'Show finance dashboard',
      description:
        'The big picture: net worth, cash, debt (cards, loans, money owed to people), this month\'s income and spending vs last month, top spending categories, 6-month cash flow, accounts, recent transactions and any connection problems. Shows a visual dashboard where supported.',
      inputSchema: { month: month.optional().describe('Month to focus on, like 2026-10. Defaults to this month.') },
      annotations: { title: 'Show finance dashboard', ...READ_ONLY },
      _meta: { ui: { resourceUri: DASHBOARD_UI_URI }, 'ui/resourceUri': DASHBOARD_UI_URI },
    },
    async ({ month: m }) => {
      const d = buildDashboard(db, environment, { manual: getManual(), month: m, today: todayFn() });
      return { content: [{ type: 'text', text: dashboardMarkdown(d) }], structuredContent: toDollars(d) };
    }
  );

  // --- Questions
  server.registerTool(
    'list_accounts',
    {
      title: 'List accounts',
      description:
        'Every account with its latest balance and group (cash, investments, real_estate, other_assets, credit_cards, loans). Credit card and loan balances are amounts owed.',
      inputSchema: {},
      annotations: { title: 'List accounts', ...READ_ONLY },
    },
    async () => {
      const accounts = accountsWithGroups(db, environment).map((a) => ({
        id: a.id,
        name: displayName(a),
        nickname: a.nickname ?? null,
        bank_name: a.name,
        official_name: a.official_name,
        institution: a.institution_name ?? 'Your own account',
        mask: a.mask,
        type: a.type,
        subtype: a.subtype,
        group: a.group,
        balance_cents: a.current_cents,
        available_cents: a.available_cents,
        credit_limit_cents: a.credit_limit_cents,
        balance_date: a.balance_date,
      }));
      return result({ accounts });
    }
  );

  server.registerTool(
    'spending_by_category',
    {
      title: 'Spending by category',
      description:
        'Total spending per category for a month or date range, biggest first, optionally compared with the previous period. Use detailed=true to drill down (e.g. FOOD_AND_DRINK into restaurants, groceries, coffee).',
      inputSchema: {
        month: month.optional().describe('Month, like 2026-10. Defaults to this month unless from/to are given.'),
        from: date.optional().describe('Start date (inclusive), like 2026-09-01'),
        to: date.optional().describe('End date (inclusive)'),
        detailed: z.boolean().optional().describe('Use detailed sub-categories instead of the main ones'),
        compare_previous: z.boolean().optional().describe('Also return the previous month (only with month)'),
      },
      annotations: { title: 'Spending by category', ...READ_ONLY },
    },
    async ({ month: m, from, to, detailed = false, compare_previous: compare = false }) => {
      let range;
      let usedMonth = null;
      if (from || to) range = { from, to };
      else {
        usedMonth = m ?? currentMonth(todayFn());
        range = monthRange(usedMonth);
      }
      const categories = spendingByCategory(db, environment, { ...range, detailed });
      const out = {
        period: usedMonth ?? `${range.from ?? 'start'} to ${range.to ?? 'today'}`,
        ...range,
        total_spending_cents: categories.reduce((s, c) => s + c.spending_cents, 0),
        categories,
      };
      if (compare && usedMonth) {
        const prev = shiftMonth(usedMonth, -1);
        const prevCats = spendingByCategory(db, environment, { ...monthRange(prev), detailed });
        out.previous = {
          period: prev,
          total_spending_cents: prevCats.reduce((s, c) => s + c.spending_cents, 0),
          categories: prevCats,
        };
      }
      return result(out);
    }
  );

  server.registerTool(
    'search_transactions',
    {
      title: 'Search transactions',
      description:
        'Find transactions by date range, account, category, merchant/description text, amount, or direction. Returns totals for all matches plus the newest matches. Positive amounts are money in, negative are money out.',
      inputSchema: {
        from: date.optional().describe('Start date (inclusive)'),
        to: date.optional().describe('End date (inclusive)'),
        account_id: z.number().int().optional().describe('From list_accounts'),
        category: z.string().optional().describe('Main or detailed category, e.g. FOOD_AND_DRINK, FOOD_AND_DRINK_COFFEE, or CARD_INTEREST'),
        text: z.string().max(100).optional().describe('Words in the description or merchant name, e.g. "uber"'),
        min_amount: z.number().nonnegative().optional().describe('Minimum size in dollars (in or out)'),
        max_amount: z.number().nonnegative().optional().describe('Maximum size in dollars (in or out)'),
        direction: z.enum(['in', 'out']).optional().describe('"in" = money received, "out" = money spent'),
        include_pending: z.boolean().optional().describe('Include pending transactions (default true)'),
        limit: z.number().int().min(1).max(500).optional().describe('How many to return (default 50)'),
      },
      annotations: { title: 'Search transactions', ...READ_ONLY },
    },
    async (args) => {
      const r = searchTransactions(db, environment, {
        from: args.from,
        to: args.to,
        accountId: args.account_id,
        category: args.category,
        text: args.text,
        minAmountCents: dollarsToCents(args.min_amount),
        maxAmountCents: dollarsToCents(args.max_amount),
        direction: args.direction,
        includePending: args.include_pending ?? true,
        limit: args.limit,
      });
      const summary = `${r.match_count} matching transaction${r.match_count === 1 ? '' : 's'}: ${money(r.money_out_cents)} out, ${money(r.money_in_cents)} in. Showing ${r.returned}.`;
      return result(r, summary);
    }
  );

  server.registerTool(
    'cash_flow',
    {
      title: 'Monthly cash flow',
      description: 'Income, spending and net (income minus spending) for each recent month, oldest first.',
      inputSchema: {
        months: z.number().int().min(1).max(36).optional().describe('How many months (default 6)'),
        end_month: month.optional().describe('Last month to include (default this month)'),
      },
      annotations: { title: 'Monthly cash flow', ...READ_ONLY },
    },
    async ({ months = 6, end_month: endMonth }) =>
      result({ months: cashFlowByMonth(db, environment, { months, endMonth: endMonth ?? currentMonth(todayFn()) }) })
  );

  server.registerTool(
    'balance_history',
    {
      title: 'Balance history',
      description:
        'Daily cash, investments, real estate, assets, debt and net worth over time (from saved daily balances; history starts when each account was first synced). Flags newly added accounts as events. Optionally for one account.',
      inputSchema: {
        days: z.union([z.number().int().min(2).max(3650), z.literal('all')]).optional().describe('How many days back (default 90), or "all"'),
        account_id: z.number().int().optional().describe('Only this account (from list_accounts)'),
      },
      annotations: { title: 'Balance history', ...READ_ONLY },
    },
    async ({ days = 90, account_id: accountId }) => {
      const hist = balanceHistoryDetailed(db, environment, {
        days,
        accountId,
        manual: getManual(),
        today: todayFn(),
      });
      return result({
        starts_on: hist.starts_on,
        current_net_worth_cents: hist.current_net_worth_cents,
        events: hist.events,
        points: hist.points,
      });
    }
  );

  server.registerTool(
    'list_properties',
    {
      title: 'Real estate properties',
      description:
        'Every linked home or property with address, attributes, Best Estimate value, low-high range, valuation sources, comparable sales summary, linked mortgage balance, and home equity.',
      inputSchema: {},
      annotations: { title: 'Real estate properties', ...READ_ONLY },
    },
    async () => {
      const properties = listProperties(db, environment, { today: todayFn() }).map((p) => ({
        id: p.id,
        name: p.display_name,
        address: p.formatted_address,
        property_type: p.property_type,
        beds: p.beds,
        baths: p.baths,
        sqft: p.sqft,
        year_built: p.year_built,
        estimate_strategy: p.estimate_strategy,
        best_estimate: p.best_estimate,
        linked_mortgage: p.linked_mortgage,
        home_equity_cents: p.home_equity_cents,
        valuation_count: p.valuations.length,
        latest_valuations: p.valuations.slice(0, 6).map((v) => ({
          source: v.source,
          value_cents: v.value_cents,
          low_cents: v.low_cents,
          high_cents: v.high_cents,
          as_of_date: v.as_of_date,
          comps_count: v.comps.length,
        })),
      }));
      return result({ properties });
    }
  );

  server.registerTool(
    'net_worth_breakdown',
    {
      title: 'Net worth breakdown',
      description:
        'Exact balance-sheet breakdown matching the dashboard: cash, investments, real estate, other assets, credit cards, loans, owed to people, total assets, total debt, net worth, home equity summary, and history start date.',
      inputSchema: {},
      annotations: { title: 'Net worth breakdown', ...READ_ONLY },
    },
    async () => result(netWorthBreakdown(db, environment, { manual: getManual(), today: todayFn() }))
  );

  server.registerTool(
    'list_manual_entries',
    {
      title: 'Loans and gifts',
      description:
        'Money other people paid on your behalf or gave you outside your accounts, entered by hand: loans (to be repaid, with amount still owed) and gifts (not repaid).',
      inputSchema: {
        type: z.enum(['loan', 'gift']).optional(),
        counterparty: z.string().max(100).optional().describe('Who paid or gave it'),
        open_only: z.boolean().optional().describe('Only loans not fully repaid'),
      },
      annotations: { title: 'Loans and gifts', ...READ_ONLY },
    },
    async ({ type, counterparty, open_only: openOnly }) => {
      const m = getManual();
      if (!m) return result({ installed: false, message: 'Manual entries are not installed yet.' });
      const entries = m.listManualEntries(db, { type, counterparty, openOnly, limit: 5000 });
      return result({ installed: true, summary: m.manualEntriesSummary(db), entries });
    }
  );

  server.registerTool(
    'data_status',
    {
      title: 'Data status',
      description:
        'When data was last synced, which bank connections are working or need a fresh login, and the date range of transactions on file.',
      inputSchema: {},
      annotations: { title: 'Data status', ...READ_ONLY },
    },
    async () => result(dataStatus(db, environment))
  );

  // --- Cards, groups, interest and flexible reports --------------------------

  /** Turns `account` (nickname, last 4, bank name or id) and `group` into account ids. */
  const pickAccounts = ({ account, group, cards_only: cardsOnly } = {}) => {
    let ids = resolveAccountIds(db, { group, scope: cardsOnly && !account && !group ? 'cards' : undefined });
    if (account != null && account !== '') {
      const all = accountsDetailed(db, environment);
      const q = String(account).trim().toLowerCase();
      const hits = all.filter((a) =>
        String(a.id) === q || a.mask === q || (a.nickname ?? '').toLowerCase() === q ||
        a.display_name.toLowerCase().includes(q) || (a.institution ?? '').toLowerCase().includes(q));
      if (!hits.length) throw new Error(`No account matches "${account}". Call list_accounts or card_details to see names.`);
      const hitIds = hits.map((a) => a.id);
      ids = ids ? ids.filter((id) => hitIds.includes(id)) : hitIds;
    }
    return ids;
  };
  const accountInput = {
    account: z.string().max(60).optional().describe('One account: its nickname, last 4 digits, bank name or id'),
    group: z.string().max(60).optional().describe('One of your account groups, by name'),
  };

  server.registerTool(
    'card_details',
    {
      title: 'Credit card details',
      description:
        'Every credit card (or one card / a group): nickname, bank, balance, credit limit, share of the limit used, APR(s), last statement balance, minimum payment, next due date, interest charged this month and over the last 12 months, and spending this month.',
      inputSchema: { ...accountInput },
      annotations: { title: 'Credit card details', ...READ_ONLY },
    },
    async (args) => {
      const ids = pickAccounts({ ...args, cards_only: true });
      const o = overview(db, environment, { accountIds: ids, today: todayFn() });
      const cards = o.cards.map((c) => ({
        id: c.id,
        name: c.display_name,
        nickname: c.nickname,
        bank: c.institution,
        last4: c.mask,
        groups: c.groups.map((g) => g.name),
        balance_cents: c.balance_cents,
        credit_limit_cents: c.credit_limit_cents,
        limit_used: c.utilization,
        purchase_apr_percent: c.card_details?.purchase_apr ?? null,
        aprs: c.card_details?.aprs ?? [],
        last_statement_balance_cents: c.card_details?.last_statement_balance_cents ?? null,
        minimum_payment_cents: c.card_details?.minimum_payment_cents ?? null,
        next_payment_due_date: c.card_details?.next_payment_due_date ?? null,
        is_overdue: c.card_details?.is_overdue ?? null,
        apr_data_status: c.card_details?.status_text,
        spending_this_month_cents: c.spending_this_month_cents,
        interest_this_month_cents: c.interest_this_month_cents,
        interest_last_12_months_cents: c.interest_12m_cents,
      }));
      return result({ totals: o.selection, cards, upcoming_payments: o.upcoming_payments, insights: o.insights });
    }
  );

  server.registerTool(
    'card_payoff_plan',
    {
      title: 'Credit card payoff plan',
      description:
        'Calculates credit card payoff timelines for a monthly payment using highest-interest-first (avalanche) and smallest-balance-first (snowball) orders compared against minimums only, plus an optional +$50/month comparison. Uses bank APRs and accepts typed APR overrides for cards missing one. Arithmetic estimate only, not financial advice.',
      inputSchema: {
        monthly_budget: z.number().nonnegative().optional().describe('Monthly amount in dollars to put toward credit cards (defaults to combined minimums + $100)'),
        extra_delta: z.number().nonnegative().optional().describe('Extra monthly dollars to compare ("what if I add $X more", default 50)'),
        apr_overrides: z.record(z.string(), z.number().min(0).max(100)).optional().describe('Optional typed APR percentages keyed by card account id, for cards missing a bank APR'),
        ...accountInput,
        start_month: month.optional().describe('Starting month, like 2026-11 (defaults to this month)'),
      },
      annotations: { title: 'Credit card payoff plan', ...READ_ONLY },
    },
    async ({ monthly_budget: monthlyBudget, extra_delta: extraDelta, apr_overrides: aprOverrides, account, group, start_month: startMonth }) => {
      const ids = account || group ? pickAccounts({ account, group, cards_only: true }) : null;
      const plan = cardPayoffPlan(db, environment, {
        monthlyBudget,
        extraDelta,
        aprOverrides,
        accountIds: ids,
        today: todayFn(),
        startMonth,
      });
      let summary = plan.message || '';
      if (plan.status === 'ready') {
        const av = plan.plans.avalanche;
        const sb = plan.plans.snowball;
        summary =
          `At ${money(plan.monthly_budget_cents)}/month: highest interest first (avalanche) pays off in ${av.months} months (${av.debt_free_month}, ${money(av.total_interest_cents)} interest); ` +
          `smallest balance first (snowball) pays off in ${sb.months} months (${sb.debt_free_month}, ${money(sb.total_interest_cents)} interest). ${plan.disclaimer}`;
      }
      return result(plan, summary);
    }
  );

  server.registerTool(
    'loan_payoff',
    {
      title: 'Loan payoff',
      description:
        'When each mortgage, car loan, student loan or other loan account is paid off, the interest still to pay, how the next payment splits into interest, principal and taxes and insurance, and what paying extra each month saves. Not for credit cards (card_payoff_plan) or money owed to people (list_manual_entries). Estimate only, not financial advice.',
      inputSchema: {
        extra_monthly: z.number().nonnegative().optional().describe('Extra dollars a month to compare (default 100)'),
        ...accountInput,
      },
      annotations: { title: 'Loan payoff', ...READ_ONLY },
    },
    async ({ extra_monthly: extra, account, group }) => {
      const loans = loansOverview(db, environment, { extra, accountIds: account || group ? pickAccounts({ account, group }) : null, today: todayFn() });
      return result(loans, loansSummary(loans));
    }
  );

  server.registerTool(
    'upcoming_payments',
    {
      title: 'Upcoming payments',
      description:
        'What is due and when: card due dates, bills, subscriptions, loan payments and paychecks expected between two dates (default: the next 30 days), what was already paid, and the list of regular bills with their monthly cost.',
      inputSchema: {
        from: date.optional().describe('First day, YYYY-MM-DD (default: today)'),
        to: date.optional().describe('Last day, YYYY-MM-DD (default: 30 days in all)'),
      },
      annotations: { title: 'Upcoming payments', ...READ_ONLY },
    },
    async ({ from, to }) => {
      const today = todayFn();
      const u = upcomingPayments(db, environment, { from: from ?? (to && to < today ? to : today), to, today });
      return result(u, upcomingSummary(u));
    }
  );

  server.registerTool(
    'interest_report',
    {
      title: 'Interest and fees',
      description:
        'Card interest and bank fees between two dates (default: the last 12 months): totals, average per month, the yearly pace at the last 3 months\' rate, per card (with APR when known) and per month, and every charge.',
      inputSchema: {
        from: date.optional().describe('First day, YYYY-MM-DD'),
        to: date.optional().describe('Last day, YYYY-MM-DD'),
        ...accountInput,
      },
      annotations: { title: 'Interest and fees', ...READ_ONLY },
    },
    async ({ from, to, ...args }) => {
      const r = interestReport(db, environment, { from, to, accountIds: pickAccounts({ ...args, cards_only: false }), today: todayFn() });
      return result({ ...r, by_card: r.by_card.map(({ series, ...c }) => ({ ...c, by_month: series })), charges: r.charges.slice(0, 200) });
    }
  );

  server.registerTool(
    'report',
    {
      title: 'Custom report',
      description:
        'A report for any date range and filter: totals (spending, income, net, interest, fees, transfers), breakdowns by category, account and month, top merchants, and matching transactions. Use for questions like "spending on my business cards in Q3" or "all fees last year".',
      inputSchema: {
        from: date.optional().describe('First day, YYYY-MM-DD'),
        to: date.optional().describe('Last day, YYYY-MM-DD'),
        ...accountInput,
        type: z.enum(Object.keys(REPORT_TYPES)).optional().describe('Which transactions: all (default), spending, income, interest, fees, interest_fees, transfers'),
        category: z.string().max(80).optional().describe('Plaid category, e.g. FOOD_AND_DRINK or FOOD_AND_DRINK_RESTAURANT; CARD_INTEREST for card interest'),
        text: z.string().max(100).optional().describe('Words in the merchant or description'),
        min_amount: z.number().nonnegative().optional().describe('Smallest transaction size in dollars'),
        max_amount: z.number().nonnegative().optional().describe('Largest transaction size in dollars'),
        detailed: z.boolean().optional().describe('Detailed categories in the breakdown'),
        limit: z.number().int().min(0).max(500).optional().describe('How many transactions to list (default 50)'),
      },
      annotations: { title: 'Custom report', ...READ_ONLY },
    },
    async ({ from, to, account, group, type, category, text, min_amount: min, max_amount: max, detailed, limit = 50 }) => {
      const r = report(db, environment, {
        from, to, type, category, text, detailed,
        accountIds: pickAccounts({ account, group }),
        minAmountCents: dollarsToCents(min),
        maxAmountCents: dollarsToCents(max),
        limit: Math.max(limit, 1),
      });
      return result({ ...r, transactions: limit ? r.transactions : [] });
    }
  );

  server.registerTool(
    'list_groups',
    {
      title: 'Account groups',
      description: 'Your groups of accounts (e.g. "Business cards") and which accounts are in each.',
      inputSchema: {},
      annotations: { title: 'Account groups', ...READ_ONLY },
    },
    async () => {
      const names = new Map(accountsDetailed(db, environment).map((a) => [a.id, a.display_name]));
      return result({ groups: listGroups(db).map((g) => ({ ...g, accounts: g.account_ids.map((id) => names.get(id) ?? id) })) });
    }
  );

  server.registerTool(
    'credit_profile',
    {
      title: 'Credit profile',
      description:
        'Latest credit score per bureau with score band and change, full score trend history, live credit card utilization/limits/balances/upcoming due dates, and recorded credit-report factors.',
      inputSchema: {},
      annotations: { title: 'Credit profile', ...READ_ONLY },
    },
    async () => {
      const profile = getCreditProfile(db, environment, { today: todayFn() });
      const latest = profile.latest_score;
      const util = profile.live.overall_utilization;
      const parts = [];
      if (latest) parts.push(`Latest score: ${latest.score} (${latest.band}, ${latest.bureau_label} ${latest.model_label}, ${latest.as_of_date}).`);
      else parts.push('No credit scores recorded yet.');
      parts.push(
        `Live card utilization: ${util == null ? 'n/a' : `${Math.round(util * 1000) / 10}%`} (${money(profile.live.total_revolving_debt_cents)} of ${money(profile.live.total_credit_limit_cents)} across ${profile.live.card_count} card${profile.live.card_count === 1 ? '' : 's'}).`
      );
      return result(profile, parts.join(' '));
    }
  );

  return server;
}

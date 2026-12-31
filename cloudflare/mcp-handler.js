// Workers-native MCP (/mcp) JSON-RPC 2.0 + OAuth 2.1 handler.
// Reuses the real read-only services in `src/services/*` and `src/mcp/format.js`
// without pulling Node HTTP / Express transport code from `@modelcontextprotocol/sdk`.
import crypto from 'node:crypto';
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
} from '../src/services/dashboard.js';
import { listProperties, netWorthBreakdown } from '../src/services/properties.js';
import * as manualEntries from '../src/services/manualEntries.js';
import { displayName, listGroups, resolveAccountIds } from '../src/services/accountSettings.js';
import { REPORT_TYPES, accountsDetailed, interestReport, overview, report } from '../src/services/reports.js';
import { cardPayoffPlan } from '../src/services/payoff.js';
import { loansOverview } from '../src/services/loans.js';
import { getCreditProfile } from '../src/services/creditProfile.js';
import { upcomingPayments } from '../src/services/upcoming.js';
import { dashboardMarkdown, dollarsToCents, loansSummary, money, toDollars, upcomingSummary } from '../src/mcp/format.js';
import { DASHBOARD_UI_URI, RESOURCE_MIME_TYPE, dashboardHtml } from './stubs/mcp-ui.js';
import { APP_VERSION } from './stubs/package-info.js';

export const SERVER_NAME = 'personal-finance-dashboard';
export const SERVER_VERSION = APP_VERSION;
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 90;
const CODE_TTL_SECONDS = 5 * 60;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 200;

const MCP_EXACT_PATHS = new Set([
  '/mcp',
  '/authorize',
  '/authorize/approve',
  '/token',
  '/register',
  '/revoke',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
]);

const INSTRUCTIONS = `The owner's personal finance data, from their own self-hosted app (bank and card accounts linked through Plaid or imported from bank files, real estate properties with multi-source valuations, plus loans and gifts entered by hand).
- When asked to "show my dashboard" or for the big picture, call show_dashboard.
- For questions, prefer the specific tools: spending_by_category, search_transactions, cash_flow, list_accounts, balance_history, net_worth_breakdown, list_properties, credit_profile, list_manual_entries, data_status.
- For mortgages, car loans and student loans (payoff date, interest left, what an extra payment saves), call loan_payoff.
- For what is due and when (bills, subscriptions, card and loan payments, expected paychecks), call upcoming_payments. Repeating payments are worked out from past transactions, so call their dates and amounts expected, not certain.
- Amounts are US dollars. For transactions, positive = money in, negative = money out. Debt balances are positive amounts owed.
- Spending and income leave out transfers between accounts and credit card payments, so nothing is counted twice.
- Mortgages are counted in loans and property values in real_estate so home equity is never double-counted.`;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const hashHex = (s) => sha256(s).toString('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function secretsEqual(a, b) {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

export function isMcpPath(pathname) {
  return MCP_EXACT_PATHS.has(pathname);
}

export function ensureMcpAuthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id   TEXT PRIMARY KEY,
      info_json   TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash      TEXT PRIMARY KEY,
      client_id      TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      redirect_uri   TEXT NOT NULL,
      scopes         TEXT NOT NULL DEFAULT '',
      resource       TEXT,
      expires_at     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      token_hash  TEXT PRIMARY KEY,
      kind        TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      client_id   TEXT NOT NULL,
      scopes      TEXT NOT NULL DEFAULT '',
      resource    TEXT,
      expires_at  INTEGER NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mcp_api_token_usage (
      token_id     TEXT PRIMARY KEY,
      last_used_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_pending (
      request_hash   TEXT PRIMARY KEY,
      client_id      TEXT NOT NULL,
      redirect_uri   TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      state          TEXT,
      scopes         TEXT NOT NULL DEFAULT '',
      resource       TEXT,
      expires_at     INTEGER NOT NULL
    );`);
}

export function listAuthorizedApps(db, nowSeconds = Math.floor(Date.now() / 1000)) {
  ensureMcpAuthTables(db);
  return db
    .prepare(
      `SELECT c.client_id, c.info_json, c.created_at,
              (SELECT COUNT(*) FROM mcp_oauth_tokens t WHERE t.client_id = c.client_id AND t.expires_at >= ?) AS live_tokens
         FROM mcp_oauth_clients c ORDER BY c.created_at`
    )
    .all(nowSeconds)
    .map((r) => ({
      clientId: r.client_id,
      name: JSON.parse(r.info_json).client_name ?? '(unnamed app)',
      createdAt: r.created_at,
      liveTokens: r.live_tokens,
    }));
}

export function revokeClient(db, clientId) {
  ensureMcpAuthTables(db);
  return db.transaction(() => {
    const tokens = db.prepare('DELETE FROM mcp_oauth_tokens WHERE client_id = ?').run(clientId).changes;
    const codes = db.prepare('DELETE FROM mcp_oauth_codes WHERE client_id = ?').run(clientId).changes;
    const clients = db.prepare('DELETE FROM mcp_oauth_clients WHERE client_id = ?').run(clientId).changes;
    return { tokens, codes, clients };
  })();
}

export function revokeAllAccess(db) {
  ensureMcpAuthTables(db);
  return db.transaction(() => {
    const tokens = db.prepare('DELETE FROM mcp_oauth_tokens').run().changes;
    db.prepare('DELETE FROM mcp_oauth_codes').run();
    const clients = db.prepare('DELETE FROM mcp_oauth_clients').run().changes;
    return { tokens, clients };
  })();
}

export function listStaticTokenUsage(db) {
  ensureMcpAuthTables(db);
  const map = new Map();
  for (const row of db.prepare('SELECT token_id, last_used_at FROM mcp_api_token_usage').all()) {
    map.set(row.token_id, row.last_used_at);
  }
  return map;
}

export function deleteStaticTokenUsage(db, tokenId) {
  ensureMcpAuthTables(db);
  return db.prepare('DELETE FROM mcp_api_token_usage WHERE token_id = ?').run(tokenId).changes;
}

export function clearStaticTokenUsage(db) {
  ensureMcpAuthTables(db);
  return db.prepare('DELETE FROM mcp_api_token_usage').run().changes;
}

const TOOL_DEFINITIONS = [
  {
    name: 'show_dashboard',
    title: 'Show finance dashboard',
    description:
      'The big picture: net worth, cash, debt, this month\'s income and spending vs last month, top spending categories, 6-month cash flow, accounts, recent transactions and connection status.',
    inputSchema: {
      type: 'object',
      properties: { month: { type: 'string', pattern: '^\\d{4}-(0[1-9]|1[0-2])$', description: 'Month like 2026-10.' } },
    },
    annotations: { title: 'Show finance dashboard', ...READ_ONLY },
    _meta: { ui: { resourceUri: DASHBOARD_UI_URI }, 'ui/resourceUri': DASHBOARD_UI_URI },
  },
  {
    name: 'list_accounts',
    title: 'List accounts',
    description: 'Every account with its latest balance and group.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'List accounts', ...READ_ONLY },
  },
  {
    name: 'spending_by_category',
    title: 'Spending by category',
    description: 'Total spending per category for a month or date range.',
    inputSchema: {
      type: 'object',
      properties: {
        month: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        detailed: { type: 'boolean' },
        compare_previous: { type: 'boolean' },
      },
    },
    annotations: { title: 'Spending by category', ...READ_ONLY },
  },
  {
    name: 'search_transactions',
    title: 'Search transactions',
    description: 'Find transactions by date range, account, category, text, amount, or direction.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        account_id: { type: 'integer' },
        category: { type: 'string' },
        text: { type: 'string' },
        min_amount: { type: 'number' },
        max_amount: { type: 'number' },
        direction: { type: 'string', enum: ['in', 'out'] },
        include_pending: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
      },
    },
    annotations: { title: 'Search transactions', ...READ_ONLY },
  },
  {
    name: 'cash_flow',
    title: 'Monthly cash flow',
    description: 'Income, spending and net for each recent month, oldest first.',
    inputSchema: {
      type: 'object',
      properties: { months: { type: 'integer', minimum: 1, maximum: 36 }, end_month: { type: 'string' } },
    },
    annotations: { title: 'Monthly cash flow', ...READ_ONLY },
  },
  {
    name: 'balance_history',
    title: 'Balance history',
    description: 'Daily cash, investments, real estate, assets, debt and net worth over time.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { oneOf: [{ type: 'integer', minimum: 2, maximum: 3650 }, { type: 'string', enum: ['all'] }] },
        account_id: { type: 'integer' },
      },
    },
    annotations: { title: 'Balance history', ...READ_ONLY },
  },
  {
    name: 'list_properties',
    title: 'Real estate properties',
    description: 'Every linked home or property with estimated value, valuations, mortgage balance, and equity.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Real estate properties', ...READ_ONLY },
  },
  {
    name: 'net_worth_breakdown',
    title: 'Net worth breakdown',
    description: 'Exact balance-sheet breakdown matching the dashboard.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Net worth breakdown', ...READ_ONLY },
  },
  {
    name: 'list_manual_entries',
    title: 'Loans and gifts',
    description: 'Loans and gifts entered by hand.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['loan', 'gift'] },
        counterparty: { type: 'string' },
        open_only: { type: 'boolean' },
      },
    },
    annotations: { title: 'Loans and gifts', ...READ_ONLY },
  },
  {
    name: 'data_status',
    title: 'Data status',
    description: 'When data was last synced and connection status.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Data status', ...READ_ONLY },
  },
  {
    name: 'card_details',
    title: 'Credit card details',
    description: 'Credit card balances, limits, APRs, minimum payments, due dates, and interest.',
    inputSchema: {
      type: 'object',
      properties: { account: { type: 'string' }, group: { type: 'string' } },
    },
    annotations: { title: 'Credit card details', ...READ_ONLY },
  },
  {
    name: 'card_payoff_plan',
    title: 'Credit card payoff plan',
    description:
      'Credit card payoff schedules for a monthly payment: highest-interest-first (avalanche) vs. smallest-balance-first (snowball) vs. minimums only, plus +$50 comparison. Arithmetic only, not financial advice.',
    inputSchema: {
      type: 'object',
      properties: {
        monthly_budget: { type: 'number', minimum: 0 },
        extra_delta: { type: 'number', minimum: 0 },
        apr_overrides: { type: 'object', additionalProperties: { type: 'number', minimum: 0, maximum: 100 } },
        account: { type: 'string' },
        group: { type: 'string' },
        start_month: { type: 'string' },
      },
    },
    annotations: { title: 'Credit card payoff plan', ...READ_ONLY },
  },
  {
    name: 'loan_payoff',
    title: 'Loan payoff',
    description:
      'When each mortgage, car loan, student loan or other loan account is paid off, the interest still to pay, how the next payment splits into interest, principal and taxes and insurance, and what paying extra each month saves. Not for credit cards (card_payoff_plan) or money owed to people (list_manual_entries). Estimate only, not financial advice.',
    inputSchema: {
      type: 'object',
      properties: { extra_monthly: { type: 'number', minimum: 0 }, account: { type: 'string' }, group: { type: 'string' } },
    },
    annotations: { title: 'Loan payoff', ...READ_ONLY },
  },
  {
    name: 'upcoming_payments',
    title: 'Upcoming payments',
    description:
      'What is due and when: card due dates, bills, subscriptions, loan payments and paychecks expected between two dates (default: the next 30 days), what was already paid, and the list of regular bills with their monthly cost.',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } },
    annotations: { title: 'Upcoming payments', ...READ_ONLY },
  },
  {
    name: 'interest_report',
    title: 'Interest and fees',
    description: 'Card interest and bank fees over time.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' }, account: { type: 'string' }, group: { type: 'string' } },
    },
    annotations: { title: 'Interest and fees', ...READ_ONLY },
  },
  {
    name: 'report',
    title: 'Custom report',
    description: 'Filtered report for any date range, account, group, category, or transaction type.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        account: { type: 'string' },
        group: { type: 'string' },
        type: { type: 'string', enum: Object.keys(REPORT_TYPES) },
        category: { type: 'string' },
        text: { type: 'string' },
        min_amount: { type: 'number' },
        max_amount: { type: 'number' },
        detailed: { type: 'boolean' },
        limit: { type: 'integer', minimum: 0, maximum: 500 },
      },
    },
    annotations: { title: 'Custom report', ...READ_ONLY },
  },
  {
    name: 'list_groups',
    title: 'Account groups',
    description: 'Custom account groups and their accounts.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Account groups', ...READ_ONLY },
  },
  {
    name: 'credit_profile',
    title: 'Credit profile',
    description: 'Latest credit scores per bureau, trend history, live card utilization, and credit-report factors.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { title: 'Credit profile', ...READ_ONLY },
  },
];

function toolResult(data, summary) {
  const dollars = toDollars(data);
  const text = summary ? `${summary}\n\n${JSON.stringify(dollars)}` : JSON.stringify(dollars);
  return { content: [{ type: 'text', text }], structuredContent: dollars };
}

function executeTool(name, args = {}, { db, environment, today }) {
  const pickAccounts = ({ account, group, cards_only: cardsOnly } = {}) => {
    let ids = resolveAccountIds(db, { group, scope: cardsOnly && !account && !group ? 'cards' : undefined });
    if (account != null && account !== '') {
      const all = accountsDetailed(db, environment);
      const q = String(account).trim().toLowerCase();
      const hits = all.filter(
        (a) =>
          String(a.id) === q ||
          a.mask === q ||
          (a.nickname ?? '').toLowerCase() === q ||
          a.display_name.toLowerCase().includes(q) ||
          (a.institution ?? '').toLowerCase().includes(q)
      );
      if (!hits.length) throw new Error(`No account matches "${account}". Call list_accounts or card_details to see names.`);
      const hitIds = hits.map((a) => a.id);
      ids = ids ? ids.filter((id) => hitIds.includes(id)) : hitIds;
    }
    return ids;
  };

  switch (name) {
    case 'show_dashboard': {
      const d = buildDashboard(db, environment, { manual: manualEntries, month: args.month, today });
      return { content: [{ type: 'text', text: dashboardMarkdown(d) }], structuredContent: toDollars(d) };
    }
    case 'list_accounts': {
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
      return toolResult({ accounts });
    }
    case 'spending_by_category': {
      let range;
      let usedMonth = null;
      if (args.from || args.to) range = { from: args.from, to: args.to };
      else {
        usedMonth = args.month ?? currentMonth(today);
        range = monthRange(usedMonth);
      }
      const detailed = Boolean(args.detailed);
      const categories = spendingByCategory(db, environment, { ...range, detailed });
      const out = {
        period: usedMonth ?? `${range.from ?? 'start'} to ${range.to ?? 'today'}`,
        ...range,
        total_spending_cents: categories.reduce((s, c) => s + c.spending_cents, 0),
        categories,
      };
      if (args.compare_previous && usedMonth) {
        const prev = shiftMonth(usedMonth, -1);
        const prevCats = spendingByCategory(db, environment, { ...monthRange(prev), detailed });
        out.previous = {
          period: prev,
          total_spending_cents: prevCats.reduce((s, c) => s + c.spending_cents, 0),
          categories: prevCats,
        };
      }
      return toolResult(out);
    }
    case 'search_transactions': {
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
      const summary = `${r.match_count} matching transactions: ${money(r.money_out_cents)} out, ${money(r.money_in_cents)} in. Showing ${r.returned}.`;
      return toolResult(r, summary);
    }
    case 'cash_flow':
      return toolResult({
        months: cashFlowByMonth(db, environment, {
          months: args.months ?? 6,
          endMonth: args.end_month ?? currentMonth(today),
        }),
      });
    case 'balance_history': {
      const hist = balanceHistoryDetailed(db, environment, {
        days: args.days ?? 90,
        accountId: args.account_id,
        manual: manualEntries,
        today,
      });
      return toolResult({
        starts_on: hist.starts_on,
        current_net_worth_cents: hist.current_net_worth_cents,
        events: hist.events,
        points: hist.points,
      });
    }
    case 'list_properties': {
      const properties = listProperties(db, environment, { today }).map((p) => ({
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
      return toolResult({ properties });
    }
    case 'net_worth_breakdown':
      return toolResult(netWorthBreakdown(db, environment, { manual: manualEntries, today }));
    case 'list_manual_entries': {
      const entries = manualEntries.listManualEntries(db, {
        type: args.type,
        counterparty: args.counterparty,
        openOnly: args.open_only,
        limit: 5000,
      });
      return toolResult({ installed: true, summary: manualEntries.manualEntriesSummary(db), entries });
    }
    case 'data_status':
      return toolResult(dataStatus(db, environment));
    case 'card_details': {
      const ids = pickAccounts({ ...args, cards_only: true });
      const o = overview(db, environment, { accountIds: ids, today });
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
      return toolResult({ totals: o.selection, cards, upcoming_payments: o.upcoming_payments, insights: o.insights });
    }
    case 'card_payoff_plan': {
      const ids = args.account || args.group ? pickAccounts({ account: args.account, group: args.group, cards_only: true }) : null;
      const plan = cardPayoffPlan(db, environment, {
        monthlyBudget: args.monthly_budget,
        extraDelta: args.extra_delta,
        aprOverrides: args.apr_overrides,
        accountIds: ids,
        today,
        startMonth: args.start_month,
      });
      let summary = plan.message || '';
      if (plan.status === 'ready') {
        const av = plan.plans.avalanche;
        const sb = plan.plans.snowball;
        summary =
          `At ${money(plan.monthly_budget_cents)}/month: highest interest first (avalanche) pays off in ${av.months} months (${av.debt_free_month}, ${money(av.total_interest_cents)} interest); ` +
          `smallest balance first (snowball) pays off in ${sb.months} months (${sb.debt_free_month}, ${money(sb.total_interest_cents)} interest). ${plan.disclaimer}`;
      }
      return toolResult(plan, summary);
    }
    case 'loan_payoff': {
      const { extra_monthly: extra, account, group } = args;
      const loans = loansOverview(db, environment, { extra, accountIds: account || group ? pickAccounts({ account, group }) : null, today });
      return toolResult(loans, loansSummary(loans));
    }
    case 'upcoming_payments': {
      const { from, to } = args;
      const u = upcomingPayments(db, environment, { from: from ?? (to && to < today ? to : today), to, today });
      return toolResult(u, upcomingSummary(u));
    }
    case 'interest_report': {
      const r = interestReport(db, environment, {
        from: args.from,
        to: args.to,
        accountIds: pickAccounts({ ...args, cards_only: false }),
        today,
      });
      return toolResult({
        ...r,
        by_card: r.by_card.map(({ series, ...c }) => ({ ...c, by_month: series })),
        charges: r.charges.slice(0, 200),
      });
    }
    case 'report': {
      const limit = args.limit ?? 50;
      const r = report(db, environment, {
        from: args.from,
        to: args.to,
        type: args.type,
        category: args.category,
        text: args.text,
        detailed: args.detailed,
        accountIds: pickAccounts({ account: args.account, group: args.group }),
        minAmountCents: dollarsToCents(args.min_amount),
        maxAmountCents: dollarsToCents(args.max_amount),
        limit: Math.max(limit, 1),
      });
      return toolResult({ ...r, transactions: limit ? r.transactions : [] });
    }
    case 'list_groups': {
      const names = new Map(accountsDetailed(db, environment).map((a) => [a.id, a.display_name]));
      return toolResult({
        groups: listGroups(db).map((g) => ({ ...g, accounts: g.account_ids.map((id) => names.get(id) ?? id) })),
      });
    }
    case 'credit_profile': {
      const profile = getCreditProfile(db, environment, { today });
      const latest = profile.latest_score;
      const util = profile.live.overall_utilization;
      const parts = [];
      if (latest) {
        parts.push(`Latest score: ${latest.score} (${latest.band}, ${latest.bureau_label} ${latest.model_label}, ${latest.as_of_date}).`);
      } else {
        parts.push('No credit scores recorded yet.');
      }
      parts.push(
        `Live card utilization: ${util == null ? 'n/a' : `${Math.round(util * 1000) / 10}%`} (${money(profile.live.total_revolving_debt_cents)} of ${money(profile.live.total_credit_limit_cents)} across ${profile.live.card_count} card${profile.live.card_count === 1 ? '' : 's'}).`
      );
      return toolResult(profile, parts.join(' '));
    }
    default:
      return null;
  }
}

function noFraming(res) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  // same-origin prevents browsers from sending Origin: null on the same-origin approval form POST
  // while still suppressing Referer on every cross-origin redirect back to AI apps.
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
}

const PAGE_STYLE = `body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:#f4f4f2;color:#0b0b0b;margin:0;padding:16px}
main{max-width:420px;margin:40px auto;background:#fff;border:1px solid #e3e2de;border-radius:12px;padding:24px}
h1{font-size:18px;margin:0 0 8px}p{margin:8px 0;color:#52514e}input{width:100%;box-sizing:border-box;font:inherit;padding:10px;border:1px solid #c9c8c3;border-radius:8px;margin:8px 0}
.row{display:flex;gap:8px;margin-top:8px}button{font:inherit;padding:10px 14px;border-radius:8px;border:1px solid #c9c8c3;background:#fff;cursor:pointer;flex:1}
button.primary{background:#2a78d6;color:#fff;border-color:#2a78d6}.err{color:#c4312f}code{background:#f0efec;padding:1px 4px;border-radius:4px}
@media (prefers-color-scheme:dark){body{background:#121211;color:#f0efec}main{background:#1a1a19;border-color:#2e2e2c}p{color:#c3c2b7}input,button{background:#121211;color:#f0efec;border-color:#3a3a37}code{background:#2e2e2c}}`;

function approvalPage({ id, client, redirectUri, error }) {
  const appName = client?.client_name || 'An app';
  let host = redirectUri;
  try {
    host = new URL(redirectUri).host;
  } catch {
    // Keep raw value.
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Allow access to your finances?</title><style>${PAGE_STYLE}</style></head><body><main>
<h1>Allow access to your finances?</h1>
<p><strong>${esc(appName)}</strong> (returning to <code>${esc(host)}</code>) wants read-only access to your finance dashboard.</p>
<p>Only continue if you just added this connector yourself.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/authorize/approve">
<input type="hidden" name="request_id" value="${esc(id)}">
<label for="p">Your dashboard password</label>
<input id="p" name="passphrase" type="password" autocomplete="current-password" autofocus>
<div class="row"><button name="decision" value="deny">Deny</button><button class="primary" name="decision" value="allow">Allow</button></div>
</form></main></body></html>`;
}

function messagePage(message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Finance dashboard</title><style>${PAGE_STYLE}</style></head><body><main><p>${esc(message)}</p></main></body></html>`;
}

function verifyPkceS256(verifier, challenge) {
  if (!verifier || !challenge) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  return secretsEqual(computed, challenge);
}

/**
 * Creates a pre-auth Express middleware handling `/mcp` and OAuth 2.1 endpoints
 * directly inside Cloudflare Workers.
 */
export function createCfMcpMiddleware({
  db,
  environment,
  isEnabled,
  getPublicUrl,
  verifyPassword,
  apiToken,
  getStaticTokens,
  rateLimiter,
  now = () => Date.now(),
  today,
}) {
  ensureMcpAuthTables(db);

  const nowSeconds = () => Math.floor(now() / 1000);

  function baseUrlOf(req) {
    const configured = getPublicUrl?.();
    if (configured) return configured.replace(/\/+$/, '');
    const proto = req.protocol === 'http' ? 'http' : 'https';
    const host = req.headers.host || 'localhost';
    return `${proto}://${host}`;
  }

  function cleanup() {
    const t = nowSeconds();
    db.prepare('DELETE FROM mcp_oauth_codes WHERE expires_at < ?').run(t);
    db.prepare('DELETE FROM mcp_oauth_tokens WHERE expires_at < ?').run(t);
    db.prepare('DELETE FROM mcp_oauth_pending WHERE expires_at < ?').run(t);
  }

  function issueTokens(clientId, scopes, resource) {
    cleanup();
    const access = randomToken();
    const refresh = randomToken();
    const ts = nowSeconds();
    const scopeText = (scopes ?? []).join(' ');
    const insert = db.prepare(
      "INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, scopes, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime(?, 'unixepoch'))"
    );
    insert.run(hashHex(access), 'access', clientId, scopeText, resource ?? null, ts + ACCESS_TOKEN_TTL_SECONDS, ts);
    insert.run(hashHex(refresh), 'refresh', clientId, scopeText, resource ?? null, ts + REFRESH_TOKEN_TTL_SECONDS, ts);
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh,
      ...(scopeText ? { scope: scopeText } : {}),
    };
  }

  function verifyBearer(req) {
    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (!m) return null;
    const token = m[1];
    if (apiToken && secretsEqual(token, apiToken)) {
      return { clientId: 'api-token' };
    }
    const staticTokens = getStaticTokens?.() ?? [];
    if (staticTokens.length > 0) {
      const candidateHash = hashHex(token);
      for (const t of staticTokens) {
        if (t?.hash && secretsEqual(candidateHash, t.hash)) {
          try {
            db.prepare(
              'INSERT INTO mcp_api_token_usage (token_id, last_used_at) VALUES (?, ?) ON CONFLICT(token_id) DO UPDATE SET last_used_at = excluded.last_used_at'
            ).run(t.id, new Date(now()).toISOString());
          } catch {
            // Usage tracking is informational only.
          }
          return { clientId: `static:${t.id}` };
        }
      }
    }
    const row = db
      .prepare("SELECT client_id, expires_at FROM mcp_oauth_tokens WHERE token_hash = ? AND kind = 'access'")
      .get(hashHex(token));
    if (!row || row.expires_at < nowSeconds()) return null;
    return { clientId: row.client_id };
  }

  async function readJsonBody(req) {
    if (req.body && typeof req.body === 'object') return req.body;
    const raw = req.rawRequest;
    if (!raw || !raw.body) return {};
    const text = await raw.text();
    if (!text.trim()) return {};
    return JSON.parse(text);
  }

  async function readFormOrJson(req) {
    const ct = (req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/x-www-form-urlencoded')) {
      const text = await req.rawRequest.text();
      const out = {};
      for (const [k, v] of new URLSearchParams(text).entries()) out[k] = v;
      return out;
    }
    return readJsonBody(req);
  }

  function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const id = msg.id ?? null;
    const params = msg.params ?? {};

    // Notifications (no id) require no response payload.
    if (msg.id === undefined) return null;

    try {
      switch (msg.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: params.protocolVersion || '2025-03-26',
              capabilities: {
                tools: { listChanged: false },
                resources: { listChanged: false },
              },
              serverInfo: {
                name: SERVER_NAME,
                title: 'Personal Finance Dashboard',
                version: SERVER_VERSION,
              },
              instructions: INSTRUCTIONS,
            },
          };
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
        case 'tools/call': {
          const toolName = params.name;
          const toolArgs = params.arguments ?? {};
          const res = executeTool(toolName, toolArgs, { db, environment: environment(), today });
          if (!res) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
          }
          return { jsonrpc: '2.0', id, result: res };
        }
        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              resources: [
                {
                  uri: DASHBOARD_UI_URI,
                  name: 'dashboard-ui',
                  title: 'Finance dashboard',
                  description: 'Visual dashboard shown by show_dashboard',
                  mimeType: RESOURCE_MIME_TYPE,
                },
              ],
            },
          };
        case 'resources/read':
          if (params.uri !== DASHBOARD_UI_URI) {
            return { jsonrpc: '2.0', id, error: { code: -32002, message: 'Resource not found' } };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [{ uri: DASHBOARD_UI_URI, mimeType: RESOURCE_MIME_TYPE, text: dashboardHtml() }],
            },
          };
        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Tool execution failed.' }],
        },
      };
    }
  }

  return async (req, res, next) => {
    if (!isMcpPath(req.path)) return next();
    res.setHeader('Cache-Control', 'no-store');

    if (!isEnabled()) {
      return res.status(403).json({ error: 'AI agent (MCP) access is turned off.' });
    }

    const base = baseUrlOf(req);
    const mcpUrl = `${base}/mcp`;

    try {
      // OAuth Protected Resource metadata
      if (
        (req.path === '/.well-known/oauth-protected-resource' ||
          req.path === '/.well-known/oauth-protected-resource/mcp') &&
        req.method === 'GET'
      ) {
        return res.json({
          resource: mcpUrl,
          authorization_servers: [base],
          bearer_methods_supported: ['header'],
          resource_name: 'Personal Finance Dashboard',
        });
      }

      // OAuth Authorization Server metadata
      if (req.path === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
        return res.json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          revocation_endpoint: `${base}/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      }

      // Dynamic client registration
      if (req.path === '/register' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
        const validUris =
          redirectUris.length > 0 &&
          redirectUris.every((u) => {
            if (typeof u !== 'string') return false;
            try {
              const parsed = new URL(u);
              return parsed.protocol === 'https:' || parsed.protocol === 'http:';
            } catch {
              return false;
            }
          });
        if (!validUris) {
          return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Provide valid redirect_uris.' });
        }
        const count = db.prepare('SELECT COUNT(*) FROM mcp_oauth_clients').pluck().get();
        if (count >= MAX_CLIENTS) {
          return res.status(400).json({ error: 'invalid_client_metadata', error_description: 'Too many registered apps.' });
        }
        const clientId = `pfd_${randomToken(12)}`;
        const record = {
          client_id: clientId,
          client_name: typeof body.client_name === 'string' ? body.client_name.slice(0, 120) : 'MCP App',
          redirect_uris: redirectUris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        };
        db.prepare('INSERT INTO mcp_oauth_clients (client_id, info_json) VALUES (?, ?)').run(
          clientId,
          JSON.stringify(record)
        );
        return res.status(201).json(record);
      }

      // OAuth Authorization Page
      if (req.path === '/authorize' && req.method === 'GET') {
        cleanup();
        noFraming(res);
        const { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge, code_challenge_method: method, state, scope, resource } = req.query;
        const row = clientId
          ? db.prepare('SELECT info_json FROM mcp_oauth_clients WHERE client_id = ?').get(clientId)
          : null;
        if (!row) return res.status(400).type('html').send(messagePage('Unknown AI app client.'));
        const client = JSON.parse(row.info_json);
        if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
          return res.status(400).type('html').send(messagePage('Invalid redirect address.'));
        }
        if (!codeChallenge || (method && method !== 'S256')) {
          return res.status(400).type('html').send(messagePage('PKCE S256 challenge is required.'));
        }
        const id = randomToken(24);
        const scopeText = scope ? String(scope).split(/\s+/).filter(Boolean).join(' ') : '';
        db.prepare(
          `INSERT INTO mcp_oauth_pending (request_hash, client_id, redirect_uri, code_challenge, state, scopes, resource, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          hashHex(id),
          clientId,
          redirectUri,
          codeChallenge,
          state ?? null,
          scopeText,
          resource ?? null,
          nowSeconds() + Math.floor(PENDING_TTL_MS / 1000)
        );
        return res.status(200).type('html').send(approvalPage({ id, client, redirectUri }));
      }

      // OAuth Approval Submission
      if (req.path === '/authorize/approve' && req.method === 'POST') {
        cleanup();
        noFraming(res);
        const rawFetchSite = req.headers['sec-fetch-site'];
        const fetchSite = typeof rawFetchSite === 'string' ? rawFetchSite.trim().toLowerCase() : '';
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return res.status(403).type('html').send(messagePage('Cross-site request blocked.'));
        }
        const rawOrigin = req.headers.origin;
        const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
        if (origin) {
          let okOrigin = false;
          if (origin.toLowerCase() === 'null') {
            // Browsers send Origin: null on same-origin form POSTs when a proxy forces Referrer-Policy: no-referrer.
            // Only permit Origin: null when Fetch Metadata proves the navigation is same-origin.
            okOrigin = fetchSite === 'same-origin';
          } else {
            try {
              const originUrl = new URL(origin);
              const expected = new URL(`${originUrl.protocol}//${req.headers.host || ''}`);
              let publicHost = null;
              try {
                publicHost = new URL(base).host.toLowerCase();
              } catch {
                publicHost = null;
              }
              const originHost = originUrl.host.toLowerCase();
              okOrigin =
                (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') &&
                (originHost === expected.host.toLowerCase() || (publicHost !== null && originHost === publicHost));
            } catch {
              okOrigin = false;
            }
          }
          if (!okOrigin) {
            return res.status(403).type('html').send(messagePage('Cross-site request blocked.'));
          }
        }
        const body = await readFormOrJson(req);
        const { request_id: id, passphrase, decision } = body ?? {};
        const reqHash = typeof id === 'string' && id ? hashHex(id) : null;
        const p = reqHash
          ? db.prepare('SELECT * FROM mcp_oauth_pending WHERE request_hash = ?').get(reqHash)
          : null;
        if (!p || p.expires_at < nowSeconds()) {
          if (reqHash) db.prepare('DELETE FROM mcp_oauth_pending WHERE request_hash = ?').run(reqHash);
          return res.status(400).type('html').send(messagePage('This sign-in link has expired. Go back to your AI app and connect again.'));
        }
        const back = new URL(p.redirect_uri);
        if (p.state !== null && p.state !== undefined) back.searchParams.set('state', p.state);
        if (decision === 'deny') {
          db.prepare('DELETE FROM mcp_oauth_pending WHERE request_hash = ?').run(reqHash);
          back.searchParams.set('error', 'access_denied');
          return res.redirect(302, back.href);
        }
        const attempt = rateLimiter.reserveAttempt(req.ip || 'unknown');
        if (!attempt.allowed) {
          return res.status(429).type('html').send(messagePage('Too many wrong passwords. Wait 15 minutes and try again.'));
        }
        const ok = await verifyPassword(String(passphrase ?? '').trim());
        if (!ok) {
          const clientRow = db.prepare('SELECT info_json FROM mcp_oauth_clients WHERE client_id = ?').get(p.client_id);
          return res
            .status(401)
            .type('html')
            .send(approvalPage({ id, client: clientRow ? JSON.parse(clientRow.info_json) : null, redirectUri: p.redirect_uri, error: 'Wrong password.' }));
        }
        attempt.release();
        const consumed = db.prepare('DELETE FROM mcp_oauth_pending WHERE request_hash = ?').run(reqHash).changes;
        if (!consumed) {
          return res.status(400).type('html').send(messagePage('This sign-in link has expired. Go back to your AI app and connect again.'));
        }
        const code = randomToken();
        db.prepare(
          `INSERT INTO mcp_oauth_codes (code_hash, client_id, code_challenge, redirect_uri, scopes, resource, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(hashHex(code), p.client_id, p.code_challenge, p.redirect_uri, p.scopes || '', p.resource ?? null, nowSeconds() + CODE_TTL_SECONDS);
        back.searchParams.set('code', code);
        return res.redirect(302, back.href);
      }

      // OAuth Token Exchange / Refresh
      if (req.path === '/token' && req.method === 'POST') {
        const body = await readFormOrJson(req);
        const grantType = body?.grant_type;
        if (grantType === 'authorization_code') {
          const { code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri } = body;
          const hash = hashHex(code || '');
          const row = db.prepare('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?').get(hash);
          db.prepare('DELETE FROM mcp_oauth_codes WHERE code_hash = ?').run(hash);
          if (!row || row.expires_at < nowSeconds() || (clientId && row.client_id !== clientId)) {
            return res.status(400).json({ error: 'invalid_grant' });
          }
          if (redirectUri && redirectUri !== row.redirect_uri) {
            return res.status(400).json({ error: 'invalid_grant' });
          }
          if (!verifyPkceS256(verifier, row.code_challenge)) {
            return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed.' });
          }
          return res.json(issueTokens(row.client_id, row.scopes ? row.scopes.split(' ') : [], row.resource));
        }
        if (grantType === 'refresh_token') {
          const { refresh_token: rt, client_id: clientId } = body;
          const hash = hashHex(rt || '');
          const row = db
            .prepare("SELECT * FROM mcp_oauth_tokens WHERE token_hash = ? AND kind = 'refresh'")
            .get(hash);
          if (!row || row.expires_at < nowSeconds() || (clientId && row.client_id !== clientId)) {
            return res.status(400).json({ error: 'invalid_grant' });
          }
          db.prepare('DELETE FROM mcp_oauth_tokens WHERE token_hash = ?').run(hash);
          return res.json(issueTokens(row.client_id, row.scopes ? row.scopes.split(' ') : [], row.resource));
        }
        return res.status(400).json({ error: 'unsupported_grant_type' });
      }

      // OAuth Token Revocation
      if (req.path === '/revoke' && req.method === 'POST') {
        const body = await readFormOrJson(req);
        if (body?.token) {
          db.prepare('DELETE FROM mcp_oauth_tokens WHERE token_hash = ?').run(hashHex(body.token));
        }
        return res.status(200).json({});
      }

      // `/mcp` endpoint (requires Bearer token)
      if (req.path === '/mcp') {
        const auth = verifyBearer(req);
        if (!auth) {
          res.setHeader(
            'WWW-Authenticate',
            `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
          );
          return res.status(401).json({ error: 'unauthorized', error_description: 'Valid Bearer token required.' });
        }
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
        }

        let payload;
        try {
          payload = await readJsonBody(req);
        } catch {
          return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }

        if (Array.isArray(payload)) {
          const replies = payload.map(handleJsonRpc).filter(Boolean);
          if (!replies.length) return res.status(202).end();
          return res.json(replies);
        }
        const reply = handleJsonRpc(payload);
        if (!reply) return res.status(202).end();
        return res.json(reply);
      }

      return res.status(405).json({ error: 'Method not allowed.' });
    } catch (err) {
      console.error('[cf-mcp]', err instanceof Error ? err.name : 'Error');
      return res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  };
}

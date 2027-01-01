/**
 * The AI tools, defined once. The Node server (server.js) and the Cloudflare
 * Worker (cloudflare/mcp-handler.js) both serve this list through core.js, and
 * the dashboard's settings page shows its labels and summaries.
 *
 * Every tool here is read-only; the ones that suggest changes are in
 * suggest-tools.js. To add one, add an entry; see docs/MCP.md,
 * "Adding a tool". `run` returns:
 *   data     the answer, with money as integer `*_cents`
 *   basis    the dates and accounts behind it; see basis.js
 *   summary  optional one-line answer
 * core.js turns cents into dollars and cleans and labels all outside text, so
 * a tool never has to.
 *
 * Nothing in this file may import Node-only modules: it also runs in Workers.
 */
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
import { displayName, listGroups } from '../services/accountSettings.js';
import { accountOwners } from '../services/people.js';
import { REPORT_TYPES, accountsDetailed, interestReport, netWorthByPerson, overview, report } from '../services/reports.js';
import { cardPayoffPlan } from '../services/payoff.js';
import { loansOverview } from '../services/loans.js';
import { investmentsOverview } from '../services/investments.js';
import { getCreditProfile } from '../services/creditProfile.js';
import { okUntilPayday } from '../services/payday.js';
import { budgetOverview } from '../services/budget.js';
import { moneyBriefing } from '../services/briefing.js';
import { quoteUntrusted } from './untrusted.js';
import { goalsOverview } from '../services/goals.js';
import { upcomingPayments } from '../services/upcoming.js';
import { briefingText, budgetSummary, dashboardMarkdown, dollarsToCents, goalsSummary, investmentsSummary, loansSummary, money, paydaySummary, upcomingSummary } from './format.js';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('A month, like 2026-11');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const accountInput = {
  account: z.string().max(80).optional().describe('One account: its nickname, last 4 digits, bank name or id'),
  group: z.string().max(60).optional().describe('One of your account groups, by name'),
  person: z.string().max(60).optional().describe('Only accounts labelled as belonging to this person, by name; "shared" for joint accounts, "none" for accounts with no label'),
};

export const TOOLS = [
  // --- The dashboard (with a visual version for agents that support MCP Apps)
  {
    name: 'show_dashboard',
    label: 'Dashboard overview',
    summary: 'Net worth, cash, debt, monthly spending vs last month, categories, 6-month cash flow, and recent transactions.',
    title: 'Show finance dashboard',
    description:
      'The big picture: net worth, cash, debt (cards, loans, money owed to people), this month\'s income and spending vs last month, top spending categories, 6-month cash flow, accounts, recent transactions and any connection problems. Shows a visual dashboard where supported.',
    ui: true,
    input: { month: month.optional().describe('Month to focus on, like 2026-10. Defaults to this month.') },
    run: ({ db, environment, manual, today }, { month: m }) => ({
      data: buildDashboard(db, environment, { manual, month: m, today }),
      markdown: dashboardMarkdown,
      basis: { month: m ?? currentMonth(today) },
    }),
  },

  // --- Questions
  {
    name: 'list_accounts',
    label: 'Accounts & balances',
    summary: 'Every linked or file-imported account, its latest balance and credit limit, and who it belongs to.',
    title: 'List accounts',
    description:
      'Every account with its latest balance and group (cash, investments, real_estate, other_assets, credit_cards, loans). Credit card and loan balances are amounts owed. If the owner labels accounts by person, belongs_to says whose each one is ("Shared" for joint accounts, null for no label) and by_person gives each person\'s share of net worth.',
    input: {},
    run: ({ db, environment }) => {
      const owners = accountOwners(db);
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
        belongs_to: owners.get(a.id)?.name ?? null,
        balance_cents: a.current_cents,
        available_cents: a.available_cents,
        credit_limit_cents: a.credit_limit_cents,
        balance_date: a.balance_date,
      }));
      const byPerson = netWorthByPerson(db, accountsDetailed(db, environment)).map(({ key, ...p }) => p);
      return { data: { accounts, ...(byPerson.length ? { by_person: byPerson } : {}) }, basis: {} };
    },
  },

  {
    name: 'spending_by_category',
    label: 'Spending by category',
    summary: 'Category totals for a month or date range, with optional sub-categories and prior-month comparison.',
    title: 'Spending by category',
    description:
      'Total spending per category for a month or date range, biggest first, optionally compared with the previous period. Use detailed=true to drill down (e.g. FOOD_AND_DRINK into restaurants, groceries, coffee).',
    input: {
      month: month.optional().describe('Month, like 2026-10. Defaults to this month unless from/to are given.'),
      from: date.optional().describe('Start date (inclusive), like 2026-09-01'),
      to: date.optional().describe('End date (inclusive)'),
      detailed: z.boolean().optional().describe('Use detailed sub-categories instead of the main ones'),
      compare_previous: z.boolean().optional().describe('Also return the previous month (only with month)'),
    },
    run: ({ db, environment, today }, { month: m, from, to, detailed = false, compare_previous: compare = false }) => {
      let range;
      let usedMonth = null;
      if (from || to) range = { from, to };
      else {
        usedMonth = m ?? currentMonth(today);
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
      return { data: out, basis: { ...range, period: true } };
    },
  },

  {
    name: 'search_transactions',
    label: 'Search transactions',
    summary: 'Find transactions by date, account, category, merchant/description, amount, or direction.',
    title: 'Search transactions',
    description:
      'Find transactions by date range, account, category, merchant/description text, amount, or direction. Returns totals for all matches plus the newest matches. Positive amounts are money in, negative are money out.',
    input: {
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
    run: ({ db, environment }, args) => {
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
      return {
        data: r,
        summary,
        basis: { from: args.from, to: args.to, period: true, accountIds: args.account_id != null ? [args.account_id] : null },
      };
    },
  },

  {
    name: 'cash_flow',
    label: 'Monthly cash flow',
    summary: 'Income, spending, and net cash flow across recent months.',
    title: 'Monthly cash flow',
    description: 'Income, spending and net (income minus spending) for each recent month, oldest first.',
    input: {
      months: z.number().int().min(1).max(36).optional().describe('How many months (default 6)'),
      end_month: month.optional().describe('Last month to include (default this month)'),
    },
    run: ({ db, environment, today }, { months = 6, end_month: endMonth }) => {
      const flow = cashFlowByMonth(db, environment, { months, endMonth: endMonth ?? currentMonth(today) });
      return {
        data: { months: flow },
        basis: { from: monthRange(flow[0].month).from, to: monthRange(flow[flow.length - 1].month).to },
      };
    },
  },

  {
    name: 'balance_history',
    label: 'Balance history',
    summary: 'Daily cash, assets, debt, and net worth over time from saved snapshots.',
    title: 'Balance history',
    description:
      'Daily cash, investments, real estate, assets, debt and net worth over time (from saved daily balances; history starts when each account was first synced). Flags newly added accounts as events. Optionally for one account.',
    input: {
      days: z.union([z.number().int().min(2).max(3650), z.literal('all')]).optional().describe('How many days back (default 90), or "all"'),
      account_id: z.number().int().optional().describe('Only this account (from list_accounts)'),
    },
    run: ({ db, environment, manual, today }, { days = 90, account_id: accountId }) => {
      const hist = balanceHistoryDetailed(db, environment, {
        days,
        accountId,
        manual,
        today,
      });
      return {
        data: {
          starts_on: hist.starts_on,
          current_net_worth_cents: hist.current_net_worth_cents,
          events: hist.events,
          points: hist.points,
        },
        basis: {
          from: hist.points[0]?.date,
          to: hist.points[hist.points.length - 1]?.date,
          period: true,
          accountIds: accountId != null ? [accountId] : null,
        },
      };
    },
  },

  {
    name: 'list_properties',
    label: 'Real estate & homes',
    summary: 'Properties you track, estimated values, multi-source valuations, linked mortgage balance, and home equity.',
    title: 'Real estate properties',
    description:
      'Every linked home or property with address, attributes, Best Estimate value, low-high range, valuation sources, comparable sales summary, linked mortgage balance, and home equity.',
    input: {},
    run: ({ db, environment, today }) => {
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
      return { data: { properties }, basis: { accountIds: properties.map((p) => p.id) } };
    },
  },

  {
    name: 'net_worth_breakdown',
    label: 'Net worth breakdown',
    summary: 'Exact asset and debt totals by bucket (cash, investments, real estate, cards, loans, owed to people) without double-counting.',
    title: 'Net worth breakdown',
    description:
      'Exact balance-sheet breakdown matching the dashboard: cash, investments, real estate, other assets, credit cards, loans, owed to people, total assets, total debt, net worth, home equity summary, and history start date.',
    input: {},
    run: ({ db, environment, manual, today }) => ({
      data: netWorthBreakdown(db, environment, { manual, today }),
      basis: {},
    }),
  },

  {
    name: 'list_manual_entries',
    label: 'Loans & gifts',
    summary: 'Loans and gifts you entered by hand, including balances still owed.',
    title: 'Loans and gifts',
    description:
      'Money other people paid on your behalf or gave you outside your accounts, entered by hand: loans (to be repaid, with amount still owed) and gifts (not repaid).',
    input: {
      type: z.enum(['loan', 'gift']).optional(),
      counterparty: z.string().max(100).optional().describe('Who paid or gave it'),
      open_only: z.boolean().optional().describe('Only loans not fully repaid'),
    },
    run: ({ db, manual }, { type, counterparty, open_only: openOnly }) => {
      const basis = { accountIds: [], note: 'loans and gifts typed in by hand' };
      if (!manual) return { data: { installed: false, message: 'Manual entries are not installed yet.' }, basis };
      const entries = manual.listManualEntries(db, { type, counterparty, openOnly, limit: 5000 });
      return { data: { installed: true, summary: manual.manualEntriesSummary(db), entries }, basis };
    },
  },

  {
    name: 'data_status',
    label: 'Sync & bank status',
    summary: 'When data was last synced and which bank connections need attention.',
    title: 'Data status',
    description:
      'When data was last synced, which bank connections are working or need a fresh login, and the date range of transactions on file.',
    input: {},
    run: ({ db, environment }) => ({ data: dataStatus(db, environment), basis: {} }),
  },

  // --- Cards, groups, interest and flexible reports --------------------------

  {
    name: 'card_details',
    label: 'Credit card details',
    summary: 'Balance, credit limit usage, APR, statement balance, minimum payment, due date, and interest per card.',
    title: 'Credit card details',
    description:
      'Every credit card (or one card / a group): nickname, bank, balance, credit limit, share of the limit used, APR(s), last statement balance, minimum payment, next due date, interest charged this month and over the last 12 months, and spending this month.',
    input: { ...accountInput },
    run: ({ db, environment, today, pickAccounts }, args) => {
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
      return {
        data: { totals: o.selection, cards, upcoming_payments: o.upcoming_payments, insights: o.insights },
        basis: { accountIds: cards.map((c) => c.id) },
      };
    },
  },

  {
    name: 'card_payoff_plan',
    label: 'Card payoff plan',
    summary: 'How long your cards take to pay off at a monthly amount, by highest interest first, smallest balance first, or minimums only.',
    title: 'Credit card payoff plan',
    description:
      'Calculates credit card payoff timelines for a monthly payment using highest-interest-first (avalanche) and smallest-balance-first (snowball) orders compared against minimums only, plus an optional +$50/month comparison. Uses bank APRs and accepts typed APR overrides for cards missing one. Arithmetic estimate only, not financial advice.',
    input: {
      monthly_budget: z.number().nonnegative().optional().describe('Monthly amount in dollars to put toward credit cards (defaults to combined minimums + $100)'),
      extra_delta: z.number().nonnegative().optional().describe('Extra monthly dollars to compare ("what if I add $X more", default 50)'),
      apr_overrides: z.record(z.string(), z.number().min(0).max(100)).optional().describe('Optional typed APR percentages keyed by card account id, for cards missing a bank APR'),
      ...accountInput,
      start_month: month.optional().describe('Starting month, like 2026-11 (defaults to this month)'),
    },
    run: ({ db, environment, today, pickAccounts }, { monthly_budget: monthlyBudget, extra_delta: extraDelta, apr_overrides: aprOverrides, account, group, person, start_month: startMonth }) => {
      const ids = account || group || person ? pickAccounts({ account, group, person, cards_only: true }) : null;
      const plan = cardPayoffPlan(db, environment, {
        monthlyBudget,
        extraDelta,
        aprOverrides,
        accountIds: ids,
        today,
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
      return { data: plan, summary, basis: { accountIds: plan.cards.map((c) => c.id) } };
    },
  },

  {
    name: 'loan_payoff',
    label: 'Loan payoff',
    summary: 'When each mortgage, car loan or student loan is paid off, the interest left, and what paying extra saves.',
    title: 'Loan payoff',
    description:
      'When each mortgage, car loan, student loan or other loan account is paid off, the interest still to pay, how the next payment splits into interest, principal and taxes and insurance, and what paying extra each month saves. Not for credit cards (card_payoff_plan) or money owed to people (list_manual_entries). Estimate only, not financial advice.',
    input: {
      extra_monthly: z.number().nonnegative().optional().describe('Extra dollars a month to compare (default 100)'),
      ...accountInput,
    },
    run: ({ db, environment, today, pickAccounts }, { extra_monthly: extra, account, group, person }) => {
      const o = loansOverview(db, environment, { extra, accountIds: pickAccounts({ account, group, person }), today });
      return { data: o, summary: loansSummary(o), basis: { accountIds: o.loans.map((l) => l.id) } };
    },
  },
  {
    name: 'investments',
    label: 'Investments',
    summary: 'What each investment account holds, the mix, gains since purchase and yearly fund fees.',
    title: 'Investments',
    description:
      'What each investment and retirement account holds: shares, price and the day it is from, value, what was paid and the gain. Also the mix by kind (stock funds, single companies, bonds, cash), yearly fund fees, and any single company that is a large part. Prices are the last ones saved, not live. Describe, do not advise on buying or selling.',
    input: accountInput,
    run: ({ db, environment, today, pickAccounts }, { account, group, person }) => {
      const { kinds, ...o } = investmentsOverview(db, environment, { accountIds: pickAccounts({ account, group, person }), today });
      return { data: o, summary: investmentsSummary(o), basis: { accountIds: o.accounts.map((a) => a.id) } };
    },
  },
  {
    name: 'upcoming_payments',
    label: 'Upcoming payments',
    summary: 'What is due and when: card due dates, repeating bills and subscriptions, expected paychecks, and payments you added.',
    title: 'Upcoming payments',
    description:
      'What is due and when: card due dates, bills, subscriptions, loan payments and paychecks expected between two dates (default: the next 30 days), what was already paid, and the list of regular bills with their monthly cost.',
    input: {
      from: date.optional().describe('First day, YYYY-MM-DD (default: today)'),
      to: date.optional().describe('Last day, YYYY-MM-DD (default: 30 days in all)'),
    },
    run: ({ db, environment, today }, { from, to }) => {
      const u = upcomingPayments(db, environment, { from: from ?? (to && to < today ? to : today), to, today });
      // `key` is the calendar page's own handle, made from bank text.
      const withoutKey = (list) => list.map(({ key, ...rest }) => rest);
      return {
        data: { ...u, items: withoutKey(u.items), recurring: withoutKey(u.recurring), hidden: withoutKey(u.hidden) },
        summary: upcomingSummary(u),
        basis: {
          from: u.from,
          to: u.to,
          forecast: true,
          accountIds: accountsDetailed(db, environment).filter((a) => ['depository', 'credit'].includes(a.type)).map((a) => a.id),
        },
      };
    },
  },

  {
    name: 'ok_until_payday',
    label: 'OK until payday',
    summary: 'About how much is free to spend before payday, the next 30 days of your bank balance, and whether a purchase fits.',
    title: 'OK until payday',
    description:
      'How much is free to spend before the next payday, as a range: money in the everyday accounts minus bills due and usual everyday spending. Also the expected balance for each of the next 30 days, and whether a purchase of a given amount fits. Give the answer as an estimated range, and say what it leaves out.',
    input: {
      amount: z.number().positive().max(1e9).optional().describe('A purchase to check, in dollars ("Can I afford this?")'),
    },
    run: ({ db, environment, today }, { amount }) => {
      const { state, ...p } = okUntilPayday(db, environment, { today, amountCents: dollarsToCents(amount) });
      // `key` and `scheduled_id` are the page's own handles.
      const plain = (list) => list?.map(({ key, scheduled_id: id, ...rest }) => rest);
      return {
        data: { status: state, ...p, bills: plain(p.bills), entries: plain(p.entries), other_income: plain(p.other_income), late_income: plain(p.late_income) },
        summary: paydaySummary({ state, ...p }),
        basis: { accountIds: p.accounts.filter((a) => a.counted).map((a) => a.id) },
      };
    },
  },

  {
    name: 'budget',
    label: 'Budget',
    summary: 'Your monthly budget per category against what was spent, and which are running ahead or over.',
    title: 'Monthly budget',
    description:
      'The monthly budget the owner set per category, against spending in one month (default: this month): spent, left, what is usual by today, and a status of on_pace, ahead (on course to go over) or over; within or over for a month that has ended. Also spending outside the budget, how earlier months ended, and suggested amounts from the last full months. If is_set is false there is no budget for that month.',
    input: { month: month.optional().describe('Month, like 2026-10. Defaults to this month.') },
    run: ({ db, environment, today }, { month: m }) => {
      const { usual, ...b } = budgetOverview(db, environment, { month: m, today });
      return { data: b, summary: budgetSummary(b), basis: monthRange(b.month) };
    },
  },

  {
    name: 'weekly_briefing',
    label: 'Weekly briefing',
    summary: 'What changed in the last 7 days, what is due in the next 7, and one suggested step.',
    title: 'Weekly money briefing',
    description:
      'The weekly briefing the dashboard shows: what changed in the last 7 full days (spending split into regular bills and the rest, compared with a usual week, plus income, interest, price rises, net worth and budget), what is due in the next 7 days, how much is free until payday, and one suggested step. Fixed rules write it. Use it for "how was my week", "read me my briefing" or a scheduled weekly summary, and keep to its figures.',
    input: {},
    run: ({ db, environment, manual, today }) => {
      const b = moneyBriefing(db, environment, { today, manual, name: quoteUntrusted });
      // The sentences are in the text part. The figures behind them are the data.
      const { state, changes, due, free, step, ...facts } = b;
      const { title, detail, ...dueFacts } = due ?? {};
      return {
        data: {
          status: state, ...facts,
          other_changes: changes.filter((c) => ['category', 'price_rise', 'budget'].includes(c.kind)).map(({ title: t, detail: d, hash, tone, ...rest }) => rest),
          due: due && dueFacts,
          free_to_spend: free && (({ text, ...rest }) => rest)(free),
          suggested_step: step && { kind: step.kind },
        },
        summary: briefingText(b),
        basis: { from: b.from, to: b.to },
      };
    },
  },

  {
    name: 'goals_and_cushion',
    label: 'Goals and cushion',
    summary: 'How many months your savings could cover, and how each savings goal is going, with a weekly amount.',
    title: 'Savings goals and cushion',
    description:
      'How many months of usual spending the owner could cover from cash (the cushion: money in bank accounts minus what is set aside for goals), also counting only basics such as housing, groceries and loan payments. And each savings goal: saved, target, date, a status of on_track, behind, late (its date has come), reached, no_date or no_balance, and a suggested weekly amount. Goals with a date need that amount; the others share half of what is usually left over. Credit card debt is given as cards_owed and not taken off.',
    input: {},
    run: ({ db, environment, today }) => {
      const { can_follow: _pageOnly, cushion: { state, ...cushion }, ...o } = goalsOverview(db, environment, { today });
      const accountIds = [...cushion.accounts.filter((a) => a.counted).map((a) => a.id), ...o.goals.map((g) => g.account_id).filter(Boolean)];
      return { data: { ...o, cushion: { status: state, ...cushion } }, summary: goalsSummary({ ...o, cushion: { state, ...cushion } }), basis: { accountIds } };
    },
  },

  {
    name: 'interest_report',
    label: 'Interest & fees',
    summary: 'Interest and bank fees over time, per card and per month, with yearly pace.',
    title: 'Interest and fees',
    description:
      'Card interest and bank fees between two dates (default: the last 12 months): totals, average per month, the yearly pace at the last 3 months\' rate, per card (with APR when known) and per month, and every charge.',
    input: {
      from: date.optional().describe('First day, YYYY-MM-DD'),
      to: date.optional().describe('Last day, YYYY-MM-DD'),
      ...accountInput,
    },
    run: ({ db, environment, today, pickAccounts }, { from, to, ...args }) => {
      const accountIds = pickAccounts(args);
      const r = interestReport(db, environment, { from, to, accountIds, today });
      return {
        data: { ...r, by_card: r.by_card.map(({ series, ...c }) => ({ ...c, by_month: series })), charges: r.charges.slice(0, 200) },
        basis: { from: r.from, to: r.to, accountIds },
      };
    },
  },

  {
    name: 'report',
    label: 'Custom reports',
    summary: 'Filtered totals, category/account/month breakdowns, top merchants, and matching transactions.',
    title: 'Custom report',
    description:
      'A report for any date range and filter: totals (spending, income, net, interest, fees, transfers), breakdowns by category, account and month, top merchants, and matching transactions. Use for questions like "spending on my business cards in Q3" or "all fees last year".',
    input: {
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
    run: ({ db, environment, pickAccounts }, { from, to, account, group, person, type, category, text, min_amount: min, max_amount: max, detailed, limit = 50 }) => {
      const accountIds = pickAccounts({ account, group, person });
      const r = report(db, environment, {
        from, to, type, category, text, detailed,
        accountIds,
        minAmountCents: dollarsToCents(min),
        maxAmountCents: dollarsToCents(max),
        limit: Math.max(limit, 1),
      });
      return { data: { ...r, transactions: limit ? r.transactions : [] }, basis: { from, to, period: true, accountIds } };
    },
  },

  {
    name: 'list_groups',
    label: 'Account groups',
    summary: 'Your custom account groups and which accounts belong to each.',
    title: 'Account groups',
    description: 'Your groups of accounts (e.g. "Business cards") and which accounts are in each.',
    input: {},
    run: ({ db, environment }) => {
      const names = new Map(accountsDetailed(db, environment).map((a) => [a.id, a.display_name]));
      const groups = listGroups(db).map((g) => ({ ...g, accounts: g.account_ids.map((id) => names.get(id) ?? id) }));
      return { data: { groups }, basis: { accountIds: groups.flatMap((g) => g.account_ids) } };
    },
  },

  {
    name: 'credit_profile',
    label: 'Credit score & profile',
    summary: 'Latest credit scores per bureau, score trend, live card utilization and due dates, and recorded credit-report factors.',
    title: 'Credit profile',
    description:
      'Latest credit score per bureau with score band and change, full score trend history, live credit card utilization/limits/balances/upcoming due dates, and recorded credit-report factors.',
    input: {},
    run: ({ db, environment, today }) => {
      const profile = getCreditProfile(db, environment, { today });
      const latest = profile.latest_score;
      const util = profile.live.overall_utilization;
      const parts = [];
      if (latest) parts.push(`Latest score: ${latest.score} (${latest.band}, ${latest.bureau_label} ${latest.model_label}, ${latest.as_of_date}).`);
      else parts.push('No credit scores recorded yet.');
      parts.push(
        `Live card utilization: ${util == null ? 'n/a' : `${Math.round(util * 1000) / 10}%`} (${money(profile.live.total_revolving_debt_cents)} of ${money(profile.live.total_credit_limit_cents)} across ${profile.live.card_count} card${profile.live.card_count === 1 ? '' : 's'}).`
      );
      return { data: profile, summary: parts.join(' '), basis: { accountIds: profile.live.cards.map((c) => c.id) } };
    },
  },
];

/**
 * The weekly money briefing: what changed in the last 7 days, what is due in
 * the next 7, and one suggested step.
 *
 * Fixed rules pick and word everything, so it works without AI. The Briefing
 * page, its Overview panel and the `weekly_briefing` AI tool all use it, so
 * they always say the same thing. Nothing is saved: it is worked out each time.
 *
 * Spending is split into regular bills and everything else, because a week
 * with rent in it says nothing about how someone is spending. Only the rest is
 * compared with a usual week.
 *
 * Plain SQL and no Node imports, so it runs on every runtime. Amounts are
 * integer cents.
 */
import {
  CORRECTED_TRANSACTIONS, IS_FEE, IS_INCOME, IS_INTEREST, IS_SPENDING, IS_TRANSFER, VISIBLE_SQL,
  addDays, assertDate, categoryLabel, spendingCategorySql,
} from './classification.js';
import { needsAttention } from './attention.js';
import { budgetOverview, hasBudget } from './budget.js';
import { toCheck } from './corrections.js';
import { formatMoney, inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
import { balanceHistoryDetailed } from './dashboard.js';
import { okUntilPayday } from './payday.js';
import { accountsDetailed } from './reports.js';
import { localDate } from './sync.js';
import { daysBetween, upcomingPayments } from './upcoming.js';

const WEEK = 7;
const USUAL_WEEKS = 8; // a usual week is learned from these
const MIN_USUAL_WEEKS = 4;
const OVERDUE_DAYS = 120;
const UNUSED_DAYS = 60; // an account with nothing newer than this is not "behind"
const FILE_LAG_DAYS = 2; // bank files are often a day or two short
const MIN_CATEGORY_EXTRA = 50_00;
const MIN_TO_CHECK = 3;

const shortDate = (date) =>
  new Date(`${date}T12:00:00Z`).toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const weekday = (date) =>
  new Date(`${date}T12:00:00Z`).toLocaleString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
const sum = (list, value = (x) => x.cents) => list.reduce((s, x) => s + value(x), 0);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const listText = (names) => new Intl.ListFormat('en-US').format(names);
/** "About $140", never "about $137.42". */
const rounded = (cents) => {
  const step = Math.abs(cents) < 100_00 ? 5_00 : Math.abs(cents) < 1000_00 ? 10_00 : 50_00;
  return Math.round(cents / step) * step;
};
const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};
/** "INTEREST PAYMENT" reads better as "Interest Payment". Names with any small letters are left alone. */
const tidyName = (s) => (/\p{Ll}/u.test(s) ? s : s.toLowerCase().replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase()));
/** Names with the biggest total first. */
function byName(rows) {
  const totals = new Map();
  for (const r of rows) totals.set(r.name, (totals.get(r.name) ?? 0) + r.cents);
  return [...totals].map(([name, cents]) => ({ name, cents })).sort((a, b) => b.cents - a.cents);
}

/** Income and spending, with the same meaning as in Reports. Spending is positive, refunds negative. */
function loadRows(db, environment, { currency, from, to }) {
  return db
    .prepare(
      `SELECT t.id, t.date, t.amount_cents, COALESCE(t.merchant_name, t.description) AS name, ${spendingCategorySql()} AS category,
              ${IS_SPENDING} AS is_spending, (${IS_INTEREST} OR ${IS_FEE}) AS is_charge
         FROM ${CORRECTED_TRANSACTIONS} t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${VISIBLE_SQL} AND a.currency = @currency AND t.date >= @from AND t.date <= @to
          AND (${IS_SPENDING} OR (${IS_INCOME} AND NOT ${IS_TRANSFER}))`
    )
    .all({ environment, currency, from, to })
    .map((t) => ({ ...t, name: tidyName(t.name ?? ''), cents: t.is_spending ? -t.amount_cents : t.amount_cents }));
}

/** Accounts in use whose transactions do not reach the end of the week. */
function accountsBehind(db, accounts, { to, today }) {
  const newest = new Map(
    db.prepare('SELECT account_id, MAX(date) AS date FROM transactions WHERE date <= ? GROUP BY account_id').all(today).map((r) => [r.account_id, r.date])
  );
  const synced = new Map(
    db.prepare('SELECT id, last_synced_at FROM connections').all().map((c) => [c.id, c.last_synced_at?.slice(0, 10) ?? ''])
  );
  const used = accounts.filter((a) => ['depository', 'credit'].includes(a.type) && newest.has(a.id) && !(a.subtype === 'cash' && a.balance_cents == null));
  const behind = [];
  for (const a of used) {
    const linked = a.connection_id != null;
    const reach = linked
      ? synced.get(a.connection_id) ?? ''
      : [newest.get(a.id), a.balance_date ?? ''].sort()[1];
    if (linked ? reach >= to : reach >= addDays(to, -FILE_LAG_DAYS)) continue;
    if (!linked && daysBetween(reach, today) > UNUSED_DAYS && used.length > 1) continue;
    behind.push({ name: a.display_name, through: reach || newest.get(a.id), is_linked: linked });
  }
  return { behind, all: used.length > 0 && behind.length === used.length };
}

// What to do about each kind of alert. The alert itself says what is going on.
const TIPS = {
  bill_due: 'Pay it, or check that it is set to pay by itself.',
  low_balance: 'Move some money in, or hold off on spending from it.',
  bank: 'Do this first, so the rest of your figures are right.',
  price_rise: 'Check that it is still worth it to you.',
  budget: 'Pick one thing to hold off on, or change the amount.',
  goal: 'Open your goals to plan what comes next.',
  card_limit: 'Pay some of it down before using it again.',
  large_charge: 'Check that you know what this was.',
  suggestion: 'Approve it or dismiss it.',
  backup: 'Fix it, so you have a recent copy of your data.',
  bank_files: 'Review them to bring your figures up to date.',
};

/** The one thing most worth doing, or null when nothing is. */
function chooseStep(db, environment, { alerts, payday, reach, interest, today, name }) {
  const link = (label, hash) => ({ kind: 'link', label, hash });
  const fromAlert = (a) => a && { kind: a.kind, title: name(a.title), detail: name(a.detail), tip: TIPS[a.kind] ?? '', action: a.action };
  const pressing = alerts.find((a) => a.level !== 'info');
  if (pressing) return fromAlert(pressing);
  if (payday.warning) {
    return {
      kind: 'payday', title: `Your money ${payday.warning.level === 'likely' ? 'is on course to run' : 'could run'} low on ${weekday(payday.warning.date)}`,
      detail: 'After the bills and the usual spending before then.', tip: 'See what can wait until after you are paid.', action: link('See the next 30 days', '#/payday'),
    };
  }
  if (reach.behind.length) {
    const linked = reach.behind.some((a) => a.is_linked);
    return {
      kind: 'update', title: 'Bring your transactions up to date', detail: `${listText(reach.behind.slice(0, 3).map((a) => name(a.name)))} ${reach.behind.length === 1 ? 'is' : 'are'} missing days from this week.`,
      tip: linked ? 'A sync takes a few seconds.' : 'Download a newer file from your bank and add it.',
      action: linked ? { kind: 'sync', label: 'Sync now' } : link('Import a file', '#/import'),
    };
  }
  if (alerts.length) return fromAlert(alerts[0]);
  const { total_transactions: unsure } = toCheck(db, environment, { today, limit: 0 });
  if (unsure >= MIN_TO_CHECK) {
    return {
      kind: 'to_check', title: `Sort ${unsure} transactions`, detail: 'They have no category yet, or one the bank was unsure about.',
      tip: 'It takes a minute and makes every total more exact.', action: link('Sort them', '#/categories'),
    };
  }
  if (interest > 0) {
    return {
      kind: 'interest', title: 'See what paying a little more saves', detail: 'You paid card interest this week.',
      tip: 'The payoff plan shows the date and the interest for any amount.', action: link('Payoff plan', '#/cards'),
    };
  }
  if (!hasBudget(db) && budgetOverview(db, environment, { today }).suggestions?.items.length) {
    return {
      kind: 'start_budget', title: 'Set a simple budget', detail: 'The amounts are already filled in from what you usually spend.',
      tip: 'One press to start, and you can change any of them.', action: link('See the amounts', '#/budget'),
    };
  }
  return null;
}

/**
 * The briefing for the 7 days that ended yesterday. `state` is `ready`,
 * `behind` (no account has this week's transactions yet, so nothing is said
 * about spending) or `empty`.
 *
 * @param {(text: string) => string} [options.name] wraps text from banks and
 *   people where it goes into a sentence; the AI tool labels it there.
 */
export function moneyBriefing(db, environment, { today = localDate(), manual = null, folders = null, name = (text) => text } = {}) {
  assertDate(today, 'today');
  const from = addDays(today, -WEEK);
  const to = addDays(today, -1);
  const everyAccount = accountsDetailed(db, environment, { today });
  const currency = mainCurrency(everyAccount); // currencies are never added together
  const accounts = inCurrency(everyAccount, currency);
  const amount = (cents) => formatMoney(cents, currency, { maximumFractionDigits: 0 });

  const result = {
    as_of: today, state: 'ready', from, to, currency, left_out_accounts: leftOutAccounts(everyAccount, currency),
    spending: null, income_cents: 0, net_worth: null, behind: [], changes: [], due: null, free: null, step: null,
  };
  const first = db
    .prepare(
      `SELECT MIN(t.date) FROM transactions t JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id WHERE ${VISIBLE_SQL}`
    ).pluck().get({ environment });
  if (!everyAccount.length || !first) return { ...result, state: 'empty' };

  const reach = accountsBehind(db, accounts, { to, today });
  result.behind = reach.behind;
  const history = addDays(from, -WEEK * USUAL_WEEKS);
  const calendar = upcomingPayments(db, environment, { from: history, to: today, today });
  const changes = result.changes;
  const report = (range, extra = {}) => `#/reports?${new URLSearchParams({ range: 'custom', ...range, ...extra })}`;
  const week = { from, to };

  // --- What changed -----------------------------------------------------------
  const rows = loadRows(db, environment, { currency, from: history, to });
  const inWeek = rows.filter((r) => r.date >= from);
  const spent = inWeek.filter((r) => r.is_spending);
  const hasWeek = !reach.all || inWeek.length > 0;
  const charges = spent.filter((r) => r.is_charge && r.cents > 0);
  if (!hasWeek) result.state = 'behind';
  else {
    const billIds = new Set(calendar.items.filter((i) => i.status === 'paid' && i.direction === 'out').map((i) => i.transaction_id));
    const isBill = (r) => billIds.has(r.id) && !r.is_charge;
    const isOther = (r) => r.is_spending && !r.is_charge && !billIds.has(r.id);
    const other = inWeek.filter(isOther);
    const bills = sum(spent.filter(isBill));
    const total = sum(spent);
    const otherCents = sum(other);

    // Whole weeks before this one that the transactions cover.
    const weeks = Math.max(0, Math.min(USUAL_WEEKS, Math.floor(daysBetween(first, from) / WEEK)));
    const before = rows.filter((r) => r.date < from && r.date >= addDays(from, -WEEK * weeks) && isOther(r));
    const weekOf = (r) => Math.ceil(daysBetween(r.date, from) / WEEK) - 1;
    const weekly = Array(weeks).fill(0);
    for (const r of before) weekly[weekOf(r)] += r.cents;
    const usual = weeks >= MIN_USUAL_WEEKS ? Math.max(0, median(weekly)) : null;
    const extra = usual == null ? null : otherCents - usual;
    const pace = usual == null ? null : Math.abs(extra) < Math.max(25_00, usual * 0.15) ? 'usual' : extra > 0 ? 'more' : 'less';
    result.spending = { total_cents: total, regular_bills_cents: bills, interest_and_fees_cents: sum(charges), other_cents: otherCents, usual_other_cents: usual, compared: pace };

    const compared = { usual: 'about the same as a usual week', more: `about ${amount(rounded(extra))} more than a usual week`, less: `about ${amount(rounded(-extra))} less than a usual week` }[pace];
    const fixed = [bills > 0 && `${amount(bills)} was regular bills`, charges.length && `${amount(sum(charges))} was interest and fees`].filter(Boolean);
    changes.push({
      kind: 'spending', tone: pace === 'more' ? 'watch' : pace === 'less' && !reach.behind.length ? 'good' : 'neutral',
      title: total > 0 ? `You spent ${amount(total)}` : 'You spent nothing',
      detail: [
        fixed.length ? `${listText(fixed)}.` : null,
        compared ? `${fixed.length ? `The other ${amount(Math.max(0, otherCents))}` : 'That'} is ${compared}.` : 'There is not enough history yet to compare it with a usual week.',
      ].filter(Boolean).join(' '),
      hash: report(week, { type: 'spending' }),
    });

    if (usual != null) {
      const categories = [...new Set(other.map((r) => r.category))].map((category) => {
        const mine = other.filter((r) => r.category === category);
        return { category, mine, cents: sum(mine), usual: Math.round(sum(before.filter((r) => r.category === category)) / weeks) };
      });
      for (const c of categories
        .filter((x) => x.category !== 'UNCATEGORIZED' && x.cents - x.usual >= MIN_CATEGORY_EXTRA && x.cents >= x.usual * 1.5)
        .sort((a, b) => (b.cents - b.usual) - (a.cents - a.usual)).slice(0, 2)) {
        const top = byName(c.mine);
        changes.push({
          kind: 'category', tone: 'watch', category: c.category, amount_cents: c.cents, usual_cents: c.usual,
          title: `${amount(c.cents)} on ${categoryLabel(c.category)}`,
          detail: `${c.usual >= 5_00 ? `Usually about ${amount(rounded(c.usual))} a week.` : 'Most weeks have little or none.'} ${top.length === 1 ? 'All' : 'Mostly'} at ${listText(top.slice(0, 2).map((t) => name(t.name)))}.`,
          hash: report(week, { category: c.category }),
        });
      }
    }

    const income = inWeek.filter((r) => !r.is_spending);
    result.income_cents = sum(income);
    if (result.income_cents > 0) {
      const payers = byName(income).filter((i) => i.cents > 0);
      changes.push({
        kind: 'income', tone: 'good', title: `${amount(result.income_cents)} came in`,
        detail: `From ${listText([...payers.slice(0, 2).map((i) => name(i.name)), ...(payers.length > 2 ? [`${payers.length - 2} more`] : [])])}.`,
        hash: report(week, { type: 'income' }),
      });
    }
    for (const r of calendar.recurring) {
      if (!r.price_rise || r.price_rise.date < from || r.price_rise.date > to) continue;
      const money = (cents) => formatMoney(cents, r.currency);
      changes.push({
        kind: 'price_rise', tone: 'watch', name: r.name, from_cents: r.price_rise.from_cents, to_cents: r.price_rise.to_cents,
        title: `${name(r.name)} went up by ${money(r.price_rise.to_cents - r.price_rise.from_cents)}`,
        detail: `From ${money(r.price_rise.from_cents)} to ${money(r.price_rise.to_cents)}.`, hash: '#/calendar',
      });
    }
  }

  // Net worth, unless an account was added this week: that is not a gain.
  const worth = balanceHistoryDetailed(db, environment, { days: WEEK + 1, manual, today });
  const [start] = worth.points;
  const end = worth.points.at(-1);
  if (start?.date === from && !worth.events.some((e) => e.date > from)) {
    const change = end.net_worth_cents - start.net_worth_cents;
    result.net_worth = { now_cents: end.net_worth_cents, change_cents: change };
    const parts = [
      ['cash', 'cash_cents'], ['investments', 'investments_cents'], ['home value', 'real_estate_cents'], ['card debt', 'credit_cards_cents'], ['loans', 'loans_cents'],
    ].map(([label, key]) => [label, end[key] - start[key]]).filter(([, c]) => Math.abs(c) >= 100)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 2)
      .map(([label, c]) => `${label} ${c > 0 ? 'up' : 'down'} ${amount(Math.abs(c))}`);
    if (Math.abs(change) >= 100) {
      changes.push({
        kind: 'net_worth', tone: change > 0 ? 'good' : 'neutral', title: `Net worth is ${change > 0 ? 'up' : 'down'} ${amount(Math.abs(change))}`,
        detail: `Now ${amount(end.net_worth_cents)}.${parts.length ? ` Mostly ${listText(parts)}.` : ''}`, hash: '#/overview',
      });
    }
  }

  if (hasBudget(db)) {
    const b = budgetOverview(db, environment, { today });
    const lines = [b.all_spending, ...b.lines].filter(Boolean);
    const named = (status) => lines.filter((l) => l.status === status).map((l) => l.label);
    if (b.is_set && b.totals.spent_cents > 0) {
      const [over, ahead] = [named('over'), named('ahead')];
      changes.push({
        kind: 'budget', tone: over.length || ahead.length ? 'watch' : 'good', spent_cents: b.totals.spent_cents, budget_cents: b.totals.budget_cents, over, ahead,
        title: `${amount(b.totals.spent_cents)} of this month's ${amount(b.totals.budget_cents)} budget is spent`,
        detail: [over.length ? `Over: ${listText(over)}.` : '', ahead.length ? `Running ahead: ${listText(ahead)}.` : ''].filter(Boolean).join(' ') || 'Everything is on pace.',
        hash: '#/budget',
      });
    }
  }

  // --- What is due --------------------------------------------------------------
  const until = addDays(today, WEEK - 1);
  const soon = upcomingPayments(db, environment, { from: addDays(today, -OVERDUE_DAYS), to: until, today }).items
    .filter((i) => i.status === 'overdue' || (i.status === 'expected' && i.date >= today));
  const plain = ({ name: n, date, kind, source, status, amount_cents, amount_is_estimate, statement_balance_cents, on_card, currency: c, account_name }) =>
    ({ name: n, date, kind, source, status, direction: 'out', amount_cents, amount_is_estimate, statement_balance_cents: statement_balance_cents ?? null, on_card, currency: c, account_name });
  const out = soon.filter((i) => i.direction === 'out');
  const into = soon.filter((i) => i.direction === 'in');
  const fromBank = inCurrency(out, currency).filter((i) => !i.on_card);
  const dueCents = sum(fromBank, (i) => i.amount_cents ?? 0);
  const unknown = fromBank.filter((i) => i.amount_cents == null).length;
  const isGuess = unknown > 0 || fromBank.some((i) => i.amount_is_estimate);
  const onCard = out.filter((i) => i.on_card).length;
  result.due = {
    from: today, to: until, items: out.map(plain), income: into.map((i) => ({ ...plain(i), direction: 'in' })),
    from_bank_cents: dueCents, unknown_amount_count: unknown,
    title: out.length ? `${count(out.length, 'payment')} due` : 'Nothing is due',
    detail: !out.length ? 'No bills or card payments found for the next 7 days.'
      : [
        dueCents ? `${isGuess ? 'About ' : ''}${amount(dueCents)} leaves your bank.` : null,
        fromBank.some((i) => i.source === 'card' && i.amount_cents != null) ? 'Cards count at the minimum payment.' : null,
        onCard ? `${onCard === out.length ? (onCard === 1 ? 'It goes' : 'They go') : count(onCard, 'of them goes', 'of them go')} on a card.` : null,
      ].filter(Boolean).join(' '),
  };

  const payday = okUntilPayday(db, environment, { today });
  if (payday.state === 'ready') {
    const { free } = payday;
    const when = payday.payday ? `payday, ${weekday(free.until)}` : weekday(free.until);
    const [low, high] = [free.low_rounded_cents, free.high_rounded_cents];
    result.free = {
      until: free.until, is_payday: Boolean(payday.payday), low_cents: low, high_cents: high, status: free.status,
      text: free.status === 'short' ? `You could be about ${amount(-high)} short before ${when}.`
        : free.status === 'tight' ? `Up to ${amount(high)} is free until ${when}, after bills and usual spending.`
          : `About ${low === high ? amount(low) : `${amount(low)} to ${amount(high)}`} is free until ${when}, after bills and usual spending.`,
    };
  }

  // --- One step -------------------------------------------------------------------
  result.step = chooseStep(db, environment, {
    alerts: needsAttention(db, environment, { today, folders }).items, payday, reach, today, name,
    interest: sum(charges.filter((r) => r.category === 'CARD_INTEREST')),
  });
  return result;
}

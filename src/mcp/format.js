import { formatMoney } from '../services/currency.js';
import { quoteUntrusted } from './untrusted.js';

/**
 * Turns internal data (integer cents) into what AI agents read best:
 * dollar amounts as plain numbers. A key like `spending_cents: 12345`
 * becomes `spending: 123.45`, and `outstandingCents` becomes `outstanding`.
 */
export function toDollars(value) {
  if (Array.isArray(value)) return value.map(toDollars);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const m = /^(.+?)(_cents|Cents)$/.exec(k);
      if (m && (v == null || typeof v === 'number')) out[m[1]] = v == null ? null : Math.round(v) / 100;
      else out[k] = toDollars(v);
    }
    return out;
  }
  return value;
}

export const money = (cents) =>
  cents == null
    ? 'n/a'
    : (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export const signedMoney = (cents) => (cents > 0 ? `+${money(cents)}` : money(cents));

export const dollarsToCents = (dollars) => (dollars == null ? undefined : Math.round(Number(dollars) * 100));

/** Markdown summary of the dashboard, for agents that can't show the visual one. */
export function dashboardMarkdown(d) {
  const s = d.balance_sheet;
  const m = d.this_month;
  const lines = [
    `## Finances as of ${d.as_of}${d.environment === 'sandbox' ? ' (Sandbox test data)' : ''}`,
    '',
    `**Net worth ${money(s.net_worth_cents)}**: assets ${money(s.total_assets_cents)}, debt ${money(s.total_debt_cents)}`,
    '',
    '| | Amount |',
    '|---|---:|',
    `| Cash | ${money(s.cash_cents)} |`,
  ];
  if (s.investments_cents) lines.push(`| Investments | ${money(s.investments_cents)} |`);
  if (s.real_estate_cents) lines.push(`| Real estate | ${money(s.real_estate_cents)} |`);
  if (s.other_assets_cents) lines.push(`| Other assets | ${money(s.other_assets_cents)} |`);
  lines.push(`| Credit cards owed | ${money(s.credit_cards_cents)} |`);
  if (s.loans_cents) lines.push(`| Loans owed | ${money(s.loans_cents)} |`);
  if (s.owed_to_people_cents) lines.push(`| Owed to people | ${money(s.owed_to_people_cents)} |`);

  lines.push(
    '',
    `### ${d.month}`,
    `Income ${money(m.income_cents)}, spending ${money(m.spending_cents)}, net ${signedMoney(m.net_cents)}. ` +
      `Last month's spending: ${money(m.last_month_spending_cents)}.`
  );
  if (d.top_categories.length) {
    lines.push('', '| Top spending | This month | Last month |', '|---|---:|---:|');
    for (const c of d.top_categories) lines.push(`| ${c.label} | ${money(c.spending_cents)} | ${money(c.last_month_cents)} |`);
  }
  if (d.notices.length) {
    lines.push('', ...d.notices.map((n) => `- ${n.level === 'warning' ? '⚠️ ' : ''}${n.message}`));
  }
  lines.push('', `Data last synced: ${d.data_status.last_synced_at ?? 'never'}.`);
  return lines.join('\n');
}

/** One-paragraph summary of upcoming payments, for agents that only read text. */
export function upcomingSummary(u) {
  const parts = [
    `${u.from} to ${u.to}, still to come: ${money(u.totals.due_cents)} from bank accounts, ` +
      `${money(u.totals.charged_to_cards_cents)} charged to cards, ${money(u.totals.income_cents)} expected in.`,
  ];
  if (u.left_out_accounts.length) parts.push(`Totals are in ${u.currency} and leave out: ${u.left_out_accounts.map((a) => `${quoteUntrusted(a.name)} (${a.currency})`).join(', ')}.`);
  if (u.totals.unknown_amount_count) parts.push(`${u.totals.unknown_amount_count} card payment(s) have no amount yet.`);
  const overdue = u.items.filter((i) => i.status === 'overdue');
  if (overdue.length) parts.push(`Overdue: ${overdue.map((i) => quoteUntrusted(i.name)).join(', ')}.`);
  return parts.join(' ');
}

/** One line per loan, for agents that only read text. */
export function loansSummary(o) {
  if (!o.loans.length) return 'No loan accounts yet.';
  const lines = o.loans.map((l) => {
    const name = quoteUntrusted(l.name);
    if (l.status === 'ready') {
      const x = l.with_extra;
      return `${name}: ${l.owed_is_estimate ? 'about ' : ''}${money(l.owed_now_cents)} owed, paid off ${l.payoff_month}, ${money(l.interest_left_cents)} interest left.` +
        (x ? ` With ${money(x.extra_cents)} more a month: ${x.payoff_month}, saving ${money(x.interest_saved_cents)}.` : '') +
        (l.escrow_unknown ? ' The payment may include taxes and insurance, so the real date may be later.' : '');
    }
    if (l.status === 'needs_details') return `${name}: missing ${l.missing.join(' and ')}. The owner can add it under Loans & gifts.`;
    if (l.status === 'payment_too_low') return `${name}: the payment does not cover the interest, or would take more than 50 years.`;
    return `${name}: ${l.status.replaceAll('_', ' ')}.`;
  });
  return [...lines, o.disclaimer].join('\n');
}

/** The main facts about investments, for agents that only read text. */
export function investmentsSummary(o) {
  if (!o.accounts.length) return 'No investment accounts yet.';
  const lines = [`Investments: ${money(o.total_cents)} in ${o.accounts.length === 1 ? 'one account' : `${o.accounts.length} accounts`}.`];
  if (o.mix.length) lines.push(`Mix: ${o.mix.map((m) => `${m.kind_label} ${m.share == null ? money(m.value_cents) : `${Math.round(m.share * 100)}%`}`).join(', ')}.`);
  if (o.gain) lines.push(`${o.gain.gain_cents < 0 ? 'Loss' : 'Gain'} since purchase: ${money(Math.abs(o.gain.gain_cents))} (${o.gain.gain_percent}%)${o.gain.not_counted.length ? `, without ${o.gain.not_counted.length} holdings whose cost is not known` : ''}.`);
  if (o.fees) lines.push(`Fund fees: about ${money(o.fees.yearly_cents)} a year${o.fees.not_known.length ? `, without ${o.fees.not_known.length} holdings whose fee is not known` : ''}.`);
  if (o.big_company) lines.push(`${quoteUntrusted(o.big_company.name)} is ${Math.round(o.big_company.share * 100)}% of it.`);
  return [...lines, o.disclaimer].join('\n');
}

/** One-paragraph answer to "how much is OK to spend until payday?". */
export function paydaySummary(p) {
  if (p.state === 'old_balance') return 'No answer: the balances of the accounts bills are paid from are more than a week old. Update them first.';
  if (p.state !== 'ready') return 'No answer: there is no checking account with a balance yet.';
  const { free } = p;
  const amount = (cents) => formatMoney(cents, p.currency);
  const until = p.payday ? `payday on ${free.until}` : `${free.until} (no regular payday found, so this looks two weeks ahead)`;
  const range = free.low_rounded_cents === free.high_rounded_cents
    ? `about ${amount(free.low_rounded_cents)}`
    : `between ${amount(free.low_rounded_cents)} and ${amount(free.high_rounded_cents)}`;
  const parts = [`Free to spend until ${until}: ${range}, after bills of ${amount(p.bills_cents)}. This is an estimate, not a balance.`];
  if (p.unknown_cards.length) parts.push('Some card payments are not known and not counted.');
  if (p.warning) parts.push(`Money ${p.warning.level === 'likely' ? 'is likely to' : 'could'} run low around ${p.warning.date}.`);
  if (p.purchase) {
    const { verdict, fits_from: from } = p.purchase;
    parts.push(`A purchase of ${amount(p.purchase.amount_cents)} today: ${{ yes: 'it fits', tight: 'it would be tight', no: `it does not fit${from ? `, but may from ${from}` : ''}` }[verdict]}.`);
  }
  return parts.join(' ');
}

/** "How long would my savings last, and how are my goals going?" */
export function goalsSummary(o) {
  const amount = (cents) => formatMoney(cents, o.currency);
  const { cushion: c } = o;
  const parts = [c.state === 'ready'
    ? `The cushion of ${amount(c.cushion_cents)} covers about ${c.months} months of usual spending (${amount(o.usual_month.spending_cents)} a month). ` +
      (c.remaining_cents ? `${amount(c.remaining_cents)} more reaches ${c.target_months} months.` : `That meets the aim of ${c.target_months} months.`)
    : { no_accounts: 'No cushion can be worked out: there is no bank account yet.', no_balance: 'No cushion can be worked out: account balances are missing.', no_history: 'No cushion can be worked out yet: it needs one full month of transactions.' }[c.state]];
  if (!o.goals.length) parts.push('No savings goals yet. The owner can add one on the Goals page.');
  for (const g of o.goals) {
    parts.push(`${quoteUntrusted(g.name)}: ${g.saved_cents == null ? 'balance not known' : `${amount(g.saved_cents)} of ${amount(g.target_cents)}`}` +
      `${g.target_date ? ` by ${g.target_date}` : ''}, ${g.status.replaceAll('_', ' ')}${g.weekly_cents ? `, about ${amount(g.weekly_cents)} a week` : ''}.`);
  }
  return parts.join('\n');
}

/** One-paragraph answer to "am I on budget?". */
export function budgetSummary(b) {
  if (!b.is_set) return b.is_current ? 'No budget is set yet. The owner can set one on the Budget page.' : `No budget was set for ${b.month}.`;
  const amount = (cents) => formatMoney(cents, b.currency);
  const { budget_cents: budget, spent_cents: spent } = b.totals;
  const parts = [`${b.month}: ${amount(spent)} spent of ${amount(budget)} budgeted.`];
  const names = (status) => [b.all_spending, ...b.lines].filter((l) => l?.status === status).map((l) => l.label).join(', ');
  if (names('over')) parts.push(`Over budget: ${names('over')}.`);
  if (names('ahead')) parts.push(`Running ahead of pace: ${names('ahead')}.`);
  if (!names('over') && !names('ahead')) parts.push(b.is_current ? 'Everything is on pace.' : 'Every category stayed within its budget.');
  return parts.join(' ');
}

/**
 * The weekly briefing as text. Its sentences were written with the names in
 * them already labelled (see `name` in moneyBriefing).
 */
export function briefingText(b) {
  if (b.state === 'empty') return 'There are no transactions yet, so there is nothing to report.';
  const lines = [`What changed, ${b.from} to ${b.to}:`];
  if (b.state === 'behind') lines.push("- This week's transactions are not in yet, so spending is not known.");
  for (const c of b.changes) lines.push(`- ${c.title}. ${c.detail}`);
  if (b.state === 'ready' && b.behind.length) {
    lines.push(`- Spending may be higher: ${b.behind.map((a) => `${quoteUntrusted(a.name)} only goes up to ${a.through}`).join(', ')}.`);
  }
  lines.push('', `Due, ${b.due.from} to ${b.due.to}: ${b.due.title}. ${b.due.detail}`);
  for (const i of [...b.due.items, ...b.due.income]) {
    const amount = i.amount_cents == null ? 'amount not known yet' : `${i.amount_is_estimate ? 'about ' : ''}${formatMoney(i.amount_cents, i.currency)}`;
    lines.push(`- ${i.date}: ${quoteUntrusted(i.name)}, ${amount}${i.direction === 'in' ? ' expected in' : ''}${i.status === 'overdue' ? ', overdue' : ''}${i.on_card ? ', charged to a card' : ''}`);
  }
  if (b.free) lines.push(b.free.text);
  lines.push('', b.step ? `One suggested step: ${b.step.title}. ${[b.step.detail.replace(/\.$/, ''), b.step.tip].filter(Boolean).join('. ')}` : 'One suggested step: nothing needs doing this week.');
  return lines.join('\n');
}

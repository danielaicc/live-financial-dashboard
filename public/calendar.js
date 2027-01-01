// Calendar page: what is due and when, plus the rows of the Overview's
// Upcoming payments panel. Loaded before app.js and uses its helpers ($, h,
// api, ask, ...), so nothing here may run until a page is shown.

const FREQUENCY_TEXT = {
  once: 'One time', weekly: 'Every week', biweekly: 'Every 2 weeks', semimonthly: 'Twice a month',
  monthly: 'Every month', quarterly: 'Every 3 months', yearly: 'Every year',
};
const KIND_TEXT = { card: 'Card payment', bill: 'Bill', subscription: 'Subscription', loan: 'Loan payment', income: 'Money in' };
const calState = { month: null, day: null };

const upcomingUrl = (scope = 'all') => {
  const q = scopeQuery(scope);
  q.set('from', today());
  q.set('to', addDays(today(), 29));
  return `/api/upcoming?${q}`;
};
const paymentAmount = (p) => (p.amount_cents == null
  ? 'Amount not known yet'
  : `${p.amount_is_estimate ? 'about ' : ''}${p.direction === 'in' ? '+' : ''}${p.amount_is_estimate ? money0(p.amount_cents, p.currency) : money(p.amount_cents, p.currency)}`);

function paymentStatus(p) {
  const wasIn = p.direction === 'in';
  if (p.status === 'paid') return wasIn ? 'Received' : 'Paid';
  if (p.status === 'overdue') return 'Overdue';
  if (p.status === 'unconfirmed') return wasIn ? 'Not received yet' : 'Payment not seen yet';
  return `${wasIn ? 'Expected' : 'Due'} ${dueText(p.date)}`;
}

/** One payment in a list: date, name, what it is, amount. */
function paymentRow(p) {
  const d = new Date(`${p.date}T12:00:00`);
  const open = p.status === 'expected' || p.status === 'overdue';
  const soon = open && p.direction === 'out' && daysUntil(p.date) <= 7;
  const details = [paymentStatus(p), KIND_TEXT[p.kind]];
  if (p.kind === 'card') {
    details.pop();
    if (p.amount_cents != null) details.push('minimum payment');
    if (p.statement_balance_cents) details.push(`statement ${money0(p.statement_balance_cents, p.currency)}`);
  } else if (p.on_card) details.push(`charged to ${p.account_name}`);
  return h('li', { class: open ? null : 'done' },
    h('span', { class: `date-chip${soon ? ' soon' : ''}` }, d.toLocaleString('en-US', { month: 'short' }), h('strong', { text: String(d.getDate()) })),
    h('span', { class: 'pay-main' }, h('strong', { text: p.name }),
      h('span', { class: `pay-sub${p.status === 'overdue' ? ' neg' : ''}`, text: details.join(' · ') })),
    h('strong', { class: `num pay-amount${p.amount_cents == null ? ' unknown' : ''}${p.direction === 'in' ? ' pos' : ''}`, text: paymentAmount(p) }));
}

async function renderCalendar(params) {
  const current = today().slice(0, 7);
  const asked = params.get('month');
  const month = MONTH_RE.test(asked ?? '') ? asked : current;
  if (calState.month !== month) calState.day = null;
  calState.month = month;
  const u = await api(`/api/upcoming?month=${month}`);
  if (calState.month !== month) return; // a newer month was asked for meanwhile

  $('cal-add').onclick = () => editScheduled();
  Welcome.renderLeftOut($('cal-currency'), u);
  const n = u.next_30_days;
  const extra = [];
  if (n.unknown_amount_count) extra.push(`${plural(n.unknown_amount_count, 'card payment')} not known yet`);
  if (n.charged_to_cards_cents) extra.push(`plus ${money0(n.charged_to_cards_cents)} charged to cards`);
  $('cal-stats').replaceChildren(
    stat('cal:due', 'Bills in the next 30 days', n.due_cents, extra.join(', ') || plural(n.payment_count, 'payment')),
    stat('cal:in', 'Money expected in', n.income_cents, n.next_income_date ? `Next on ${shortDate(n.next_income_date)}` : 'No regular income found'),
    stat('cal:cash', 'In your bank accounts now', n.cash_cents, 'Checking and savings'));

  const showMonth = (m) => go('calendar', { month: m === current ? null : m });
  $('cal-month').textContent = monthLabel(month, true);
  $('cal-prev').onclick = () => showMonth(shiftMonth(month, -1));
  $('cal-next').onclick = () => showMonth(shiftMonth(month, 1));
  $('cal-prev').disabled = month <= shiftMonth(current, -24);
  $('cal-next').disabled = month >= shiftMonth(current, 12);
  $('cal-today').onclick = () => { calState.day = null; if (month === current) renderCalendar(params); else showMonth(current); };
  $('cal-today').hidden = month === current;

  drawMonthBills(u, month);
  drawCalendarDays(u, month);
  drawCalendarList(u, month);
  drawRecurring(u);
}

/**
 * How far along the month's bills are: paid, still to pay, overdue, and passed
 * without a payment seen. What a card was charged is left out, because it is
 * paid through the card.
 */
function drawMonthBills(u, month) {
  const box = $('cal-bills');
  const bills = u.items.filter((p) => p.direction === 'out' && !p.on_card && p.currency === u.currency);
  const groups = [['paid', 'Paid', 'c-income'], ['expected', 'Still to pay', 'c-spend'], ['overdue', 'Overdue', 'c-interest'], ['unconfirmed', 'Not seen yet', 'c-s1']]
    .map(([status, label, color]) => {
      const list = bills.filter((p) => p.status === status);
      return { label, color, count: list.length, cents: list.reduce((sum, p) => sum + (p.amount_cents ?? 0), 0), unknown: list.filter((p) => p.amount_cents == null).length };
    }).filter((g) => g.count);
  box.hidden = !bills.length;
  const text = (g) => `${g.cents || !g.unknown ? money0(g.cents, u.currency) : 'Not known yet'}`;
  const note = (g) => `${plural(g.count, 'bill')}${g.cents && g.unknown ? `, ${g.unknown} not known yet` : ''}`;
  box.replaceChildren(
    h('h3', { text: `Bills in ${monthLabel(month, true).split(' ')[0]}` }),
    h('div', { class: 'sheet-bar', role: 'img', 'aria-label': groups.map((g) => `${g.label} ${text(g)}`).join(', ') },
      groups.filter((g) => g.cents).map((g) => h('span', { class: `sw-fill ${g.color}`, style: `flex-grow:${g.cents}` }))),
    h('div', { class: 'sheet-legend' }, groups.map((g) => h('div', {}, h('span', {}, h('span', { class: `sw ${g.color}` }), g.label), h('strong', { text: text(g) }), h('small', { class: 'muted', text: note(g) })))));
}

function drawCalendarDays(u, month) {
  const byDay = new Map();
  for (const i of u.items) byDay.set(i.date, [...(byDay.get(i.date) ?? []), i]);
  const cells = [];
  for (let i = new Date(`${month}-01T12:00:00`).getDay(); i > 0; i--) cells.push(h('div', { class: 'cal-day blank' }));
  const count = Number(monthEnd(month).slice(8));
  for (let day = 1; day <= count; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    const items = byDay.get(date) ?? [];
    const tone = (p) => (p.status === 'paid' ? 'cal-paid' : p.status === 'overdue' ? 'cal-late' : p.direction === 'in' ? 'cal-in' : 'cal-out');
    const isToday = date === today();
    const number = h('span', { class: 'cal-num', text: String(day) });
    const cls = `cal-day${isToday ? ' today' : ''}${date < today() ? ' past' : ''}`;
    if (!items.length) {
      cells.push(h('div', { class: cls }, number));
      continue;
    }
    cells.push(h('button', {
      type: 'button',
      class: cls,
      'data-date': date,
      'aria-pressed': String(calState.day === date),
      'aria-label': `${shortDate(date)}${isToday ? ', today' : ''}: ${items.map((p) => `${p.name}, ${paymentAmount(p)}, ${paymentStatus(p)}`).join('; ')}`,
      onclick: () => {
        calState.day = calState.day === date ? null : date;
        for (const b of $('cal-days').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.date === calState.day));
        drawCalendarList(u, month);
        if (calState.day) $('cal-list-title').scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
      },
    }, number,
    items.slice(0, items.length > 3 ? 2 : 3).map((p) => h('span', { class: `cal-chip ${tone(p)}` },
      h('span', { class: 'cal-chip-name', text: p.name }),
      p.amount_cents == null ? null : h('span', { class: 'num', text: money0(p.amount_cents, p.currency) }))),
    items.length > 3 ? h('span', { class: 'cal-more', text: `+${items.length - 2} more` }) : null));
  }
  $('cal-days').replaceChildren(...cells);
}

function drawCalendarList(u, month) {
  const day = calState.day;
  const items = day ? u.items.filter((i) => i.date === day) : u.items;
  // What still needs attention first, what is done after it.
  const open = items.filter((i) => i.status !== 'paid');
  const done = items.filter((i) => i.status === 'paid');
  $('cal-list-title').textContent = day ? shortDate(day) : monthLabel(month, true);
  $('cal-show-all').hidden = !day;
  $('cal-show-all').onclick = () => {
    calState.day = null;
    for (const b of $('cal-days').querySelectorAll('button')) b.setAttribute('aria-pressed', 'false');
    drawCalendarList(u, month);
  };
  const rows = [];
  if (open.length) rows.push(...open.map(paymentRow));
  else if (done.length && !day && month === today().slice(0, 7)) rows.push(h('li', { class: 'cal-note muted', text: 'Everything found for this month is done.' }));
  if (done.length) {
    if (!day) rows.push(h('li', { class: 'cal-note', text: 'Already done' }));
    rows.push(...done.map(paymentRow));
  }
  if (!rows.length) {
    rows.push(h('li', { class: 'cal-note muted', text: u.recurring.length
      ? 'Nothing found for this month.'
      : 'No regular bills found yet. The app spots them after about three months of transactions. Link a bank or import a file to give it more history, or use Add payment.' }));
  }
  $('cal-list').replaceChildren(...rows);
}

function drawRecurring(u) {
  $('cal-monthly').textContent = u.monthly_bills_cents ? `Bills are about ${money0(u.monthly_bills_cents)} a month` : '';
  const actionRow = (name, sub, amount, buttons) => h('li', {},
    h('span', { class: 'pay-main' }, h('strong', { text: name }), h('span', { class: 'pay-sub', text: sub })),
    amount, h('span', { class: 'pay-actions' }, buttons));
  $('cal-recurring').replaceChildren(...(u.recurring.length ? u.recurring.map((r) => {
    const sub = [FREQUENCY_TEXT[r.frequency]];
    if (r.next_date) sub.push(`next ${shortDate(r.next_date)}`);
    else sub.push(r.frequency === 'once' ? shortDate(r.first_date) : 'ended');
    sub.push(r.source === 'scheduled' ? 'added by you' : r.account_name);
    const buttons = [];
    // Twice a month can't be entered by hand, so there is nothing to change it to.
    if (r.source === 'scheduled' || r.frequency !== 'semimonthly') {
      buttons.push(h('button', { type: 'button', class: 'small ghost', text: 'Change', 'aria-label': `Change ${r.name}`, onclick: () => editScheduled(r) }));
    }
    buttons.push(h('button', { type: 'button', class: 'small ghost danger', text: 'Remove', 'aria-label': `Remove ${r.name}`, onclick: () => removePayment(r) }));
    return actionRow(r.name, sub.filter(Boolean).join(' · '),
      h('strong', { class: `num pay-amount${r.direction === 'in' ? ' pos' : ''}`, text: paymentAmount(r) }), buttons);
  }) : [h('li', { class: 'cal-note muted', text: 'None yet.' })]));

  $('cal-hidden-wrap').hidden = !u.hidden.length;
  $('cal-hidden').replaceChildren(...u.hidden.map((x) => actionRow(x.name, 'Not shown in the calendar', null,
    h('button', {
      type: 'button', class: 'small ghost', text: 'Put back', 'aria-label': `Put back ${x.name}`,
      onclick: async () => {
        try {
          await api('/api/upcoming/unhide', { key: x.key });
          showMessage(`${x.name} is back in your calendar.`);
          await route();
        } catch (err) {
          showMessage(err.message, true);
        }
      },
    }))));
}

/** Add a payment, change one you added, or correct one the app found. */
async function editScheduled(r = null, { frequency = 'monthly' } = {}) {
  const own = r?.source === 'scheduled';
  const saved = await ask({
    title: r ? `Change ${r.name}` : 'Add a payment',
    text: r ? '' : 'For anything your bank can\'t show the app, like property tax or a bill you pay in cash.',
    fields: [
      { name: 'name', label: 'What is it?', value: r?.name, placeholder: 'Property tax', maxlength: 100 },
      { name: 'amount', label: 'Amount ($)', inputmode: 'decimal', value: r ? (r.amount_cents / 100).toFixed(2) : '', placeholder: '120.00' },
      { name: 'direction', label: 'Which way does the money go?', type: 'select', value: r?.direction ?? 'out',
        options: [{ value: 'out', label: 'Going out (a bill)' }, { value: 'in', label: 'Coming in (income)' }] },
      { name: 'frequency', label: 'How often?', type: 'select', value: r?.frequency ?? frequency,
        options: ['once', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'].map((f) => ({ value: f, label: FREQUENCY_TEXT[f] })) },
      { name: 'first_date', label: own ? 'First date' : 'Next date', type: 'date', value: own ? r.first_date : r?.next_date ?? calState.day ?? today() },
      { name: 'end_date', label: 'Last date (optional)', type: 'date', value: r?.end_date ?? '', required: false },
    ],
    ok: 'Save',
    onSubmit: (v) => api(own ? `/api/upcoming/scheduled/${r.scheduled_id}/update` : '/api/upcoming/scheduled',
      r && !own ? { ...v, replaces_key: r.key } : v),
  });
  if (!saved) return;
  showMessage('Payment saved.');
  await route();
}

async function removePayment(r) {
  const own = r.source === 'scheduled';
  const ok = await ask({
    title: `Remove ${r.name}?`,
    text: own
      ? 'It will be deleted from your calendar.'
      : 'It will no longer show in your calendar. Your transactions stay as they are, and you can put it back later.',
    ok: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    if (own) await api(`/api/upcoming/scheduled/${r.scheduled_id}/delete`, {});
    else await api('/api/upcoming/hide', { key: r.key, name: r.name });
    showMessage(`${r.name} removed.`);
    await route();
    (location.hash.startsWith('#/payday') ? $('pd-add') : $('cal-add')).focus();
  } catch (err) {
    showMessage(err.message, true);
  }
}

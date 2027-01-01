// Savings goals and the cushion: the page and its Overview panel. Loaded
// before app.js and uses its helpers ($, h, api, ask, ...), openFixDialog in
// categories.js and listNames in payday.js, so nothing here may run until a
// page is shown. All the figures come from src/services/goals.js.

const GOAL_PANEL_ROWS = 3;
const CUSHION_AIMS = [1, 2, 3, 4, 6, 9, 12, 18, 24];
const goalDollars = (cents) => (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));
const cushionMonths = (n) => `${n.toLocaleString('en-US')} ${n === 1 ? 'month' : 'months'}`;
const coverText = (months, days) => (months >= 24 ? 'more than 2 years' : months >= 1 ? cushionMonths(months) : `about ${plural(days, 'day')}`);

/** The cushion in one line, plus one line of context. */
function cushionAnswer(o) {
  const c = o.cushion;
  if (c.state === 'no_accounts') return { text: 'See how long your savings would last', sub: 'Add a checking or savings account first.', links: [['#/import', 'Import a bank file'], ['#/settings', 'Banks & sync']] };
  if (c.state === 'no_balance') return { text: 'A balance is missing', sub: 'Add the current balance of your savings or checking account.', links: [['#/import', 'Add a balance']] };
  if (c.state === 'no_history') return { text: 'Not enough history yet', sub: 'This needs one full month of transactions, to know what a usual month costs.', links: [['#/import', 'Import a bank file']] };
  if (c.cushion_cents <= 0) {
    return { tone: 'warn', text: 'No cushion yet', sub: c.cash_cents > 0 ? 'Everything in your accounts is set aside for goals.' : 'There is nothing spare in your accounts right now. Even a small amount each week starts one.' };
  }
  return {
    tone: c.months < 1 ? 'warn' : '',
    text: `You could cover ${coverText(c.months, c.days)}`,
    sub: `How long your money would last if no more came in, at your usual ${money0(o.usual_month.spending_cents)} a month.`,
  };
}

function savingsBar(saved, target) {
  return h('span', { class: 'bg-bar', 'aria-hidden': 'true' },
    h('span', { class: 'bg-track' }, h('span', { class: 'bg-fill', style: `width:${Math.min(100, Math.max(0, (saved / target) * 100))}%` })));
}

const aroundMonth = (date) => `around ${monthLabel(date.slice(0, 7), true)}`;

/** The bar toward the aim, and what would get there. */
function cushionProgress(o, { onChange = null } = {}) {
  const c = o.cushion;
  if (c.state !== 'ready') return null;
  const aim = cushionMonths(c.target_months);
  const next = !c.remaining_cents ? `You have reached your aim of ${aim}`
    : c.weekly_cents ? `About ${money0(c.weekly_cents)} a week gets you to ${aim} ${aroundMonth(c.finish_date)}`
      : `${money0(c.remaining_cents)} more gets you to ${aim}`;
  return h('ul', { class: 'bg-list' }, h('li', { class: 'bg-row gl-row' },
    h('span', { class: 'bg-name', text: `Aim: ${aim}` }),
    h('span', { class: 'num bg-amount' }, h('strong', { text: money0(c.cushion_cents) }), ` of ${money0(c.target_cents)}`),
    savingsBar(c.cushion_cents, c.target_cents),
    h('span', { class: 'bg-status' }, c.remaining_cents ? null : icon('check'), next),
    onChange ? h('button', { type: 'button', class: 'small ghost', id: 'gl-aim', text: 'Change', 'aria-label': 'Change how many months to aim for', onclick: onChange }) : null));
}

/** What to say about a goal: { tone, icon, text }. */
function goalStatusText(g) {
  const by = g.target_date ? shortDate(g.target_date) : null;
  const weekly = g.weekly_cents ? money0(g.weekly_cents) : null;
  switch (g.status) {
    case 'reached': return { icon: 'check', text: 'You have saved enough' };
    case 'no_balance': return { tone: 'warn', icon: 'alert', text: g.account_name ? `${g.account_name} has no balance yet` : 'Its account is gone. Edit the goal to choose another' };
    case 'late': return { tone: 'warn', icon: 'alert', text: `${by} has come, with ${money0(g.remaining_cents)} still to save` };
    case 'behind': return { tone: 'warn', icon: 'alert', text: `A bit behind. ${weekly} a week from now gets there by ${by}` };
    case 'on_track': return { text: `${weekly} a week gets there by ${by}` };
    default: return { text: weekly ? `About ${weekly} a week gets there ${aroundMonth(g.finish_date)}` : `${money0(g.remaining_cents)} to go. Add a date to see a weekly amount` };
  }
}

function goalRow(g, o = null) {
  const s = goalStatusText(g);
  return h('li', { class: 'bg-row gl-row', 'data-goal': g.id },
    h('span', { class: 'bg-name', text: g.name }),
    h('span', { class: 'num bg-amount' }, h('strong', { text: g.saved_cents == null ? '—' : money0(g.saved_cents) }), ` of ${money0(g.target_cents)}`),
    savingsBar(g.saved_cents ?? 0, g.target_cents),
    h('span', { class: `bg-status ${s.tone ?? ''}` }, s.icon ? icon(s.icon) : null, s.text),
    o ? h('span', { class: 'gl-actions' },
      g.follows_account && g.account_name ? h('span', { class: 'muted gl-from', text: `Balance of ${g.account_name}${g.balance_date ? `, ${shortDate(g.balance_date)}` : ''}` }) : null,
      g.status === 'reached' ? h('button', { type: 'button', class: 'small', text: 'Finish', 'aria-label': `Finish ${g.name}`, onclick: () => finishGoal(g) }) : null,
      g.follows_account ? null : h('button', { type: 'button', class: 'small', text: 'Add money', 'aria-label': `Add money to ${g.name}`, onclick: () => moveGoalMoney(g) }),
      g.remaining_cents > 0 && g.saved_cents != null ? h('button', { type: 'button', class: 'small ghost', text: 'Plan', 'aria-label': `Plan ${g.name}`, onclick: () => planGoal(g) }) : null,
      h('button', { type: 'button', class: 'small ghost', text: 'Edit', 'aria-label': `Edit ${g.name}`, onclick: () => editGoal(o, g) })) : null);
}

// ---------------------------------------------------------------------------
// The panel on the Overview

async function renderGoalsPanel() {
  const box = $('ov-goals');
  try {
    const o = await api('/api/goals');
    const a = cushionAnswer(o);
    const pressing = { late: 0, behind: 1, reached: 2, no_balance: 3 };
    const goals = [...o.goals].sort((x, y) => (pressing[x.status] ?? 4) - (pressing[y.status] ?? 4));
    const more = goals.length - GOAL_PANEL_ROWS;
    box.replaceChildren(...[
      h('p', { class: `bg-lead ${a.tone ?? ''}`, text: a.text }),
      h('p', { class: 'muted hint', text: a.sub }),
      a.links ? h('div', { class: 'actions' }, a.links.map(([href, text]) => h('a', { class: 'button small', href, text }))) : null,
      goals.length ? h('ul', { class: 'bg-list compact' }, goals.slice(0, GOAL_PANEL_ROWS).map((g) => goalRow(g)))
        : a.links ? null : h('div', { class: 'actions' }, h('a', { class: 'button small', href: '#/goals', text: 'Add a savings goal' })),
      more > 0 ? h('p', { class: 'muted hint' }, h('a', { href: '#/goals', text: `${more} more` })) : null].filter(Boolean));
  } catch {
    box.replaceChildren(h('p', { class: 'muted', text: 'Your goals could not be loaded right now.' }));
  }
}

// ---------------------------------------------------------------------------
// The page

async function renderGoals() {
  const o = await api('/api/goals');
  Welcome.renderLeftOut($('gl-currency'), o);
  const a = cushionAnswer(o);
  const ready = o.cushion.state === 'ready';
  $('gl-cushion').replaceChildren(...[
    h('p', { class: `bg-lead big ${a.tone ?? ''}`, text: a.text }),
    h('p', { class: 'muted', text: a.sub }),
    ready && o.cushion.cushion_cents > 0 && o.cushion.basics_months > o.cushion.months
      ? h('p', { class: 'muted', text: `On the basics alone: ${coverText(o.cushion.basics_months)}.` }) : null,
    a.links ? h('div', { class: 'actions' }, a.links.map(([href, text]) => h('a', { class: 'button small', href, text }))) : null,
    cushionProgress(o, { onChange: () => changeAim(o) })].filter(Boolean));
  $('gl-working-panel').hidden = !ready;
  if (ready) drawCushionWorking(o);

  $('gl-add').onclick = () => editGoal(o);
  $('gl-empty').hidden = o.goals.length > 0;
  $('gl-lines').replaceChildren(...o.goals.map((g) => goalRow(g, o)));
  drawGoalsFit(o);
  $('gl-done-section').hidden = !o.done.length;
  $('gl-done').replaceChildren(...o.done.map((g) => h('li', {},
    h('span', { text: g.name }),
    h('span', { class: 'num muted', text: `${money0(g.target_cents)}, ${shortDate(g.done_on)}` }),
    h('span', {},
      h('button', { type: 'button', class: 'small ghost', text: 'Reopen', 'aria-label': `Reopen ${g.name}`, onclick: () => changeGoal(g.id, { done: false }, 'Back in your goals.') }),
      h('button', { type: 'button', class: 'small ghost danger', text: 'Delete', 'aria-label': `Delete ${g.name}`, onclick: () => removeGoal(g) })))));
}

/** Whether the dates together are realistic. */
function drawGoalsFit(o) {
  const box = $('gl-fit');
  const count = o.goals.filter((g) => g.weekly_cents && g.target_date).length;
  const left = o.left_over_weekly_cents;
  box.hidden = !o.goals.some((g) => g.weekly_cents) && !(left != null && left <= 0 && o.goals.length);
  if (box.hidden) return;
  box.className = o.dates_fit === false ? 'gl-fit warn' : 'gl-fit muted';
  const need = count ? `${count === 1 ? 'The goal with a date needs' : `The ${count} goals with a date need`} ${money0(o.dated_weekly_cents)} a week. ` : '';
  const have = left == null ? '' : left > 0 ? `You usually have about ${money0(left)} a week left over.` : 'In a usual month, more goes out than comes in, so nothing is left over to suggest.';
  const advice = o.dates_fit === false && left > 0 ? ' A later date or a smaller amount would make it fit.' : '';
  box.textContent = need + have + advice;
}

function drawCushionWorking(o) {
  const c = o.cushion;
  const u = o.usual_month;
  const row = (label, sub, amount) => h('li', {},
    h('span', { class: 'pay-main' }, h('strong', { text: label }), sub ? h('span', { class: 'pay-sub', text: sub }) : null),
    h('strong', { class: 'num pay-amount', text: amount }));
  const counted = c.accounts.filter((a) => a.counted);
  const withBalance = counted.filter((a) => a.balance_cents != null);
  const span = u.month_count === 1 ? monthLabel(u.from.slice(0, 7), true) : `${monthLabel(u.from.slice(0, 7), true)} to ${monthLabel(u.to.slice(0, 7), true)}`;
  $('gl-working').replaceChildren(...[
    row('In your accounts', listNames(withBalance.map((a) => a.name)), money0(c.cash_cents)),
    c.set_aside_cents ? row('Set aside for goals', listNames(c.set_aside.map((g) => `${g.name} ${money0(g.cents)}`)), `−${money0(c.set_aside_cents)}`) : null,
    row('Your cushion', null, money0(c.cushion_cents)),
    row('A usual month', `Everything you spend, on average, from ${span}.`, money0(u.spending_cents)),
    row('The basics alone', 'Housing, groceries, transport, health, insurance, childcare, taxes, loan payments and interest, and anything not sorted yet.', money0(u.basics_cents)),
  ].filter(Boolean));

  const notes = [];
  if (u.card_payments_cents) notes.push('Card payments count as spending, because no credit card is in the app.');
  if (c.cards_owed_cents) notes.push(`You also owe ${money0(c.cards_owed_cents)} on cards. That is not taken off here.`);
  const old = withBalance.filter((a) => a.balance_is_old);
  if (old.length) notes.push(`Old balances: ${listNames(old.map((a) => `${a.name} is from ${shortDate(a.balance_date)}`))}.`);
  const missing = counted.filter((a) => a.balance_cents == null);
  if (missing.length) notes.push(`Not counted, because the balance is missing: ${listNames(missing.map((a) => a.name))}.`);
  $('gl-notes').replaceChildren(...notes.map((text) => h('li', { text })));

  $('gl-accounts-wrap').hidden = c.accounts.length < 2;
  $('gl-accounts').replaceChildren(...c.accounts.map((a) => h('label', {},
    h('input', {
      type: 'checkbox', id: `gl-acct-${a.id}`, checked: a.counted,
      onchange: async () => {
        const ids = c.accounts.filter((x) => $(`gl-acct-${x.id}`).checked).map((x) => x.id);
        if (!ids.length) {
          $(`gl-acct-${a.id}`).checked = true;
          showMessage('Keep at least one account.', true);
          return;
        }
        try {
          await saveCushion(o, { account_ids: ids });
        } catch (err) {
          showMessage(err.message, true);
        }
        await route();
        $(`gl-acct-${a.id}`)?.focus();
      },
    }), ` ${a.name} `, h('span', { class: 'muted', text: a.balance_cents == null ? 'no balance' : money0(a.balance_cents) }))));
}

// ---------------------------------------------------------------------------
// Changes

async function saveCushion(o, change) {
  const { value } = await api('/api/ui-settings/cushion');
  await api('/api/ui-settings/cushion', { value: { target_months: o.cushion.target_months, ...value, ...change } });
}

async function changeAim(o) {
  const saved = await ask({
    title: 'How many months do you want to be able to cover?',
    text: 'Three to six months is a common aim. One month is a good first step.',
    fields: [{
      name: 'months', label: 'Aim for', type: 'select', value: o.cushion.target_months,
      options: [...new Set([...CUSHION_AIMS, o.cushion.target_months])].sort((a, b) => a - b).map((n) => ({ value: n, label: cushionMonths(n) })),
    }],
    ok: 'Save',
    onSubmit: ({ months }) => saveCushion(o, { target_months: Number(months) }),
  });
  if (!saved) return;
  await route();
  $('gl-aim')?.focus();
}

/** Saves a change, shows the page again and offers Undo when `back` says how. */
async function changeGoal(id, change, message, back = null) {
  try {
    await api(`/api/goals/${id}/update`, change);
    await route();
    showMessage(message, false, back && { label: 'Undo', run: () => changeGoal(id, back, 'Put back as it was.') });
  } catch (err) {
    showMessage(err.message, true);
  }
}

const finishGoal = (g) => changeGoal(g.id, { done: true }, `${g.name} is finished. Its money is no longer set aside.`, { done: false });

async function removeGoal(g) {
  const sure = await ask({ title: `Delete ${g.name}?`, text: 'This only removes the goal. Your money and accounts stay as they are.', ok: 'Delete', danger: true });
  if (!sure) return;
  try {
    await api(`/api/goals/${g.id}/delete`, {});
    await route();
    showMessage('Goal deleted.');
  } catch (err) {
    showMessage(err.message, true);
  }
}

function moveGoalMoney(g) {
  const way = h('select', { name: 'way' }, h('option', { value: 'add', text: 'Add money' }), h('option', { value: 'take', text: 'Take money out' }));
  const amount = h('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', maxlength: 14, placeholder: '50', value: g.weekly_cents ? goalDollars(g.weekly_cents) : '' });
  openFixDialog({
    title: g.name,
    sub: `${money0(g.saved_cents)} saved so far. This keeps count only. It does not move money at your bank.`,
    body: h('div', { class: 'bg-fields' }, h('label', { class: 'field' }, 'What happened', way), h('label', { class: 'field' }, 'Amount ($)', amount)),
    onSave: async () => {
      const typed = amount.value;
      await api(`/api/goals/${g.id}/update`, { [way.value]: typed });
      await route();
      const back = { [way.value === 'add' ? 'take' : 'add']: typed };
      showMessage('Saved.', false, { label: 'Undo', run: () => changeGoal(g.id, back, 'Put back as it was.') });
    },
  });
  amount.focus();
  amount.select();
}

const PLAN_WEEKS = 520; // ten years; further away than that, a date means little

/** When a goal is reached at `weekly` a week: the running total per step, for a chart, and the day. Null if it takes over ten years. */
function goalPath(saved, target, weekly, from) {
  const weeks = weekly > 0 ? Math.ceil((target - saved) / weekly) : Infinity;
  if (weeks > PLAN_WEEKS) return null;
  const step = Math.max(1, Math.ceil(weeks / 60));
  const points = [];
  for (let w = 0; w < weeks; w += step) points.push({ date: addDays(from, w * 7), cents: saved + weekly * w });
  points.push({ date: addDays(from, weeks * 7), cents: target });
  return { points, date: points.at(-1).date };
}

/** Slide a weekly amount and see when the goal is reached. Saving makes that day its date. */
function planGoal(g) {
  const nice = (cents) => Math.max(500, Math.round(cents / 500) * 500);
  const start = nice(g.weekly_cents || g.remaining_cents / 26);
  const most = nice(Math.max(start * 3, g.remaining_cents / 8));
  const slider = h('input', { type: 'range', min: 5, max: most / 100, step: 5, value: start / 100, 'aria-label': 'Amount to put aside each week' });
  const amount = h('strong', { class: 'num' });
  const answer = h('p', { class: 'bg-lead', role: 'status' });
  const compared = h('p', { class: 'muted hint' });
  const chart = h('div', { class: 'chart' });
  let path = null;
  const draw = () => {
    const weekly = Number(slider.value) * 100;
    path = goalPath(g.saved_cents, g.target_cents, weekly, today());
    amount.textContent = `${money0(weekly)} a week`;
    slider.setAttribute('aria-valuetext', amount.textContent);
    answer.textContent = path ? `You get there ${shortDate(path.date)}` : 'That would take more than 10 years';
    const late = path && g.target_date ? Math.round((Date.parse(path.date) - Date.parse(g.target_date)) / 604800000) : null;
    compared.textContent = late == null ? '' : Math.abs(late) < 1 ? 'Right on the date you chose.' : `${plural(Math.abs(late), 'week')} ${late < 0 ? 'before' : 'after'} the date you chose, ${shortDate(g.target_date)}.`;
    chart.hidden = !path;
    if (path) {
      Charts.lines(chart, { points: path.points, height: 190, ariaLabel: `${g.name}: savings at ${amount.textContent}`,
        series: [{ name: 'Goal', className: 'c-usual', dashed: true, values: path.points.map(() => g.target_cents) },
          { name: 'Saved', className: 'c-net', area: true, values: path.points.map((p) => p.cents) }] });
    }
  };
  openFixDialog({
    title: `Plan ${g.name}`,
    sub: `${money0(g.saved_cents)} saved of ${money0(g.target_cents)}.`,
    okLabel: 'Use this date',
    body: h('div', { class: 'bg-fields gl-plan' }, h('label', { class: 'field' }, h('span', {}, 'Put aside ', amount), slider), answer, compared, chart),
    onSave: async () => {
      if (!path) throw new Error('Choose a larger amount first.');
      await api(`/api/goals/${g.id}/update`, { date: path.date });
      await route();
      showMessage(`${g.name} is now planned for ${shortDate(path.date)}.`, false, { label: 'Undo', run: () => changeGoal(g.id, { date: g.target_date ?? '' }, 'Put back as it was.') });
    },
  });
  slider.oninput = draw;
  draw();
}

/** Adds a goal, or changes `g`. */
function editGoal(o, g = null) {
  const name = h('input', { name: 'name', autocomplete: 'off', maxlength: 60, placeholder: 'Summer trip', value: g?.name ?? '' });
  const target = h('input', { name: 'target', inputmode: 'decimal', autocomplete: 'off', maxlength: 14, placeholder: '3000', value: g ? goalDollars(g.target_cents) : '' });
  const date = h('input', { name: 'date', type: 'date', value: g?.target_date ?? '' });
  const free = o.can_follow.filter((a) => a.goal_id == null || a.goal_id === g?.id);
  const where = h('select', { name: 'where' },
    h('option', { value: '', text: 'I type in what I put aside' }),
    free.map((a) => h('option', { value: String(a.id), text: `All of ${a.name}` })));
  where.value = g?.follows_account ? String(g.account_id ?? '') : '';
  const saved = h('input', { name: 'saved', inputmode: 'decimal', autocomplete: 'off', maxlength: 14, placeholder: '0', value: g && !g.follows_account ? goalDollars(g.saved_cents) : '' });
  const savedField = h('label', { class: 'field' }, 'Saved so far ($)', saved);
  const hint = h('p', { class: 'muted hint', role: 'status' });
  const showWhere = () => {
    savedField.hidden = Boolean(where.value);
    hint.textContent = where.value ? 'The goal goes up and down with that balance.' : 'Use this when the money sits together with other money.';
  };
  where.onchange = showWhere;
  showWhere();
  const dlg = openFixDialog({
    title: g ? `Edit ${g.name}` : 'Add a savings goal',
    body: h('div', { class: 'bg-fields' },
      h('label', { class: 'field' }, 'What are you saving for?', name),
      h('label', { class: 'field' }, 'Amount you need ($)', target),
      h('label', { class: 'field' }, 'When do you need it? (optional)', date),
      free.length ? h('label', { class: 'field' }, 'How to count what you have saved', where) : null,
      free.length ? hint : null, savedField),
    extra: g ? h('button', { type: 'button', class: 'ghost danger', text: 'Delete', onclick: () => { dlg.close(); removeGoal(g); } }) : null,
    onSave: async () => {
      const body = { name: name.value, target: target.value, date: date.value, account_id: where.value || null };
      if (!where.value && !(g?.follows_account && !saved.value.trim())) body.saved = saved.value;
      await api(g ? `/api/goals/${g.id}/update` : '/api/goals', body);
      await route();
      showMessage(g ? 'Saved.' : 'Goal added.');
    },
  });
}

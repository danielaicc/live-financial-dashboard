// The budget: its page and its Overview panel. Loaded before app.js and uses
// its helpers ($, h, api, money0, ...) and the dialog in categories.js, so
// nothing here may run until a page is shown. All the figures come from
// src/services/budget.js.

const ALL_SPENDING = 'ALL';
const NOT_BUDGETABLE = ['INCOME', 'TRANSFER_IN', 'TRANSFER_OUT', 'NOT_SPENDING', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'BANK_FEES_INTEREST_CHARGE'];
const BUDGET_PANEL_ROWS = 6;
const budgetName = (code) => (code === ALL_SPENDING ? 'All spending' : categoryName(code));
const typedAmount = (cents) => (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/** What to say about a budget: { tone, text }. */
function budgetStatus(line) {
  const left = Math.abs(line.left_cents);
  if (line.status === 'over') return { tone: 'neg', text: `Over by ${left < 100 ? money(left) : money0(left)}` };
  if (line.status === 'within') return { tone: '', text: `Ended with ${money0(left)} left` };
  if (line.status === 'ahead') return { tone: 'warn', text: `Running ahead, could end about ${money0(line.heading_over_cents)} over` };
  return { tone: '', text: `On pace, ${money0(left)} left` };
}

/** The bar: how full it is, and a mark for what is usual by today. */
function budgetBar(line) {
  const share = (cents) => Math.min(100, Math.max(0, (cents / line.budget_cents) * 100));
  const tone = { over: ' bad', ahead: ' warn' }[line.status] ?? '';
  // Once over, or on the last day, the end of the bar says it all.
  const mark = line.status === 'over' || line.is_last_day ? null : line.usual_by_now_cents;
  return h('span', { class: 'bg-bar', 'aria-hidden': 'true' },
    h('span', { class: 'bg-track' }, h('span', { class: `bg-fill${tone}`, style: `width:${share(line.spent_cents)}%` })),
    mark == null ? null : h('span', { class: 'bg-mark', style: `left:${share(mark)}%` }));
}

function budgetRow(line, month, { onChange = null } = {}) {
  const { tone, text } = budgetStatus(line);
  const name = budgetName(line.category);
  const params = { range: 'custom', from: `${month}-01`, to: monthEnd(month), type: 'spending' };
  if (line.category !== ALL_SPENDING) params.category = line.category;
  return h('li', { class: 'bg-row', 'data-category': line.category },
    h('a', { class: 'bg-name', href: `#/transactions?${new URLSearchParams(params)}`, 'aria-label': `${name}: see transactions`, text: name }),
    h('span', { class: 'num bg-amount' }, h('strong', { text: money0(line.spent_cents) }), ` of ${money0(line.budget_cents)}`),
    budgetBar(line),
    h('span', { class: `bg-status ${tone}` }, tone ? icon('alert') : null, text),
    onChange ? h('button', { type: 'button', class: 'small ghost', text: 'Change', 'aria-label': `Change the budget for ${name}`, onclick: () => onChange(line) }) : null);
}

const markNote = () => h('p', { class: 'bg-key muted hint' }, h('span', { class: 'bg-key-mark', 'aria-hidden': 'true' }), 'What is usual by today');

// ---------------------------------------------------------------------------
// The panel on the Overview

async function renderBudgetPanel() {
  const box = $('ov-budget');
  try {
    const b = await api('/api/budget');
    if (!b.is_set) {
      const found = b.suggestions.items.length > 0;
      box.replaceChildren(
        h('p', { class: 'bg-lead', text: found ? 'Set a monthly budget in a minute' : 'Set a monthly budget' }),
        h('p', { class: 'muted hint', text: found ? 'The amounts are already filled in from what you usually spend.' : 'Choose a category and an amount, and see how each month is going.' }),
        h('div', { class: 'actions' }, h('a', { class: 'button small', href: '#/budget', text: found ? 'See suggested amounts' : 'Set a budget' })));
      return;
    }
    const urgency = { over: 0, ahead: 1, on_pace: 2 };
    const lines = [...b.lines].sort((x, y) => urgency[x.status] - urgency[y.status] || y.spent_cents / y.budget_cents - x.spent_cents / x.budget_cents);
    const shown = [...(b.all_spending ? [b.all_spending] : []), ...lines].slice(0, BUDGET_PANEL_ROWS);
    const more = lines.length + (b.all_spending ? 1 : 0) - shown.length;
    const list = h('ul', { class: 'bg-list compact' }, shown.map((l) => budgetRow(l, b.month)));
    box.replaceChildren(...[
      list,
      list.querySelector('.bg-mark') ? markNote() : null,
      more > 0 ? h('p', { class: 'muted hint' }, h('a', { href: '#/budget', text: `${more} more` })) : null].filter(Boolean));
  } catch {
    box.replaceChildren(h('p', { class: 'muted', text: 'The budget could not be loaded right now.' }));
  }
}

// ---------------------------------------------------------------------------
// The page

let budgetMonth = null;

async function renderBudget(params) {
  const current = today().slice(0, 7);
  const asked = params.get('month');
  const month = MONTH_RE.test(asked ?? '') && asked < current ? asked : null;
  budgetMonth = month;
  // This month is left to the server, whose clock may already be a day ahead.
  const b = await api(`/api/budget${month ? `?month=${month}` : ''}`);
  if (budgetMonth !== month) return; // another month was asked for meanwhile
  Welcome.renderLeftOut($('bg-currency'), b);

  const settingUp = b.is_current && !b.is_set;
  const showMonth = (m) => go('budget', { month: m >= current ? null : m });
  $('bg-month').textContent = monthLabel(b.month, true);
  $('bg-prev').onclick = () => showMonth(shiftMonth(b.month, -1));
  $('bg-next').onclick = () => showMonth(shiftMonth(b.month, 1));
  $('bg-prev').disabled = !b.first_month || b.month <= b.first_month;
  $('bg-next').disabled = b.is_current;
  $('bg-add').hidden = !b.is_current || settingUp;
  $('bg-add').onclick = () => editBudget(b);

  $('bg-setup').hidden = !settingUp;
  $('bg-now').hidden = settingUp && !b.first_month;
  $('bg-rest-section').hidden = !b.is_set || !b.not_budgeted.categories.some((c) => c.spent_cents > 0);
  if (settingUp) drawBudgetSetup(b);
  drawBudgetMonth(b);
  drawNotBudgeted(b);
  drawBudgetHistory(b);
}

function drawBudgetMonth(b) {
  const box = $('bg-summary');
  if (!b.is_set) {
    box.replaceChildren(h('p', { class: 'muted', text: `No budget was set for ${monthLabel(b.month, true)}. You spent ${money0(b.spent_cents)}.` }));
    $('bg-lines').replaceChildren();
    $('bg-key').hidden = true;
    return;
  }
  const { budget_cents: budget, spent_cents: spent } = b.totals;
  const left = budget - spent;
  const days = b.is_current ? b.days_in_month - b.day : 0;
  const over = [b.all_spending, ...b.lines].filter((l) => l?.status === 'over').length;
  const ahead = [b.all_spending, ...b.lines].filter((l) => l?.status === 'ahead').length;
  const state = [over ? `${over} over` : null, ahead ? `${ahead} running ahead` : null].filter(Boolean).join(', ');
  box.replaceChildren(
    h('p', { class: `bg-lead big${left < 0 ? ' neg' : ''}`, text: left < 0 ? `${money0(-left)} over budget` : b.is_current ? `${money0(left)} left to spend` : `${money0(left)} under budget` }),
    h('p', { class: 'muted' }, `${money0(spent)} spent of ${money0(budget)} planned`,
      b.is_current ? `, with ${days ? `${plural(days, 'day')} to go` : 'the month ending today'}. ` : '. ',
      state ? `${state}.` : b.is_current ? 'Everything is on pace.' : 'Every category stayed within its budget.'));
  const change = b.is_current ? (line) => editBudget(b, line) : null;
  $('bg-lines').replaceChildren(...[b.all_spending, ...b.lines].filter(Boolean).map((l) => budgetRow(l, b.month, { onChange: change })));
  $('bg-key').hidden = !$('bg-lines').querySelector('.bg-mark');
}

function drawNotBudgeted(b) {
  const rest = b.not_budgeted.categories.filter((c) => c.spent_cents > 0);
  const canAdd = (c) => b.is_current && !['UNCATEGORIZED', 'CARD_INTEREST'].includes(c.category);
  $('bg-rest-total').textContent = money0(b.not_budgeted.spent_cents);
  $('bg-rest').replaceChildren(...rest.map((c) => h('li', {},
    h('span', { text: c.category === 'CARD_INTEREST' ? c.label : budgetName(c.category) }),
    h('strong', { class: 'num', text: money0(c.spent_cents) }),
    canAdd(c) ? h('button', { type: 'button', class: 'small ghost', text: 'Add', 'aria-label': `Add a budget for ${budgetName(c.category)}`, onclick: () => editBudget(b, null, c.category) })
      : c.category === 'UNCATEGORIZED' ? h('a', { class: 'button small ghost', href: '#/categories', text: 'Sort' }) : h('span'))));
}

function drawBudgetHistory(b) {
  const past = b.history.filter((m) => m.month !== b.as_of.slice(0, 7));
  $('bg-history-section').hidden = !past.length;
  $('bg-history').replaceChildren(...past.map((m) => h('li', {},
    h('a', { href: `#/budget?month=${m.month}`, 'aria-current': m.month === b.month ? 'true' : null, text: monthLabel(m.month, true) }),
    h('span', { class: 'num muted', text: `${money0(m.spent_cents)} of ${money0(m.budget_cents)}` }),
    h('strong', { class: `num${m.left_cents < 0 ? ' neg' : ''}`, text: m.left_cents < 0 ? `${money0(-m.left_cents)} over` : `${money0(m.left_cents)} under` }))));
}

// ---------------------------------------------------------------------------
// Setting amounts

/** Saves, shows the page again and offers Undo. */
async function saveBudget(changes, message) {
  const { previous } = await api('/api/budget', { changes });
  await route();
  showMessage(message, false, {
    label: 'Undo',
    run: async () => {
      try {
        await api('/api/budget', { changes: previous });
        await route();
        showMessage('Put back as it was.');
      } catch (err) {
        showMessage(err.message, true);
      }
    },
  });
}

/** The first visit: what the person usually spends, ready to use as it is. */
function drawBudgetSetup(b) {
  const { items, month_count: months } = b.suggestions;
  $('bg-setup-text').textContent = !items.length
    ? 'There is no spending to suggest amounts from yet. Add a bank file first, or choose a category yourself.'
    : `These amounts are ${months ? `your average over the last ${months === 1 ? 'full month' : `${months} full months`}` : 'what you spent in the last 30 days'}, rounded up. Change any you like, or untick the ones you don't want.`;
  const total = $('bg-setup-total');
  const rows = items.map((s) => {
    const name = budgetName(s.category);
    const on = h('input', { type: 'checkbox', checked: s.is_regular });
    const amount = h('input', { inputmode: 'decimal', autocomplete: 'off', maxlength: 14, value: typedAmount(s.amount_cents), 'aria-label': `Monthly budget for ${name} ($)` });
    on.onchange = amount.oninput = add;
    return { category: s.category, on, amount,
      el: h('li', {}, h('label', {}, on, h('span', {}, h('strong', { text: name }), h('small', { class: 'muted', text: s.is_regular ? `usually ${money0(s.average_cents)} a month` : `not every month, ${money0(s.average_cents)} on average` }))),
        h('span', { class: 'bg-money' }, h('span', { 'aria-hidden': 'true', text: '$' }), amount)) };
  });
  function add() {
    const cents = rows.reduce((sum, r) => sum + (r.on.checked ? Math.round(Number(r.amount.value.replace(/[$,\s]/g, '')) * 100) || 0 : 0), 0);
    for (const r of rows) r.amount.disabled = !r.on.checked;
    total.textContent = `${money0(cents)} a month in all`;
    $('bg-setup-save').disabled = !rows.some((r) => r.on.checked);
  }
  $('bg-setup-lines').replaceChildren(...rows.map((r) => r.el));
  $('bg-setup-save').hidden = total.hidden = !items.length;
  if (items.length) add();
  $('bg-setup-own').onclick = () => editBudget(b);
  $('bg-setup-form').onsubmit = (e) => {
    e.preventDefault();
    const chosen = rows.filter((r) => r.on.checked);
    const bad = chosen.find((r) => !r.amount.value.trim());
    if (bad) {
      showMessage(`Enter an amount for ${budgetName(bad.category)}, or untick it.`, true);
      bad.amount.focus();
      return;
    }
    busy($('bg-setup-save'), async () => {
      try {
        await saveBudget(chosen.map((r) => ({ category: r.category, amount: r.amount.value })), 'Your budget is set.');
      } catch (err) {
        showMessage(err.message, true);
      }
    });
  };
}

function budgetCategorySelect(b, current) {
  const taken = new Set(b.lines.map((l) => l.category));
  const free = (c) => !NOT_BUDGETABLE.includes(c) && !taken.has(c);
  const groups = (meta.category_options ?? []).filter((p) => !NOT_BUDGETABLE.includes(p.category));
  const known = groups.some((p) => p.category === current || p.detailed.some((d) => d.category === current));
  const select = h('select', { name: 'category', required: true },
    h('option', { value: '', text: 'Choose a category' }),
    b.all_spending ? null : h('option', { value: ALL_SPENDING, text: 'All spending together' }),
    current && !known ? h('option', { value: current, text: budgetName(current) }) : null,
    groups.map((p) => h('optgroup', { label: p.label },
      free(p.category) ? h('option', { value: p.category, text: `${p.label} (all of it)` }) : null,
      p.detailed.filter((d) => free(d.category)).map((d) => h('option', { value: d.category, text: budgetName(d.category) })))));
  select.value = current ?? '';
  return select;
}

/** Changes a budget (`line`), or adds one, for `category` if given. */
function editBudget(b, line = null, category = null) {
  const name = line ? budgetName(line.category) : null;
  const select = line ? null : budgetCategorySelect(b, category);
  const amount = h('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', maxlength: 14, placeholder: '400', value: line ? typedAmount(line.budget_cents) : '' });
  const hint = h('p', { class: 'muted hint', role: 'status' });
  const showUsual = () => {
    const code = line?.category ?? select.value;
    const usual = b.usual[code];
    hint.textContent = !code ? '' : usual > 0 ? `You usually spend about ${money0(usual)} a month.` : 'Nothing spent here in the last few months.';
  };
  select?.addEventListener('change', showUsual);
  showUsual();
  const dlg = openFixDialog({
    title: line ? `Budget for ${name}` : 'Add a budget',
    sub: 'Counts from this month on. Earlier months keep the budget they had.',
    body: h('div', { class: 'bg-fields' }, select ? h('label', { class: 'field' }, 'Category', select) : null,
      h('label', { class: 'field' }, 'Amount a month ($)', amount), hint),
    extra: line ? h('button', { type: 'button', class: 'ghost danger', text: 'Remove', onclick: async () => {
      dlg.close();
      try {
        await saveBudget([{ category: line.category, amount: null }], `The budget for ${name} is removed.`);
      } catch (err) {
        showMessage(err.message, true);
      }
    } }) : null,
    onSave: () => {
      const code = line?.category ?? select.value;
      if (!code) throw new Error('Choose a category.');
      if (!amount.value.trim()) throw new Error('Enter an amount like 400 or 62.50.');
      return saveBudget([{ category: code, amount: amount.value }], 'Saved.');
    },
  });
  if (line || category) { amount.focus(); amount.select(); }
}

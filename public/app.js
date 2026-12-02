// The web dashboard: overview, reports, interest, cards and groups, loans and
// gifts, and settings. Plain JavaScript, no build step. Views live in the URL
// hash (e.g. #/reports?range=last_month&scope=acct:5), so any view can be
// bookmarked or added to the phone's home screen.

const $ = (id) => document.getElementById(id);
let status = null;
let meta = { accounts: [], groups: [], categories: [], report_types: {} };

// ---------------------------------------------------------------------------
// Formatting and small helpers

const money = (cents, currency = 'USD') =>
  cents == null ? '—' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency });
const money0 = (cents) =>
  cents == null ? '—' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const category = (c) =>
  c ? c.toLowerCase().replace(/_/g, ' ').replace(/^\w/, (s) => s.toUpperCase()) : 'Uncategorized';
const monthLabel = (m, long = false) =>
  new Date(`${m}-15T12:00:00`).toLocaleString('en-US', long ? { month: 'long', year: 'numeric' } : { month: 'short' });

function today() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const addDays = (date, n) => {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + n);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const shiftMonth = (m, n) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};
const monthEnd = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
};

function showMessage(text, isError = false) {
  const el = $('message');
  el.textContent = text;
  el.className = isError ? 'message error' : 'message';
  el.hidden = !text;
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    location.replace('/login.html');
    throw new Error('Please sign in.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function h(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e[k] = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = Boolean(v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : String(c));
  return e;
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function emptyRow(tbody, cols, text) {
  const td = cell(text, 'muted');
  td.colSpan = cols;
  tbody.replaceChildren(h('tr', {}, td));
}

function tile(label, value, sub, className = '') {
  return h('div', { class: `tile ${className}` },
    h('span', { text: label }),
    h('strong', { text: value }),
    sub ? h('small', { class: 'muted', text: sub }) : null);
}

function change(cur, prev) {
  if (!prev) return null;
  const c = (cur - prev) / Math.abs(prev);
  if (!Number.isFinite(c)) return null;
  return { text: `${c > 0 ? '▲' : '▼'} ${Math.abs(Math.round(c * 100))}%`, bad: c > 0 };
}

// ---------------------------------------------------------------------------
// Account pickers (all, all cards, a group, or one account)

const accountName = (id) => meta.accounts.find((a) => a.id === Number(id))?.display_name ?? `Account ${id}`;

function scopeQuery(scope, params = new URLSearchParams()) {
  if (!scope || scope === 'all') return params;
  if (scope === 'cards' || scope === 'cash') params.set('scope', scope);
  else {
    const [kind, id] = scope.split(':');
    if (kind === 'group') params.set('group', id);
    if (kind === 'acct') params.set('accounts', id);
  }
  return params;
}

function fillScopeSelect(select, value, { cardsOnly = false } = {}) {
  const opts = [];
  if (!cardsOnly) opts.push(h('option', { value: 'all', text: 'All accounts' }));
  opts.push(h('option', { value: 'cards', text: 'All cards' }));
  if (!cardsOnly) opts.push(h('option', { value: 'cash', text: 'Bank accounts (checking & savings)' }));
  if (meta.groups.length) {
    opts.push(h('optgroup', { label: 'Your groups' },
      meta.groups.map((g) => h('option', { value: `group:${g.id}`, text: g.name }))));
  }
  const cards = meta.accounts.filter((a) => a.is_card);
  if (cards.length) {
    opts.push(h('optgroup', { label: 'Cards' }, cards.map((a) => h('option', { value: `acct:${a.id}`, text: a.display_name }))));
  }
  const others = meta.accounts.filter((a) => !a.is_card);
  if (others.length && !cardsOnly) {
    opts.push(h('optgroup', { label: 'Other accounts' }, others.map((a) => h('option', { value: `acct:${a.id}`, text: a.display_name }))));
  }
  select.replaceChildren(...opts);
  select.value = value || (cardsOnly ? 'cards' : 'all');
  if (select.value === '') select.value = cardsOnly ? 'cards' : 'all';
}

// ---------------------------------------------------------------------------
// Routing

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [view, query = ''] = raw.split('?');
  return { view: view || 'overview', params: new URLSearchParams(query) };
}

function go(view, params = {}, { replace = false } = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '' && v !== false) q.set(k, v);
  const hash = `#/${view}${q.toString() ? `?${q}` : ''}`;
  if (replace) {
    history.replaceState(null, '', hash);
    route();
  } else {
    location.hash = hash;
  }
}

const VIEWS = {
  overview: renderOverview,
  reports: renderReports,
  interest: renderInterest,
  cards: renderCards,
  loans: renderLoans,
  import: renderImport,
  settings: renderSettings,
};

async function route() {
  const { view, params } = parseHash();
  const name = VIEWS[view] ? view : 'overview';
  for (const v of document.querySelectorAll('.view')) v.hidden = v.dataset.view !== name;
  for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('active', a.dataset.view === name);
  $('env-note').hidden = name !== 'settings';
  try {
    await VIEWS[name](params);
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function loadMeta() {
  meta = await api('/api/meta');
}

// ---------------------------------------------------------------------------
// Overview

async function renderOverview(params) {
  const scope = params.get('scope') || 'all';
  const month = params.get('month') || today().slice(0, 7);
  fillScopeSelect($('ov-scope'), scope);
  $('ov-scope').onchange = (e) => go('overview', { scope: e.target.value, month: params.get('month') });
  $('ov-month').textContent = monthLabel(month, true);
  $('ov-prev').onclick = () => go('overview', { scope, month: shiftMonth(month, -1) });
  $('ov-next').disabled = month >= today().slice(0, 7);
  $('ov-next').onclick = () => go('overview', { scope, month: shiftMonth(month, 1) });

  // First run: nothing to show yet, so say how to get data in.
  $('ov-welcome').hidden = meta.accounts.length > 0;
  $('ov-welcome-link').hidden = !status?.plaidEnabled;

  // Quick chips: all, all cards, your groups, each card.
  const chips = [
    ['all', 'All'], ['cards', 'All cards'],
    ...meta.groups.map((g) => [`group:${g.id}`, g.name]),
    ...meta.accounts.filter((a) => a.is_card).map((a) => [`acct:${a.id}`, a.display_name]),
  ];
  $('ov-chips').replaceChildren(...chips.map(([value, label]) =>
    h('button', { type: 'button', class: `chip${value === scope ? ' active' : ''}`, text: label,
      onclick: () => go('overview', { scope: value, month: params.get('month') }) })));

  const q = scopeQuery(scope);
  q.set('month', month);
  const o = await api(`/api/overview?${q}`);
  const tm = o.this_month;
  const isCurrent = month === today().slice(0, 7);
  const cmp = isCurrent ? tm.last_month_same_point : tm.last_month;

  $('ov-insights').replaceChildren(...o.insights.map((i) => h('li', { class: `insight ${i.level}`, text: i.text })));

  const spendChange = change(tm.spending_cents, cmp.spending_cents);
  const tiles = [];
  if (scope === 'all') {
    tiles.push(tile('Net worth', money0(o.balance_sheet.net_worth_cents),
      `Assets ${money0(o.balance_sheet.total_assets_cents)} · Debt ${money0(o.balance_sheet.total_debt_cents)}`));
  }
  if (scope === 'all' || scope === 'cash' || o.selection.cash_cents) tiles.push(tile('Cash', money0(o.selection.cash_cents)));
  if (o.selection.cards) {
    tiles.push(tile('Card balances', money0(o.selection.card_debt_cents),
      o.selection.utilization != null ? `${pct(o.selection.utilization)} of ${money0(o.selection.credit_limit_cents)} limit used` : null,
      o.selection.utilization >= 0.7 ? 'bad' : ''));
  }
  tiles.push(tile(isCurrent ? 'Spent so far' : 'Spent', money0(tm.spending_cents),
    spendChange ? `${spendChange.text} vs ${isCurrent ? 'same point last month' : 'last month'}` : `Last month ${money0(tm.last_month.spending_cents)}`,
    spendChange?.bad ? 'bad' : spendChange ? 'good' : ''));
  tiles.push(tile('Income', money0(tm.income_cents), `Net ${money0(tm.net_cents)}`));
  tiles.push(tile('Interest & fees', money0(tm.interest_and_fees_cents),
    `This year ${money0(o.year_to_date.interest_and_fees_cents)} · 12 mo ${money0(o.last_12_months.interest_and_fees_cents)}`,
    tm.interest_and_fees_cents > 0 ? 'bad' : ''));
  $('ov-tiles').replaceChildren(...tiles);

  Charts.bars($('ov-trend'), {
    labels: o.months.map((m) => monthLabel(m.month)),
    series: [
      { name: 'Spending', stack: 'out', className: 'c-spend', values: o.months.map((m) => m.spending_cents - m.interest_cents - m.fees_cents) },
      { name: 'Interest & fees', stack: 'out', className: 'c-interest', values: o.months.map((m) => m.interest_cents + m.fees_cents) },
      { name: 'Income', stack: 'in', className: 'c-income', values: o.months.map((m) => m.income_cents) },
    ],
    onClick: (i) => go('reports', { range: 'custom', from: `${o.months[i].month}-01`, to: monthEnd(o.months[i].month), scope }),
  });

  Charts.hbars($('ov-categories'), o.categories.filter((c) => c.spending_cents > 0).map((c) => ({
    label: c.label, value: c.spending_cents, compare: c.last_month_cents,
    onClick: () => go('reports', { range: 'custom', from: `${month}-01`, to: monthEnd(month), scope, category: c.category, type: 'spending' }),
  })));
  Charts.hbars($('ov-merchants'), o.top_merchants.filter((m) => m.spending_cents > 0).map((m) => ({
    label: m.merchant, value: m.spending_cents, note: `${m.transaction_count} transaction${m.transaction_count === 1 ? '' : 's'}`,
    onClick: () => go('reports', { range: 'custom', from: `${month}-01`, to: monthEnd(month), scope, text: m.merchant }),
  })));

  $('ov-cards-section').hidden = !o.cards.length;
  $('ov-cards').replaceChildren(...o.cards.map((c) => {
    const d = c.card_details || {};
    const used = h('td', {}, c.utilization == null ? '—' : h('div', { class: 'util' },
      h('div', { class: `util-fill${c.utilization >= 0.9 ? ' bad' : c.utilization >= 0.7 ? ' warn' : ''}`, style: `width:${Math.min(100, c.utilization * 100)}%` }),
      h('span', { text: pct(c.utilization) })));
    return h('tr', { class: 'clickable', title: 'Focus on this card', onclick: () => go('overview', { scope: `acct:${c.id}`, month: params.get('month') }) },
      cell(c.display_name),
      cell(money(c.balance_cents), 'num'),
      used,
      cell(d.purchase_apr != null ? `${d.purchase_apr.toFixed(2)}%` : '—', 'num'),
      cell(money(d.minimum_payment_cents), 'num'),
      cell(d.next_payment_due_date ?? '—'),
      cell(money(c.interest_this_month_cents), c.interest_this_month_cents > 0 ? 'num neg' : 'num'),
      cell(money(c.interest_12m_cents), c.interest_12m_cents > 0 ? 'num neg' : 'num'));
  }));

  renderTxRows($('ov-recent'), o.recent_transactions, 5, 'No transactions this month yet.');
  $('ov-see-all').href = `#/reports?${new URLSearchParams({ range: 'custom', from: `${month}-01`, to: monthEnd(month), scope })}`;
}

function renderTxRows(tbody, transactions, cols, emptyText, { append = false } = {}) {
  if (!transactions.length && !append) return emptyRow(tbody, cols, emptyText);
  const rows = transactions.map((t) => {
    const kind = t.kind === 'interest' ? 'Interest'
      : t.kind === 'fee' ? `Fee · ${category((t.category_detailed || '').replace('BANK_FEES_', ''))}`
        : category(t.category_primary);
    const tr = h('tr', { class: t.pending ? 'pending' : '' },
      cell(t.date),
      cell(`${t.merchant_name || t.description}${t.pending ? ' (pending)' : ''}`, 'desc'),
      cell(kind),
      cell(t.account_name),
      cell(money(t.amount_cents, t.currency), t.amount_cents > 0 ? 'num pos' : 'num'));
    tr.title = t.description;
    return tr;
  });
  if (append) tbody.append(...rows);
  else tbody.replaceChildren(...rows);
}

// ---------------------------------------------------------------------------
// Reports

const RANGES = {
  this_month: () => ({ from: `${today().slice(0, 7)}-01`, to: today() }),
  last_month: () => { const m = shiftMonth(today().slice(0, 7), -1); return { from: `${m}-01`, to: monthEnd(m) }; },
  last_30: () => ({ from: addDays(today(), -29), to: today() }),
  last_90: () => ({ from: addDays(today(), -89), to: today() }),
  ytd: () => ({ from: `${today().slice(0, 4)}-01-01`, to: today() }),
  last_year: () => { const y = Number(today().slice(0, 4)) - 1; return { from: `${y}-01-01`, to: `${y}-12-31` }; },
  last_12m: () => ({ from: `${shiftMonth(today().slice(0, 7), -11)}-01`, to: today() }),
  all: () => ({ from: '', to: '' }),
};
const REPORT_FIELDS = ['range', 'from', 'to', 'scope', 'type', 'category', 'text', 'min', 'max', 'direction', 'sort', 'detailed'];
let reportOffset = 0;

function reportState(params) {
  const s = Object.fromEntries(REPORT_FIELDS.map((k) => [k, params.get(k) || '']));
  s.range ||= (s.from || s.to ? 'custom' : 'this_month');
  if (s.range !== 'custom') Object.assign(s, (RANGES[s.range] ?? RANGES.this_month)());
  s.scope ||= 'all';
  s.type ||= 'all';
  s.sort ||= 'date_desc';
  return s;
}

function reportQuery(s, extra = {}) {
  const q = scopeQuery(s.scope);
  for (const k of ['from', 'to', 'type', 'category', 'text', 'min', 'max', 'direction', 'sort']) if (s[k]) q.set(k, s[k]);
  if (s.detailed) q.set('detailed', '1');
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return q;
}

function setupReportControls(s) {
  $('rp-range').value = s.range;
  $('rp-from').value = s.from;
  $('rp-to').value = s.to;
  fillScopeSelect($('rp-scope'), s.scope);
  $('rp-type').replaceChildren(...Object.entries(meta.report_types).map(([v, label]) => h('option', { value: v, text: label })));
  $('rp-type').value = s.type;
  $('rp-category').replaceChildren(h('option', { value: '', text: 'All categories' }),
    ...meta.categories.map((c) => h('optgroup', { label: c.label },
      h('option', { value: c.category, text: c.detailed.length ? `All ${c.label.toLowerCase()}` : c.label }),
      c.detailed.length ? c.detailed.map((d) => h('option', { value: d.category, text: d.label })) : null)));
  $('rp-category').value = s.category;
  $('rp-text').value = s.text;
  $('rp-min').value = s.min;
  $('rp-max').value = s.max;
  $('rp-direction').value = s.direction;
  $('rp-sort').value = s.sort;
  $('rp-detailed').checked = Boolean(s.detailed);

  const update = (patch) => go('reports', { ...s, ...patch }, { replace: true });
  $('rp-range').onchange = (e) => {
    const range = e.target.value;
    update(range === 'custom' ? { range } : { range, from: '', to: '' });
  };
  $('rp-from').onchange = (e) => update({ range: 'custom', from: e.target.value });
  $('rp-to').onchange = (e) => update({ range: 'custom', to: e.target.value });
  $('rp-scope').onchange = (e) => update({ scope: e.target.value });
  $('rp-type').onchange = (e) => update({ type: e.target.value });
  $('rp-category').onchange = (e) => update({ category: e.target.value });
  $('rp-direction').onchange = (e) => update({ direction: e.target.value });
  $('rp-sort').onchange = (e) => update({ sort: e.target.value });
  $('rp-detailed').onchange = (e) => update({ detailed: e.target.checked ? '1' : '' });
  let timer;
  const typed = (key) => (e) => {
    clearTimeout(timer);
    timer = setTimeout(() => update({ [key]: e.target.value.trim() }), 600);
  };
  $('rp-text').oninput = typed('text');
  $('rp-min').oninput = typed('min');
  $('rp-max').oninput = typed('max');
  $('rp-reset').onclick = () => go('reports', {}, { replace: true });
}

async function renderReports(params) {
  const s = reportState(params);
  setupReportControls(s);
  reportOffset = 0;
  const r = await api(`/api/report?${reportQuery(s, { limit: 100 })}`);
  $('rp-csv').href = `/api/report.csv?${reportQuery(s)}`;
  const sum = r.summary;
  const typeName = meta.report_types[s.type] || 'Transactions';
  $('rp-tiles').replaceChildren(
    tile('Spending', money0(sum.spending_cents), sum.months ? `${money0(sum.avg_monthly_spending_cents)} a month on average` : null),
    tile('Income', money0(sum.income_cents)),
    tile('Net', money0(sum.net_cents), null, sum.net_cents < 0 ? 'bad' : 'good'),
    tile('Interest', money0(sum.interest_cents), null, sum.interest_cents > 0 ? 'bad' : ''),
    tile('Fees', money0(sum.fees_cents), null, sum.fees_cents > 0 ? 'bad' : ''),
    tile('Transactions', sum.transaction_count.toLocaleString(),
      sum.first_date ? `${sum.first_date} to ${sum.last_date}` : 'None match'),
  );

  Charts.bars($('rp-months'), {
    labels: r.by_month.map((m) => monthLabel(m.month) + (r.by_month.length > 12 ? ` ${m.month.slice(2, 4)}` : '')),
    series: [
      { name: 'Spending', stack: 'out', className: 'c-spend', values: r.by_month.map((m) => m.spending_cents - m.interest_cents - m.fees_cents) },
      { name: 'Interest & fees', stack: 'out', className: 'c-interest', values: r.by_month.map((m) => m.interest_cents + m.fees_cents) },
      { name: 'Income', stack: 'in', className: 'c-income', values: r.by_month.map((m) => m.income_cents) },
    ],
    onClick: (i) => go('reports', { ...s, range: 'custom', from: `${r.by_month[i].month}-01`, to: monthEnd(r.by_month[i].month) }),
  });

  Charts.hbars($('rp-categories'), r.by_category.filter((c) => c.spending_cents > 0).map((c) => ({
    label: c.label, value: c.spending_cents,
    note: `${Math.round(c.share * 100)}% · ${c.transaction_count} transactions`,
    onClick: () => go('reports', { ...s, category: c.category }),
  })));

  if (!r.by_account.length) emptyRow($('rp-accounts'), 5, 'No matching transactions.');
  else {
    $('rp-accounts').replaceChildren(...r.by_account.map((a) => h('tr', {
      class: 'clickable', title: 'Show only this account', onclick: () => go('reports', { ...s, scope: `acct:${a.account_id}` }),
    },
    cell(a.display_name),
    cell(money(a.spending_cents), 'num'),
    cell(money(a.income_cents), 'num'),
    cell(money(a.interest_cents), a.interest_cents > 0 ? 'num neg' : 'num'),
    cell(money(a.fees_cents), a.fees_cents > 0 ? 'num neg' : 'num'))));
  }

  Charts.hbars($('rp-merchants'), r.top_merchants.filter((m) => m.spending_cents > 0).map((m) => ({
    label: m.merchant, value: m.spending_cents, note: `${m.transaction_count} transactions`,
    onClick: () => go('reports', { ...s, text: m.merchant }),
  })));

  $('rp-tx-title').textContent = `${typeName} (${sum.transaction_count.toLocaleString()})`;
  renderTxRows($('rp-transactions'), r.transactions, 5, 'No transactions match these filters.');
  reportOffset = r.transactions.length;
  $('rp-more').hidden = reportOffset >= sum.transaction_count;
  $('rp-more').onclick = async () => {
    const more = await api(`/api/report?${reportQuery(s, { limit: 200, offset: reportOffset })}`);
    renderTxRows($('rp-transactions'), more.transactions, 5, '', { append: true });
    reportOffset += more.transactions.length;
    $('rp-more').hidden = reportOffset >= sum.transaction_count || !more.transactions.length;
  };
}

// ---------------------------------------------------------------------------
// Interest and fees

async function renderInterest(params) {
  const scope = params.get('scope') || 'cards';
  const range = params.get('range') || 'last_12m';
  fillScopeSelect($('in-scope'), scope, { cardsOnly: true });
  $('in-range').value = range;
  $('in-scope').onchange = (e) => go('interest', { scope: e.target.value, range });
  $('in-range').onchange = (e) => go('interest', { scope, range: e.target.value });

  const { from, to } = (RANGES[range] ?? RANGES.last_12m)();
  const q = scopeQuery(scope);
  q.set('from', from || '2000-01-01');
  if (to) q.set('to', to);
  if (range === 'all') {
    const first = await api(`/api/report?${scopeQuery(scope, new URLSearchParams({ type: 'interest_fees', sort: 'date_asc', limit: 1 }))}`);
    q.set('from', first.summary.first_date || today());
  }
  const r = await api(`/api/interest?${q}`);

  const needsOk = meta.accounts.some((a) => a.is_card && a.card_details?.status === 'consent_required');
  $('in-apr-note').hidden = !needsOk;
  $('in-apr-note').replaceChildren('Interest rates (APR), minimum payments and due dates are not turned on yet for some cards. ',
    h('a', { href: '#/settings', text: 'Turn them on in Settings' }), ' (a one-time OK in Plaid; it does not use a new connection).');

  $('in-tiles').replaceChildren(
    tile('Interest paid', money0(r.totals.interest_cents), `${r.from} to ${r.to}`, r.totals.interest_cents > 0 ? 'bad' : ''),
    tile('Fees', money0(r.totals.fees_cents), null, r.totals.fees_cents > 0 ? 'bad' : ''),
    tile('Average a month', money0(r.totals.avg_monthly_interest_cents), 'interest'),
    tile('Yearly pace', money0(r.totals.pace_per_year_cents), 'if the last 3 full months continue', r.totals.pace_per_year_cents > 0 ? 'bad' : ''),
  );

  const cardsWithCharges = r.by_card.filter((c) => c.total_cents > 0);
  Charts.bars($('in-chart'), {
    labels: r.by_month.map((m) => monthLabel(m.month) + (r.by_month.length > 12 ? ` ${m.month.slice(2, 4)}` : '')),
    series: cardsWithCharges.map((c, i) => ({
      name: c.display_name, stack: 'all', className: `c-s${i % 6}`,
      values: c.series.map((x) => x.interest_cents + x.fees_cents),
    })),
    onClick: (i) => go('reports', { range: 'custom', from: `${r.by_month[i].month}-01`, to: monthEnd(r.by_month[i].month), scope, type: 'interest_fees' }),
  });
  $('in-legend').replaceChildren(...cardsWithCharges.map((c, i) => h('span', {}, h('span', { class: `sw c-s${i % 6}` }), c.display_name)));

  if (!r.by_card.length) emptyRow($('in-cards'), 7, 'No interest or fees in this period.');
  else {
    $('in-cards').replaceChildren(...r.by_card.map((c) => h('tr', {
      class: 'clickable', title: 'See these charges', onclick: () => go('reports', { range: 'custom', from: r.from, to: r.to, scope: `acct:${c.account_id}`, type: 'interest_fees' }),
    },
    cell(c.display_name),
    cell(c.purchase_apr != null ? `${c.purchase_apr.toFixed(2)}%` : 'not shared yet', 'num'),
    cell(money(c.balance_cents), 'num'),
    cell(money(c.interest_cents), c.interest_cents > 0 ? 'num neg' : 'num'),
    cell(money(c.fees_cents), c.fees_cents > 0 ? 'num neg' : 'num'),
    cell(money(c.pace_per_year_cents), 'num'),
    cell(String(c.months_with_interest), 'num'))));
  }

  if (!r.charges.length) emptyRow($('in-charges'), 5, 'No interest or fees in this period.');
  else {
    $('in-charges').replaceChildren(...r.charges.map((t) => h('tr', {},
      cell(t.date), cell(t.description, 'desc'), cell(t.kind === 'interest' ? 'Interest' : 'Fee'), cell(t.account_name),
      cell(money(t.amount_cents), t.amount_cents < 0 ? 'num neg' : 'num pos'))));
  }
}

// ---------------------------------------------------------------------------
// Cards and groups

async function renderCards() {
  await loadMeta();
  $('cd-accounts').replaceChildren(...meta.accounts.map((a) => {
    const input = h('input', { value: a.nickname ?? '', placeholder: a.display_name, maxlength: 40, class: 'nickname', 'aria-label': `Short name for ${a.name}` });
    input.onchange = async () => {
      try {
        await api(`/api/accounts/${a.id}/nickname`, { nickname: input.value });
        showMessage(input.value.trim() ? `Saved "${input.value.trim()}".` : 'Short name removed.');
        await loadMeta();
        renderCards();
      } catch (err) {
        showMessage(err.message, true);
      }
    };
    input.onkeydown = (e) => { if (e.key === 'Enter') input.blur(); };
    return h('tr', {},
      cell(a.institution),
      cell(`${a.name}${a.mask ? ` ••${a.mask}` : ''}`),
      h('td', {}, input),
      cell(money(a.balance_cents), 'num'),
      cell(a.credit_limit_cents != null ? money(a.credit_limit_cents) : '', 'num'),
      cell(a.groups.map((g) => g.name).join(', ')));
  }));

  const checkList = (selected = []) => h('div', { class: 'check-list' }, meta.accounts.map((a) =>
    h('label', {}, h('input', { type: 'checkbox', value: String(a.id), checked: selected.includes(a.id) }), ` ${a.display_name}`)));
  const chosen = (root) => [...root.querySelectorAll('input[type=checkbox]:checked')].map((x) => Number(x.value));

  $('cd-groups').replaceChildren(...(meta.groups.length ? meta.groups.map((g) => {
    const name = h('input', { value: g.name, maxlength: 40, 'aria-label': 'Group name', class: 'group-name' });
    const list = checkList(g.account_ids);
    return h('div', { class: 'group-card' },
      name, list,
      h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'primary', text: 'Save', onclick: async () => {
          try {
            await api(`/api/groups/${g.id}/update`, { name: name.value, accountIds: chosen(list) });
            showMessage(`Saved group "${name.value.trim()}".`);
            renderCards();
          } catch (err) { showMessage(err.message, true); }
        } }),
        h('button', { type: 'button', text: 'Delete', onclick: async () => {
          if (!confirm(`Delete the group "${g.name}"? The accounts themselves stay as they are.`)) return;
          try {
            await api(`/api/groups/${g.id}/delete`, {});
            showMessage('Group deleted.');
            renderCards();
          } catch (err) { showMessage(err.message, true); }
        } })));
  }) : [h('p', { class: 'muted', text: 'No groups yet. Create one below.' })]));

  const form = $('cd-new');
  form.querySelector('[data-accounts]').replaceChildren(checkList([]));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('/api/groups', { name: form.elements.name.value, accountIds: chosen(form) });
      showMessage(`Created group "${form.elements.name.value.trim()}".`);
      form.reset();
      $('cd-new-wrap').open = false;
      renderCards();
    } catch (err) {
      showMessage(err.message, true);
    }
  };
}

// ---------------------------------------------------------------------------
// Loans and gifts (entered by hand)

async function renderLoans() {
  const { summary } = await api('/api/accounts');
  await renderManualEntries(summary.netCashCents);
}

async function renderManualEntries(netCashCents) {
  const { summary, entries } = await api('/api/manual-entries');
  $('me-owed').textContent = money(summary.loansOutstandingCents);
  $('me-gifts').textContent = money(summary.giftsTotalCents);
  $('me-net').textContent = money(netCashCents - summary.loansOutstandingCents);

  $('me-people').replaceChildren(...summary.byCounterparty.map((p) => {
    const parts = [];
    if (p.outstandingCents) parts.push(`owe ${money(p.outstandingCents)}`);
    if (p.repaidCents) parts.push(`repaid ${money(p.repaidCents)}`);
    if (p.giftsCents) parts.push(`gifts ${money(p.giftsCents)}`);
    return h('li', { text: `${p.counterparty}: ${parts.join(', ') || 'nothing owed'}` });
  }));
  $('me-people-list').replaceChildren(...summary.byCounterparty.map((p) => h('option', { value: p.counterparty })));

  if (entries.length === 0) return emptyRow($('manual-entries'), 7, 'No loans or gifts yet. Use "Add a loan or gift" above.');
  $('manual-entries').replaceChildren(...entries.map((e) => {
    const actions = h('td', { class: 'row-actions' });
    if (e.type === 'loan' && e.outstanding_cents > 0) {
      actions.append(h('button', { type: 'button', text: 'Record repayment', onclick: () => recordRepayment(e) }));
    }
    actions.append(h('button', { type: 'button', text: 'Delete', onclick: () => deleteEntry(e) }));
    return h('tr', {},
      cell(e.date),
      h('td', {}, h('span', { class: `tag ${e.type}`, text: e.type === 'loan' ? 'Loan' : 'Gift' })),
      cell(e.counterparty),
      cell(`${e.description}${e.category ? ` · ${category(e.category)}` : ''}`),
      cell(money(e.amount_cents, e.currency), 'num'),
      cell(e.type === 'loan' ? money(e.outstanding_cents, e.currency) : '', 'num'),
      actions);
  }));
}

async function recordRepayment(entry) {
  const amount = prompt(`How much did you pay back to ${entry.counterparty}? Still owed: ${money(entry.outstanding_cents)}`);
  if (!amount) return;
  const date = prompt('Date of the repayment (YYYY-MM-DD)', today());
  if (!date) return;
  try {
    await api(`/api/manual-entries/${entry.id}/repayments`, { amount, date });
    showMessage('Repayment saved.');
    renderLoans();
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function deleteEntry(entry) {
  if (!confirm(`Delete "${entry.description}" (${money(entry.amount_cents)} from ${entry.counterparty})? This also removes its repayments.`)) return;
  try {
    await api(`/api/manual-entries/${entry.id}/delete`, {});
    showMessage('Entry deleted.');
    renderLoans();
  } catch (err) {
    showMessage(err.message, true);
  }
}

$('me-form').date.value = today();
$('me-form').onsubmit = async (event) => {
  event.preventDefault();
  const form = event.target;
  const body = Object.fromEntries(new FormData(form));
  try {
    await api('/api/manual-entries', body);
    showMessage(`Saved ${body.type} from ${body.counterparty}.`);
    form.reset();
    form.date.value = today();
    renderLoans();
  } catch (err) {
    showMessage(err.message, true);
  }
};

// ---------------------------------------------------------------------------
// Import older history from bank files

const FORMAT_NAMES = {
  chase_card_csv: 'Chase credit card CSV',
  chase_bank_csv: 'Chase checking/savings CSV',
  bofa_card_csv: 'Bank of America credit card CSV',
  bofa_bank_csv: 'Bank of America checking/savings CSV',
  wells_fargo_csv: 'Wells Fargo CSV',
  capital_one_card_csv: 'Capital One credit card CSV',
  capital_one_bank_csv: 'Capital One 360 CSV',
  amex_csv: 'American Express CSV',
  citi_csv: 'Citi CSV',
  discover_card_csv: 'Discover CSV',
  apple_card_csv: 'Apple Card CSV',
  us_bank_csv: 'U.S. Bank CSV',
  generic_csv: 'Bank CSV',
  ofx: 'QFX/OFX',
};

// Accounts you added yourself (no bank connection): list, add, update, delete.
function renderOwnAccounts() {
  const own = meta.accounts.filter((a) => a.connection_id == null);
  const kinds = meta.account_kinds || [];
  if (!own.length) emptyRow($('im-accounts'), 5, 'None yet. Use "Add an account" below if your bank is not linked in Settings.');
  else {
    $('im-accounts').replaceChildren(...own.map((a) => h('tr', {},
      cell(a.institution),
      cell(a.display_name),
      cell(a.is_card ? 'Credit card' : category(a.subtype || a.type)),
      cell(money(a.balance_cents), 'num'),
      h('td', { class: 'row-actions' },
        h('button', { type: 'button', text: 'Set balance', onclick: async () => {
          const balance = prompt(`Balance today for ${a.display_name}${a.kind === 'liability' ? ' (what you owe)' : ''}`);
          if (!balance) return;
          try {
            await api(`/api/accounts/${a.id}/balance`, { balance });
            await loadMeta();
            renderOwnAccounts();
          } catch (err) { showMessage(err.message, true); }
        } }),
        h('button', { type: 'button', text: 'Delete', onclick: async () => {
          if (!confirm(`Delete ${a.display_name} and every transaction imported into it?`)) return;
          try {
            const r = await api(`/api/accounts/${a.id}/delete`, {});
            showMessage(`Deleted, along with ${r.transactions} transactions.`);
            await loadMeta();
            renderImport();
          } catch (err) { showMessage(err.message, true); }
        } })))));
  }
  const kind = $('im-account-kind');
  if (!kind.options.length) kind.replaceChildren(...kinds.map((k) => h('option', { value: k.value, text: k.label })));
  $('im-account-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
      await api('/api/accounts', Object.fromEntries(new FormData(form)));
      showMessage('Account added. Now drop its bank file above.');
      form.reset();
      $('im-account-wrap').open = false;
      await loadMeta();
      renderOwnAccounts();
    } catch (err) {
      showMessage(err.message, true);
    }
  };
}

async function renderImport() {
  renderOwnAccounts();
  const { imports } = await api('/api/imports');
  if (!imports.length) emptyRow($('im-history'), 6, 'Nothing imported yet.');
  else {
    $('im-history').replaceChildren(...imports.map((b) => h('tr', {},
      cell(new Date(`${b.created_at}Z`).toLocaleDateString()),
      cell(b.filename, 'desc'),
      cell(accountName(b.account_id)),
      cell(b.first_date ? `${b.first_date} to ${b.last_date}` : ''),
      cell(String(b.still_present), 'num'),
      h('td', { class: 'row-actions' }, h('button', { type: 'button', text: 'Undo', onclick: async () => {
        if (!confirm(`Remove the ${b.still_present} transactions added from "${b.filename}"?`)) return;
        try {
          const r = await api(`/api/imports/${b.id}/undo`, {});
          showMessage(`Removed ${r.removed} transactions.`);
          renderImport();
        } catch (err) { showMessage(err.message, true); }
      } })))));
  }
  $('im-file').onchange = (e) => {
    for (const f of e.target.files) previewFile(f);
    e.target.value = '';
  };
  const drop = $('im-drop');
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    for (const f of e.dataTransfer.files) previewFile(f);
  };
}

async function previewFile(file) {
  const box = h('div', { class: 'import-card' }, h('strong', { text: file.name }), h('p', { class: 'muted', text: 'Reading…' }));
  $('im-previews').prepend(box);
  if (file.size > 12 * 1024 * 1024) {
    box.replaceChildren(h('strong', { text: file.name }), h('p', { class: 'error', text: 'That file is too big. Download a shorter date range.' }));
    return;
  }
  const content = await file.text();
  const show = async (accountId) => {
    try {
      const p = await api('/api/import/preview', { filename: file.name, content, accountId });
      const select = h('select', { 'aria-label': 'Account' },
        h('option', { value: '', text: 'Pick the account…' }),
        meta.accounts.map((a) => h('option', { value: String(a.id), text: a.display_name })));
      select.value = p.account_id != null ? String(p.account_id) : '';
      select.onchange = () => show(select.value || null);
      const lines = [];
      lines.push(`${FORMAT_NAMES[p.format] || p.format}${p.bank && p.format === 'ofx' ? ` from ${p.bank}` : ''} · ${p.rows_in_file} transactions` +
        (p.first_date ? ` from ${p.first_date} to ${p.last_date}` : ''));
      if (p.account_id != null && p.suggested_account_id === p.account_id) lines.push(`Matched to this account by ${p.suggestion_reason}.`);
      else if (p.account_id == null && !meta.accounts.length) lines.push('Add the account this file belongs to first, under "Your own accounts" below, then drop the file again.');
      else if (p.account_id == null) lines.push(`Which account is this? (${p.suggestion_reason}) If it is not in the list, add it under "Your own accounts" below.`);
      const counts = p.account_id == null ? null : h('ul', { class: 'import-counts' },
        h('li', {}, h('strong', { text: String(p.new_count) }), ' new, will be added'),
        h('li', {}, h('strong', { text: String(p.already_synced) }), ` already synced from the bank${p.plaid_history_starts ? ` (bank history starts ${p.plaid_history_starts})` : ''}`),
        h('li', {}, h('strong', { text: String(p.already_imported) }), ' already imported before'));
      const sample = p.sample?.length ? h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', { text: 'Date' }), h('th', { text: 'Description' }), h('th', { text: 'Category' }), h('th', { class: 'num', text: 'Amount' }))),
        h('tbody', {}, p.sample.map((r) => h('tr', {}, cell(r.date), cell(r.description, 'desc'),
          cell(r.category_detailed === 'BANK_FEES_INTEREST_CHARGE' ? 'Interest' : category(r.category_primary)),
          cell(money(r.amount_cents), r.amount_cents > 0 ? 'num pos' : 'num')))))) : null;
      const go = h('button', { type: 'button', class: 'primary', text: p.new_count ? `Import ${p.new_count} transactions` : 'Nothing new to import',
        disabled: !p.new_count || p.account_id == null,
        onclick: async () => {
          go.disabled = true;
          try {
            const r = await api('/api/import/commit', { filename: file.name, content, accountId: select.value });
            box.replaceChildren(h('strong', { text: file.name }),
              h('p', { class: 'pos', text: `Added ${r.added} transactions to ${accountName(r.account_id)}.` }));
            renderImport();
          } catch (err) {
            showMessage(err.message, true);
            go.disabled = false;
          }
        } });
      box.replaceChildren(...[h('strong', { text: file.name }), ...lines.map((t) => h('p', { class: 'muted', text: t })),
        h('label', { class: 'picker' }, 'Account ', select), counts, sample,
        p.skipped_lines?.length ? h('p', { class: 'muted', text: `Skipped unreadable lines: ${p.skipped_lines.join(', ')}` }) : null,
        h('div', { class: 'actions' }, go, h('button', { type: 'button', text: 'Remove', onclick: () => box.remove() }))].filter(Boolean));
    } catch (err) {
      box.replaceChildren(h('strong', { text: file.name }), h('p', { class: 'error', text: err.message }),
        h('button', { type: 'button', text: 'Remove', onclick: () => box.remove() }));
    }
  };
  show(null);
}

// ---------------------------------------------------------------------------
// Settings: bank connections and interest-rate permission

async function loadStatus() {
  status = await api('/api/status');
  const badge = $('env-badge');
  const isProd = status.environment === 'production';
  badge.textContent = !status.plaidEnabled ? 'Bank files only' : isProd ? 'Real accounts' : 'Sandbox: test data';
  badge.className = isProd ? 'badge production' : 'badge';
  $('env-note').textContent = !status.plaidEnabled
    ? ''
    : !isProd
      ? 'Sandbox mode. In Plaid Link pick any bank and log in with username user_good and password pass_good. Nothing here is real, and it does not count against any Plaid limit.'
      : status.connectionLimit
        ? `Plaid connections used: ${status.productionConnectionsUsed} of ${status.connectionLimit} (lifetime limit on Plaid's free plan; removing one does not give it back).`
        : '';
}

async function renderSettings() {
  await loadStatus();
  const syncedText = (c) => `${c.account_count} accounts · last synced ${c.last_synced_at ? new Date(`${c.last_synced_at}Z`).toLocaleString() : 'never'}`;
  $('plaid-off').hidden = status.plaidEnabled;
  $('link-btn').hidden = !status.plaidEnabled;
  $('sync-btn').hidden = !status.plaidEnabled && !status.connections.length;
  $('apr-section').hidden = !status.connections.length;
  if (!status.connections.length) {
    $('connections').replaceChildren(...(status.plaidEnabled ? [h('li', { class: 'muted', text: 'No banks linked yet. Click "Add account".' })] : []));
  } else {
    $('connections').replaceChildren(...status.connections.map((c) => {
      const right = h('div');
      if (c.status !== 'active') {
        right.append(h('span', { class: `status-${c.status}`, text: c.status === 'needs_reauth' ? 'Needs login ' : `Error: ${c.last_error_code || c.last_error_message} ` }));
        if (c.status === 'needs_reauth') right.append(h('button', { type: 'button', text: 'Reconnect', onclick: () => openLink(c.id) }));
      } else {
        right.append(h('span', { class: 'pos', text: 'Working' }));
      }
      return h('li', {}, h('div', {}, h('strong', { text: c.institution_name || 'Unknown bank' }), h('div', { class: 'muted', text: syncedText(c) })), right);
    }));
  }
  $('sync-btn').disabled = status.connections.length === 0;

  $('apr-connections').replaceChildren(...status.connections.map((c) => {
    const right = h('div');
    if (c.liabilities_status === 'ok') right.append(h('span', { class: 'pos', text: 'On' }));
    else if (c.liabilities_status === 'unavailable' || c.liabilities_status === 'not_enabled') right.append(h('span', { class: 'muted', text: 'Not available' }));
    else {
      right.append(h('button', { type: 'button', class: 'primary', text: 'Turn on interest rates',
        onclick: () => openLink(c.id, { addProducts: ['liabilities'] }) }));
    }
    return h('li', {}, h('div', {}, h('strong', { text: c.institution_name || 'Unknown bank' }),
      h('div', { class: 'muted', text: c.liabilities_status_text || 'Not checked yet. It is checked on the next sync.' })), right);
  }));
}

$('sync-btn').onclick = async () => {
  $('sync-btn').disabled = true;
  showMessage('Syncing…');
  try {
    const { results } = await api('/api/sync', {});
    const failed = results.filter((r) => !r.ok);
    const added = results.reduce((n, r) => n + (r.added || 0), 0);
    showMessage(failed.length
      ? `${failed.length} connection(s) had a problem; see the list above.`
      : `Synced. ${added} new transactions.`, failed.length > 0);
  } catch (err) {
    showMessage(err.message, true);
  } finally {
    await loadMeta();
    route();
  }
};
$('link-btn').onclick = () => openLink();

// Opens Plaid Link. With connectionId it repairs that connection (or, with
// addProducts, asks it for an extra permission) instead of adding one.
async function openLink(connectionId, { addProducts } = {}) {
  const repairing = connectionId != null;
  if (!repairing && status.environment === 'production') {
    const linked = status.connections.map((c) => c.institution_name).filter(Boolean);
    const ok = confirm(
      (status.connectionLimit
        ? `This links a REAL bank login and uses 1 of your ${status.connectionLimit} lifetime Plaid connections (${status.productionConnectionsUsed} used so far).\n\n`
        : 'This links a REAL bank login. Depending on your Plaid plan, each linked bank may count toward a limit or a fee.\n\n') +
      (linked.length ? `Already linked: ${linked.join(', ')}.\n\n` : '') +
      'Tip: one login can include several accounts (e.g. checking and a credit card at the same bank). Continue?'
    );
    if (!ok) return;
  }

  try {
    showMessage('Opening Plaid…');
    const body = repairing ? { connectionId, ...(addProducts ? { addProducts } : {}) } : {};
    const { linkToken } = await api('/api/link/token', body);
    localStorage.setItem('plaidLink', JSON.stringify({ linkToken, connectionId: connectionId ?? null }));
    await startLink(linkToken, connectionId ?? null);
  } catch (err) {
    showMessage(err.message, true);
  }
}

// Plaid Link is loaded from Plaid's own site, and only when it is needed, so
// people who only import bank files never contact Plaid.
let plaidScript;
function loadPlaidScript() {
  plaidScript ??= new Promise((resolve, reject) => {
    if (window.Plaid) return resolve();
    const s = h('script', { src: 'https://cdn.plaid.com/link/v2/stable/link-initialize.js' });
    s.onload = resolve;
    s.onerror = () => {
      plaidScript = undefined;
      reject(new Error('Could not load Plaid. Check the internet connection and any ad blocker, then try again.'));
    };
    document.head.append(s);
  });
  return plaidScript;
}

async function startLink(linkToken, connectionId, receivedRedirectUri) {
  await loadPlaidScript();
  const handler = Plaid.create({
    token: linkToken,
    receivedRedirectUri,
    onSuccess: async (publicToken) => {
      try {
        showMessage('Done in Plaid. Pulling the latest data…');
        const result = connectionId != null
          ? await api('/api/link/repaired', { connectionId })
          : await api('/api/link/exchange', { publicToken });
        const s = result.sync;
        const apr = s.liabilities?.status === 'ok' ? ' Interest rates are on.' : '';
        showMessage(s.ok
          ? `Done: ${s.accounts} accounts, ${s.added} new transactions.${apr} Older history can take a few minutes to arrive; it syncs again automatically.`
          : `Linked, but the sync failed: ${s.error}`, !s.ok);
      } catch (err) {
        showMessage(err.message, true);
      } finally {
        localStorage.removeItem('plaidLink');
        if (receivedRedirectUri) history.replaceState(null, '', '/#/settings');
        await loadMeta();
        route();
      }
    },
    onExit: (err) => {
      localStorage.removeItem('plaidLink');
      showMessage(err ? `Plaid closed: ${err.display_message || err.error_message || err.error_code}` : '', Boolean(err));
    },
  });
  handler.open();
}

// ---------------------------------------------------------------------------
// Start

// Opened from another device: show a sign-out button.
fetch('/api/session').then((r) => r.json()).then(({ remote }) => {
  const btn = $('signout-btn');
  btn.hidden = !remote;
  btn.onclick = async () => {
    await fetch('/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    location.replace('/login.html');
  };
}).catch(() => {});

window.addEventListener('hashchange', () => {
  showMessage('');
  route();
});
let resizeTimer;
let lastWidth = window.innerWidth;
window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return; // phones fire resize on scroll
  lastWidth = window.innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (['overview', 'reports', 'interest'].includes(parseHash().view)) route();
  }, 300);
});

(async () => {
  try {
    await Promise.all([loadStatus(), loadMeta()]);
    // Returning from a bank's own login page (OAuth redirect, only used when
    // PLAID_REDIRECT_URI is set): resume the Link session we started.
    const saved = JSON.parse(localStorage.getItem('plaidLink') || 'null');
    if (saved && new URLSearchParams(location.search).has('oauth_state_id')) {
      await startLink(saved.linkToken, saved.connectionId, location.href);
    }
    await route();
  } catch (err) {
    showMessage(err.message, true);
  }
})();

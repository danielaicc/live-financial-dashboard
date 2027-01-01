// The Transactions page: one search box, one Filter button, rows grouped by
// day, and one change for several rows at once. Loaded before app.js and uses
// its helpers ($, h, api, go, ...) and categories.js (categorySelect, undoFix),
// so nothing here may run until a page is shown.
//
// The address holds the whole search (#/transactions?text=coffee&range=ytd),
// so any page can link to exactly the rows it means.

const Transactions = (() => {
  const PAGE = 100;
  const SELECT_MAX = 500; // the same as MANY_MAX in src/services/corrections.js
  const RANGE_NAMES = {
    this_month: 'This month', last_month: 'Last month', last_30: 'Last 30 days', last_90: 'Last 90 days',
    ytd: 'This year', last_year: 'Last year', last_12m: 'Last 12 months',
  };
  let seq = 0;
  let typeTimer = null;
  let rows = [];
  let total = 0;
  let shownQuery = '';
  let selecting = false;
  const selected = new Set();

  const state = (params) => {
    const p = new URLSearchParams(params);
    if (!p.get('range')) p.set('range', p.get('from') || p.get('to') ? 'custom' : 'all');
    return reportState(p);
  };
  const change = (s, patch) => {
    clearTimeout(typeTimer);
    const next = { ...s, text: $('tr-text').value.trim(), ...patch };
    // Short addresses: leave out what is as usual.
    if (next.range !== 'custom') Object.assign(next, { from: '', to: '' });
    for (const [key, usual] of [['range', 'all'], ['scope', 'all'], ['type', 'all'], ['sort', 'date_desc']]) if (next[key] === usual) next[key] = '';
    go('transactions', next, { replace: true });
  };

  // --- Search and filters ----------------------------------------------------

  function activeFilters(s) {
    const dates = s.range === 'custom'
      ? (s.from && s.to ? `${shortDate(s.from)} to ${shortDate(s.to)}` : s.from ? `Since ${shortDate(s.from)}` : s.to ? `Until ${shortDate(s.to)}` : null)
      : RANGE_NAMES[s.range];
    const amount = s.min && s.max ? `$${s.min} to $${s.max}` : s.min ? `$${s.min} or more` : s.max ? `Up to $${s.max}` : null;
    return [
      dates && { label: dates, clear: { range: 'all', from: '', to: '' } },
      s.scope !== 'all' && { label: scopeLabel(s.scope), clear: { scope: 'all' } },
      s.type !== 'all' && { label: meta.report_types[s.type] ?? s.type, clear: { type: 'all' } },
      s.category && { label: categoryName(s.category), clear: { category: '' } },
      amount && { label: amount, clear: { min: '', max: '' } },
      s.direction && { label: s.direction === 'in' ? 'Money in' : 'Money out', clear: { direction: '' } },
      s.sort !== 'date_desc' && { label: $('tr-sort').querySelector(`[value="${s.sort}"]`)?.textContent ?? 'Sorted', clear: { sort: 'date_desc' } },
    ].filter(Boolean);
  }

  function setUpControls(s) {
    // Never put back an older value while someone is typing in the box.
    const fill = (id, value) => { if (document.activeElement !== $(id)) $(id).value = value; };
    fill('tr-text', s.text);
    fill('tr-min', s.min);
    fill('tr-max', s.max);
    fill('tr-from', s.from);
    fill('tr-to', s.to);
    fillScopeSelect($('tr-scope'), s.scope);
    $('tr-type').replaceChildren(...Object.entries(meta.report_types).map(([value, text]) => h('option', { value, text: value === 'all' ? 'Everything' : text })));
    $('tr-category').replaceChildren(h('option', { value: '', text: 'All categories' }),
      ...meta.categories.map((c) => h('optgroup', { label: c.label },
        h('option', { value: c.category, text: c.detailed.length ? `All ${c.label.toLowerCase()}` : c.label }),
        c.detailed.map((d) => h('option', { value: d.category, text: d.label })))));
    for (const key of ['range', 'type', 'category', 'sort']) {
      $(`tr-${key}`).value = s[key];
      $(`tr-${key}`).onchange = (e) => change(s, { [key]: e.target.value });
    }
    $('tr-scope').onchange = (e) => change(s, { scope: e.target.value });
    for (const key of ['from', 'to']) $(`tr-${key}`).onchange = (e) => change(s, { range: 'custom', from: $('tr-from').value, to: $('tr-to').value, [key]: e.target.value });
    for (const el of document.querySelectorAll('.tr-custom')) el.hidden = s.range !== 'custom';
    const later = () => {
      clearTimeout(typeTimer);
      typeTimer = setTimeout(() => { if (currentView === 'transactions') change(s, { min: $('tr-min').value.trim(), max: $('tr-max').value.trim() }); }, 350);
    };
    for (const id of ['tr-text', 'tr-min', 'tr-max']) $(id).oninput = later;

    const filters = activeFilters(s);
    const button = $('tr-filter');
    $('tr-filter-count').hidden = !filters.length;
    $('tr-filter-count').textContent = String(filters.length);
    button.setAttribute('aria-label', filters.length ? `Filter, ${filters.length} on` : 'Filter');
    button.onclick = () => {
      const open = $('tr-filters').hidden;
      $('tr-filters').hidden = !open;
      button.setAttribute('aria-expanded', String(open));
      if (open) $('tr-range').focus();
    };
    $('tr-chips').hidden = !filters.length;
    $('tr-chips').replaceChildren(...filters.map((f) => h('button', {
      type: 'button', class: 'chip', 'aria-label': `Remove filter: ${f.label}`, onclick: () => { change(s, f.clear); $('tr-filter').focus({ preventScroll: true }); },
    }, f.label, icon('x'))),
    filters.length > 1 ? h('button', { type: 'button', class: 'link-btn', text: 'Clear all', onclick: () => { go('transactions', { text: s.text }, { replace: true }); $('tr-filter').focus({ preventScroll: true }); } }) : '');
  }

  // --- The list ----------------------------------------------------------------

  function dayName(date) {
    if (date === today()) return 'Today';
    if (date === addDays(today(), -1)) return 'Yesterday';
    const sameYear = date.slice(0, 4) === today().slice(0, 4);
    return new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  }

  function row(t, showDate, showAccount = true) {
    const name = t.merchant_name || t.description;
    const color = t.kind === 'interest' || t.kind === 'fee' ? 'var(--c-interest)' : catColor(t.category_primary);
    const kind = transactionCategoryText(t);
    const open = h('button', { type: 'button', class: 'tr-name', text: name, onclick: () => openTransactionSheet(t, open) });
    const box = selecting && currentView === 'transactions' ? h('input', {
      type: 'checkbox', checked: selected.has(t.id) || null, 'aria-label': `Select ${name}, ${money(t.amount_cents, t.currency)}, ${shortDate(t.date)}`,
      onchange: (e) => { if (e.target.checked) selected.add(t.id); else selected.delete(t.id); item.classList.toggle('on', e.target.checked); drawBulk(); },
    }) : null;
    const item = h('li', {
      class: `tr-row${t.pending ? ' pending' : ''}${selecting && selected.has(t.id) ? ' on' : ''}`, 'data-id': t.id, title: t.description,
      onclick: (e) => { if (!e.target.closest('button, a, input, label')) (box ?? open).click(); },
    },
    box ? h('label', { class: 'tr-check' }, box) : null,
    h('span', { class: 'tr-initial', 'aria-hidden': 'true', style: `--cat-color:${color}`, text: (name.match(/[\p{L}\p{N}]/u)?.[0] ?? '•').toUpperCase() }),
    h('span', { class: 'tr-who' }, h('span', { class: 'tr-title' }, open, t.pending ? h('span', { class: 'pending-tag', text: 'Pending' }) : null),
      h('small', { class: 'muted', text: [showDate ? shortDate(t.date) : null, showAccount ? t.account_name : null, t.note].filter(Boolean).join(' · ') })),
    h('button', { type: 'button', class: 'tr-cat', style: `--cat-color:${color}`, 'aria-label': `Change category: ${kind}`, text: kind, onclick: () => openFixTransaction(t.id) }),
    h('span', { class: `num tr-amount${t.amount_cents > 0 ? ' pos' : ''}`, text: `${t.amount_cents > 0 ? '+' : ''}${money(t.amount_cents, t.currency)}` }));
    return item;
  }

  function drawList(s) {
    const byDay = s.sort.startsWith('date');
    const groups = [];
    for (const t of rows) {
      const key = byDay ? t.date : '';
      if (groups.at(-1)?.key !== key) groups.push({ key, rows: [] });
      groups.at(-1).rows.push(t);
    }
    if (!rows.length) {
      const narrowed = s.text || activeFilters(s).length;
      $('tr-list').replaceChildren(h('div', { class: 'tr-none' },
        h('p', { text: narrowed ? 'No transactions match.' : 'No transactions yet.' }),
        narrowed ? h('button', { type: 'button', text: 'Clear search and filters', onclick: () => { $('tr-text').value = ''; go('transactions', {}, { replace: true }); } })
          : h('a', { class: 'button', href: '#/import', text: 'Import a bank file' })));
      return;
    }
    $('tr-list').replaceChildren(...groups.map((g) => h('section', { class: 'tr-day' },
      byDay ? h('h2', { text: dayName(g.key) }) : null,
      h('ul', {}, g.rows.map((t) => row(t, !byDay))))));
  }

  // --- Changing several at once -------------------------------------------------

  function drawBulk() {
    const n = selected.size;
    $('tr-bulk').hidden = !selecting;
    $('tr-select').textContent = selecting ? 'Done' : 'Select';
    $('tr-select').setAttribute('aria-pressed', String(selecting));
    $('tr-bulk-count').textContent = n ? `${n.toLocaleString()} selected` : 'Pick the ones to change';
    $('tr-bulk-change').disabled = !n || n > SELECT_MAX;
    const all = rows.length > 0 && rows.every((t) => selected.has(t.id));
    $('tr-bulk-all').textContent = all ? 'Select none' : `Select all ${rows.length.toLocaleString()} shown`;
    $('tr-bulk-all').disabled = !rows.length;
    $('tr-bulk-note').hidden = n <= SELECT_MAX;
    $('tr-bulk-note').textContent = `Up to ${SELECT_MAX} at a time.`;
  }

  function changeSelected() {
    const ids = [...selected];
    const select = categorySelect(null, { required: true });
    openFixDialog({
      title: `Change ${plural(ids.length, 'transaction')}`,
      sub: 'Only these change. To change future ones too, open one and choose to always do this.',
      body: h('label', { class: 'field' }, 'Category', select),
      okLabel: 'Change',
      onSave: async () => {
        if (!select.value) throw new Error('Choose a category.');
        const result = await api('/api/transactions/correct', { transaction_ids: ids, category: select.value });
        selected.clear();
        selecting = false;
        await refreshAfterFix();
        showMessage(`Changed ${plural(ids.length, 'transaction')} to ${categoryName(select.value)}.`, false, { label: 'Undo', run: () => undoFix(result.change_id) });
        $('tr-select').focus({ preventScroll: true });
      },
    });
  }

  // --- The page ------------------------------------------------------------------

  async function render(params) {
    const mine = ++seq;
    const s = state(params);
    const query = `${reportQuery(s)}|${Household.person ?? ''}`;
    const same = query === shownQuery;
    setUpControls(s);
    // After a change, show as many rows as were open before it.
    const limit = same ? Math.max(PAGE, rows.length) : PAGE;
    const r = await api(`/api/report?${reportQuery(s, { limit })}`);
    if (mine !== seq) return;
    if (!same) selected.clear();
    shownQuery = query;
    rows = r.transactions;
    total = r.summary.transaction_count;
    setViewCurrency(r.currency);
    Welcome.renderLeftOut($('tr-currency'), r);
    $('tr-summary').textContent = total ? [plural(total, 'transaction'), r.summary.spending_cents > 0 ? `${money0(r.summary.spending_cents)} spent` : null,
      r.summary.income_cents > 0 ? `${money0(r.summary.income_cents)} in` : null].filter(Boolean).join(' · ') : '';

    const draw = () => {
      for (const id of selected) if (!rows.some((t) => t.id === id)) selected.delete(id);
      drawList(s);
      drawBulk();
      $('tr-more').hidden = rows.length >= total;
      $('tr-shown').hidden = rows.length >= total;
      $('tr-shown').textContent = `Showing ${rows.length.toLocaleString()} of ${total.toLocaleString()}`;
    };
    draw();
    $('tr-more').onclick = (e) => busy(e.currentTarget, async () => {
      const more = await api(`/api/report?${reportQuery(s, { limit: PAGE, offset: rows.length })}`);
      if (mine !== seq) return;
      const first = more.transactions[0];
      rows = [...rows, ...more.transactions];
      if (!first) total = rows.length;
      draw();
      // Carry on reading from the first new row.
      if (first) document.querySelector(`#tr-list [data-id="${first.id}"] .tr-name`)?.focus({ preventScroll: true });
    });
    $('tr-select').hidden = !rows.length;
    $('tr-select').onclick = () => { selecting = !selecting; selected.clear(); draw(); };
    $('tr-bulk-all').onclick = () => {
      const all = rows.every((t) => selected.has(t.id));
      for (const t of rows) if (all) selected.delete(t.id); else selected.add(t.id);
      draw();
    };
    $('tr-bulk-change').onclick = changeSelected;
  }

  /** Leaving the page ends selecting and any search still being typed. */
  function leave() {
    clearTimeout(typeTimer);
    seq++;
    selecting = false;
    selected.clear();
  }

  return { render, leave, row };
})();

// All accounts, a page for each one, and the account list in the laptop menu.
// Loaded before app.js and uses its helpers ($, h, api, go, ...), Charts and
// transactions.js, so nothing here may run until a page is shown.

const Accounts = (() => {
  const RANGES_SHOWN = [['30', '30d', '30 days'], ['90', '90d', '90 days'], ['365', '1y', 'a year'], ['all', 'All', null]];
  const RECENT = 8;
  let seq = 0;
  let days = '365';

  const pageOf = (a) => `#/account?id=${a.id}`;
  const shown = () => meta.accounts.filter(Household.includes);
  const inGroup = (group, accounts) => accounts.filter((a) => (group.match ? group.match(a.group) : a.group === group.key));
  const initial = (name) => (name.match(/[\p{L}\p{N}]/u)?.[0] ?? '•').toUpperCase();
  const TONES = { cash: 'var(--c-income)', credit_cards: 'var(--c-interest)', investments: 'var(--s0)', assets: 'var(--s5)', loans: 'var(--s3)' };
  /** Adds up the main currency only, like every other total. */
  const total = (accounts) => {
    const same = accounts.filter((a) => a.currency === Household.currency());
    return same.length ? money0(same.reduce((sum, a) => sum + (a.balance_cents ?? 0), 0), Household.currency()) : '';
  };
  const bank = (a) => [a.institution !== a.display_name ? a.institution : null, a.mask && !a.display_name.includes(a.mask) ? `••${a.mask}` : null].filter(Boolean).join(' ');

  /** The name without its card digits, when that still tells it apart. */
  const plain = (a) => a.display_name.replace(/\s*••\S+$/, '') || a.display_name;
  const short = (a, accounts) => (accounts.filter((b) => plain(b) === plain(a)).length > 1 ? a.display_name : plain(a));

  // --- In the menu on a laptop -------------------------------------------------

  function drawMenu(view, params) {
    const box = $('side-accounts');
    const accounts = shown();
    box.hidden = !accounts.length;
    const open = view === 'account' ? params.get('id') : null;
    box.replaceChildren(...ACCOUNT_GROUPS.flatMap((g) => {
      const rows = inGroup(g, accounts);
      if (!rows.length) return [];
      return [h('div', { class: 'sa-group' }, h('span', { text: g.label }), h('span', { class: 'num', text: total(rows) })),
        ...rows.map((a) => h('a', { href: pageOf(a), class: String(a.id) === open ? 'active' : null, 'aria-current': String(a.id) === open ? 'page' : null, title: a.display_name },
          h('span', { class: 'sa-name', text: short(a, accounts) }),
          h('span', { class: 'num', text: a.balance_cents == null ? '—' : money0(a.balance_cents, a.currency) })))];
    }));
  }

  // --- All accounts ------------------------------------------------------------

  function renderAll() {
    const accounts = shown();
    if (!accounts.length) {
      $('ac-list').replaceChildren(h('section', { class: 'panel tr-none' }, h('p', { text: Household.person ? `No accounts under ${Household.label()}.` : 'No accounts yet.' }),
        Household.person ? '' : h('div', { class: 'actions' }, h('a', { class: 'button primary', href: '#/settings', text: 'Connect a bank' }), h('a', { class: 'button', href: '#/import', text: 'Import a bank file' }))));
      return;
    }
    $('ac-list').replaceChildren(...ACCOUNT_GROUPS.flatMap((g) => {
      const rows = inGroup(g, accounts);
      if (!rows.length) return [];
      return h('section', { class: 'ac-group' },
        h('div', { class: 'ac-head' }, h('h2', { text: g.label }), h('strong', { class: 'num', text: total(rows) })),
        h('ul', {}, rows.map((a) => h('li', {}, h('a', { class: 'ac-row', href: pageOf(a) },
          h('span', { class: 'tr-initial', 'aria-hidden': 'true', style: `--cat-color:${TONES[g.key]}`, text: initial(a.display_name) }),
          h('span', { class: 'ac-name' }, h('strong', { text: a.display_name }), h('small', { class: 'muted', text: [bank(a), a.owner?.name].filter(Boolean).join(' · ') })),
          a.utilization != null ? h('span', { class: 'muted ac-used', text: `${pct(a.utilization)} used` }) : null,
          h('span', { class: 'ac-bal num' }, a.balance_cents == null ? '—' : money(a.balance_cents, a.currency), balanceAge(a)),
          icon('right'))))));
    }));
  }

  // --- One account -------------------------------------------------------------

  function facts(a, o) {
    const r = o.rolling_30d;
    const d = a.card_details ?? {};
    const list = [];
    const add = (label, value, sub = null, tone = '') => list.push(h('div', { class: `stat ${tone}` }, h('span', { text: label }), h('strong', { text: value }), sub ? h('small', { text: sub }) : null));
    if (a.is_card) {
      if (a.utilization != null) add('Limit used', pct(a.utilization), `of ${money0(a.credit_limit_cents, a.currency)}`, a.utilization >= 0.9 ? 'bad' : '');
      if (a.balance_cents === 0) add('Payment', 'Paid off');
      else if (d.next_payment_due_date) add('Payment due', shortDate(d.next_payment_due_date), d.minimum_payment_cents != null ? `${money(d.minimum_payment_cents, a.currency)} minimum` : null, d.is_overdue ? 'bad' : '');
      if (d.purchase_apr != null) add('Interest rate', `${d.purchase_apr.toFixed(2)}%`, 'APR on purchases');
    } else if (a.available_cents != null && a.available_cents !== a.balance_cents) add('Available', money0(a.available_cents, a.currency));
    if (a.group === 'cash' && r.income_cents > 0) add('Money in', money0(r.income_cents, a.currency), 'Last 30 days');
    if ((a.is_card || a.group === 'cash') && (r.spending_cents > 0 || r.transaction_count > 0)) add('Spent', money0(r.spending_cents, a.currency), 'Last 30 days');
    return list;
  }

  /** Where the rest of what we know about this kind of account lives. */
  function more(a) {
    if (a.group === 'investments') return ['#/investments', 'See what it holds'];
    if (a.group === 'real_estate' || a.group === 'other_assets') return ['#/assets', 'Value and home equity'];
    if (a.group === 'loans') return ['#/loans', 'Payoff date and extra payments'];
    if (a.is_card && a.balance_cents > 0) return ['#/cards', 'Plan how to pay it off'];
    return null;
  }

  async function drawChart(a, mine) {
    const box = $('ac-chart');
    const data = await api(`/api/balance-history?${new URLSearchParams({ days, accountId: a.id })}`);
    if (mine !== seq) return;
    const owed = a.kind === 'liability';
    const points = data.points ?? [];
    const value = (p) => (owed ? p.total_debt_cents : p.total_assets_cents);
    const delta = $('ac-delta');
    delta.hidden = points.length < 2;
    if (points.length >= 2) {
      const diff = value(points.at(-1)) - value(points[0]);
      const name = RANGES_SHOWN.find(([key]) => key === days)[2];
      delta.className = `delta ${diff === 0 ? 'muted' : (diff > 0) !== owed ? 'good' : 'bad'}`;
      const since = name ? `in ${name}` : `since ${shortDate(points[0].date)}`;
      delta.textContent = diff === 0 ? `No change ${since}` : `${signedMoney0(diff)} ${since}`;
    }
    Charts.lines(box, { points, height: 220, ariaLabel: `${a.display_name}: balance over time`,
      series: [{ name: owed ? 'Owed' : 'Balance', className: owed ? 'c-debt' : 'c-net', area: true, values: points.map(value) }] });
  }

  async function renderOne(params) {
    const mine = ++seq;
    const a = meta.accounts.find((x) => String(x.id) === params.get('id'));
    if (!a) {
      const hidden = meta.hidden_accounts?.some((x) => String(x.id) === params.get('id'));
      showMessage(hidden ? 'That account is hidden. Show it again under Names & groups.' : 'That account is no longer here.', true);
      go('accounts', {}, { replace: true });
      return;
    }
    setViewCurrency(a.currency);
    $('topbar-title').textContent = a.display_name;
    document.title = `${a.display_name} · Finances`;
    $('ac-title').textContent = a.display_name;
    $('ac-sub').textContent = [bank(a), a.owner?.name].filter(Boolean).join(' · ');
    $('ac-label').textContent = a.kind === 'liability' ? 'Owed now' : 'Balance now';
    $('ac-balance').replaceChildren(a.balance_cents == null ? 'Not known yet' : money(a.balance_cents, a.currency), balanceAge(a) ?? '');
    $('ac-edit').onclick = () => edit(a);
    $('ac-import').hidden = a.connection_id != null;
    const link = more(a);
    $('ac-more').hidden = !link;
    if (link) { $('ac-more').href = link[0]; $('ac-more').textContent = link[1]; }
    $('ac-all').href = `#/transactions?scope=acct:${a.id}`;
    for (const b of $('ac-ranges').querySelectorAll('button')) {
      const on = b.dataset.days === days;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      b.onclick = () => { days = b.dataset.days; renderOne(params).catch((err) => showMessage(err.message, true)); };
    }

    const scope = `acct:${a.id}`;
    const [o, r] = await Promise.all([api(overviewUrl(scope)), api(`/api/report?${scopeQuery(scope, new URLSearchParams({ limit: RECENT }))}`), drawChart(a, mine)]);
    if (mine !== seq) return;
    const list = facts(a, o);
    $('ac-facts').hidden = !list.length;
    $('ac-facts').replaceChildren(...list);
    $('ac-recent').replaceChildren(r.transactions.length ? h('div', { class: 'tr-day' }, h('ul', {}, r.transactions.map((t) => Transactions.row(t, true, false))))
      : h('p', { class: 'muted', text: 'No transactions on this account yet.' }));
    $('ac-all').hidden = r.summary.transaction_count <= r.transactions.length;
    $('ac-all').textContent = `See all ${r.summary.transaction_count.toLocaleString()}`;
  }

  /** The name, whose it is, and hiding it. */
  async function edit(a) {
    const HIDE = 'hide';
    const people = meta.people.length ? [{ name: 'owner', label: 'Belongs to', type: 'select', required: false, value: a.owner?.key ?? '',
      options: [{ value: '', label: 'No label' }, ...meta.people.map((p) => ({ value: String(p.id), label: p.name })), { value: 'shared', label: 'Shared' }] }] : [];
    const values = await ask({
      title: `Edit ${a.display_name}`, ok: 'Save',
      fields: [{ name: 'nickname', label: 'Short name', value: a.nickname ?? '', placeholder: a.name, maxlength: 40, required: false }, ...people,
        { name: HIDE, label: 'Hide this account and leave it out of every total', type: 'checkbox', value: false }],
      onSubmit: async (v) => {
        if ((v.nickname ?? '').trim() !== (a.nickname ?? '')) await api(`/api/accounts/${a.id}/nickname`, { nickname: v.nickname.trim() });
        if (people.length && (v.owner || '') !== (a.owner?.key ?? '')) await api(`/api/accounts/${a.id}/owner`, { owner: v.owner || null });
        if (v[HIDE]) await api(`/api/accounts/${a.id}/hidden`, { hidden: true });
      },
    });
    if (!values) return;
    cache.clear();
    await loadMeta();
    if (values[HIDE]) {
      go('accounts');
      showMessage(`Hid ${a.display_name}. Show it again under Names & groups.`);
      return;
    }
    await route();
    showMessage('Saved.');
  }

  const leave = () => { seq++; };

  return { pageOf, drawMenu, renderAll, renderOne, leave };
})();

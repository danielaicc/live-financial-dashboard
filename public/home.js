// The one-screen Home: what net worth is doing, three key numbers and where
// the money went. Loaded before app.js and uses its helpers ($, h, api, ...),
// so nothing here may run until a page is shown.

const Home = (() => {
  // Saved layouts from before the one-screen Home have no version.
  const LAYOUT_VERSION = 2;
  const FLOW_ROWS = 5;
  // With one account or group picked there is no account page yet, so these
  // panels show even where they are hidden for everything together.
  const FOCUS = new Set(['month', 'networth', 'recent']);

  // --- Net worth -------------------------------------------------------------

  /** The change over 30 days and a small line, under the big number. */
  async function trend(scope, liability) {
    const box = $('ov-spark');
    if (!box || (scope !== 'all' && !scope.startsWith('acct:'))) return;
    const q = new URLSearchParams({ days: '365' });
    if (scope !== 'all') q.set('accountId', scope.slice(5));
    const { points = [] } = await api(`/api/balance-history?${q}`);
    if (!box.isConnected || points.length < 2) return;
    const value = (p) => (scope === 'all' ? p.net_worth_cents : liability ? p.total_debt_cents : p.total_assets_cents);
    const last = points.at(-1);
    const from = points.findLast((p) => p.date <= addDays(last.date, -30)) ?? points[0];
    const diff = value(last) - value(from);
    const days = Math.round((Date.parse(last.date) - Date.parse(from.date)) / 86400000);
    const when = days >= 25 ? 'past 30d' : `past ${days}d`;
    const delta = $('ov-nw-delta');
    delta.hidden = false;
    delta.className = `delta ${diff === 0 ? 'muted' : (diff > 0) !== liability ? 'good' : 'bad'}`;
    delta.textContent = diff === 0 ? `Unchanged ${when}` : `${signedMoney0(diff)} ${when}`;
    Charts.spark(box, points.map(value), `From ${money0(value(points[0]))} on ${shortDate(points[0].date)} to ${money0(value(last))} now`);
    box.append(h('div', { class: 'spark-ends muted', 'aria-hidden': 'true' }, h('span', { text: shortDate(points[0].date) }), h('span', { text: 'Today' })));
    box.hidden = false;
  }

  // --- Key numbers -----------------------------------------------------------

  const tile = (href, label, value, sub, tone = '') => h('a', { class: `key ${tone}`, href },
    h('span', { text: label }), h('strong', { text: value }), h('small', { text: sub }));

  function paydayTile(p) {
    if (p.state !== 'ready') {
      const a = paydayAnswer(p);
      return tile('#/payday', 'Free until payday', 'Not known yet', a.text);
    }
    const f = p.free;
    const label = `Free until ${shortDate(f.until)}`;
    if (f.status === 'short') return tile('#/payday', label, `${money0(-f.high_rounded_cents)} short`, 'Bills come to more than what is in the bank', 'bad');
    if (f.status === 'tight') return tile('#/payday', label, `Up to ${money0(f.high_rounded_cents)}`, 'After bills and usual spending', 'warn');
    return tile('#/payday', label, f.low_rounded_cents === f.high_rounded_cents ? money0(f.low_rounded_cents) : `${money0(f.low_rounded_cents)} to ${money0(f.high_rounded_cents)}`,
      p.warning ? `Could run low on ${shortDate(p.warning.date)}` : 'After bills and usual spending', p.warning ? 'warn' : '');
  }

  function budgetTile(b) {
    if (!b.is_set) return tile('#/budget', 'Budget', 'Set a budget', b.suggestions.items.length ? 'The amounts are already filled in' : 'Choose a category and an amount');
    const left = b.totals.budget_cents - b.totals.spent_cents;
    return tile('#/budget', `Budget in ${new Date(`${b.month}-15T12:00:00`).toLocaleDateString('en-US', { month: 'long' })}`,
      left < 0 ? `${money0(-left)} over` : `${money0(left)} left`, `${money0(b.totals.spent_cents)} spent of ${money0(b.totals.budget_cents)}`, left < 0 ? 'bad' : '');
  }

  function cushionTile(o) {
    const c = o.cushion;
    const a = cushionAnswer(o);
    if (c.state !== 'ready' || c.cushion_cents <= 0) return tile('#/goals', 'Your savings could cover', c.state === 'ready' ? 'No cushion yet' : 'Not known yet', c.state === 'ready' ? 'Even a small amount each week starts one' : a.text);
    const cover = coverText(c.months, c.days);
    return tile('#/goals', 'Your savings could cover', cover[0].toUpperCase() + cover.slice(1), `At your usual ${money0(o.usual_month.spending_cents)} a month`, a.tone);
  }

  /** The budget and the cushion cover everyone, so one person gets their own totals instead. */
  async function keys(o) {
    const month = o.rolling_30d;
    const load = (path, draw) => api(path).then(draw).catch(() => null);
    const tiles = await Promise.all([load('/api/payday', paydayTile), ...(Household.person ? [
      tile('#/transactions?range=last_30&type=spending', 'Spent, last 30 days', money0(month.spending_cents), `${money0(month.prior_30d?.spending_cents ?? 0)} in the 30 days before`),
      tile('#/transactions?range=last_30&type=income', 'Money in, last 30 days', money0(month.income_cents), `${money0(month.prior_30d?.income_cents ?? 0)} in the 30 days before`),
    ] : [load('/api/budget', budgetTile), load('/api/goals', cushionTile)])]);
    const shown = tiles.filter(Boolean);
    $('ov-keys').replaceChildren(...(shown.length ? shown : [h('p', { class: 'muted', text: 'These could not be loaded right now.' })]));
  }

  // --- Where the money went ---------------------------------------------------

  /** Returns whether there is nothing to draw. */
  function flow(o, scope) {
    const r = o.rolling_30d;
    const spent = r.spending_cents;
    if (spent <= 0) return true;
    const income = Math.max(0, r.income_cents);
    const cats = (o.rolling_categories ?? []).filter((c) => c.spending_cents > 0);
    // One small leftover category is clearer by its own name than as "Everything else".
    const top = cats.slice(0, cats.length <= FLOW_ROWS + 1 ? FLOW_ROWS + 1 : FLOW_ROWS);
    const rest = spent - top.reduce((sum, c) => sum + c.spending_cents, 0);
    const open = (params) => () => go('transactions', { range: 'last_30', scope, type: 'spending', ...params });
    const rows = top.map((c) => ({ label: c.label, value: c.spending_cents, color: c.category === 'CARD_INTEREST' ? 'var(--c-interest)' : catColor(c.category), onClick: open({ category: c.category }) }));
    if (rest > 0) rows.push({ label: 'Everything else', value: rest, color: 'var(--line-strong)', onClick: open() });
    const from = income ? [{ label: 'Money in', value: income, color: 'var(--c-income)' }] : [{ label: 'Spent', value: spent, color: 'var(--c-spend)' }];
    if (income > spent) rows.push({ label: 'Left over', value: income - spent, color: 'var(--c-income)' });
    else if (income && spent > income) from.push({ label: 'More than came in', value: spent - income, color: 'var(--c-interest)' });
    Charts.flow($('ov-flow'), { from, to: rows, ariaLabel: 'Where your money went in the last 30 days' });
    return false;
  }

  // --- Offering the new layout to someone who arranged the old one -------------

  /** Shows it first; nothing is saved until they choose. */
  function offer({ old, mode, preview, keep }) {
    const box = $('ov-new-layout');
    box.hidden = !old;
    if (!old) return;
    const button = (text, onclick, primary) => h('button', { type: 'button', class: `small ${primary ? 'primary' : 'ghost'}`, text, onclick });
    const ask = () => box.replaceChildren(h('p', {}, h('strong', { text: 'Home has a simpler layout that fits one screen.' }), ' Your own layout has not changed.'),
      h('div', { class: 'actions' }, button('Show me', () => { preview(true); trying(); }, true), button('Keep mine', () => keep(false))));
    const trying = () => {
      box.replaceChildren(h('p', {}, h('strong', { text: 'This is the new layout.' }), ' Hidden panels are under Customize.'),
        h('div', { class: 'actions' }, button('Use this', () => keep(true), true), button('Go back to mine', () => { preview(false); ask(); })));
      box.querySelector('button').focus({ preventScroll: true });
    };
    if (box.dataset.mode !== mode || !box.childElementCount) ask();
    box.dataset.mode = mode;
  }

  return { LAYOUT_VERSION, FOCUS, trend, keys, flow, offer };
})();

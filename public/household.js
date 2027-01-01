// Yours, mine, ours: the row at the top that shows one person's accounts on
// every page, and the labels on Names & groups. Loaded before app.js and
// uses its helpers ($, h, api, meta, ...), so nothing here may run until a
// page is shown.
//
// The choice belongs to this browser tab and starts at Everyone each time, so
// a forgotten filter never makes the totals look wrong the next day.

const Household = (() => {
  const KEY = SampleData.active ? 'pfd-person-sample' : 'pfd-person';
  // The server routes that take `person`.
  const FILTERED = new Set(['overview', 'report', 'report.csv', 'spending-pace', 'interest', 'upcoming', 'payday', 'attention', 'loans', 'investments', 'properties', 'balance-history']
    .map((name) => `/api/${name}`));
  // What a page leaves out of the filter, if anything; null = there is nothing to filter.
  const PAGES = {
    overview: '', transactions: '', accounts: '', reports: '', interest: '', cards: '', assets: '', investments: '',
    calendar: 'Payments you typed in yourself are not on an account, so they only show under Everyone.',
    payday: '',
    loans: 'Money owed to people, and gifts, are shown for everyone.',
    budget: 'The budget covers everyone, so this page is not filtered.',
    goals: 'Goals and the cushion cover everyone, so this page is not filtered.',
    briefing: 'The briefing covers everyone, so this page is not filtered.',
    credit: 'The credit page covers everyone, so it is not filtered.',
    categories: 'Categories and rules are for everyone, so this page is not filtered.',
    account: null, import: null, settings: null, diagnostics: null,
  };
  const WHOLE = new Set(['budget', 'goals', 'briefing', 'credit', 'categories']);

  let person = null;
  try { person = sessionStorage.getItem(KEY) || null; } catch { /* no storage: starts at Everyone */ }

  const keyOf = (account) => account.owner?.key ?? 'none';
  const includes = (account) => !person || keyOf(account) === person;
  const includesGroup = (group) => !person || meta.accounts.some((a) => group.account_ids.includes(a.id) && includes(a));

  /** The choices: everyone, each person, shared, and not labelled while there are any. */
  function options() {
    if (!meta.people?.length) return [];
    const some = meta.accounts.some((a) => keyOf(a) === 'none');
    return [{ key: null, name: 'Everyone' }, ...meta.people.map((p) => ({ key: String(p.id), name: p.name })),
      { key: 'shared', name: 'Shared' }, ...(some || person === 'none' ? [{ key: 'none', name: 'Not labelled' }] : [])];
  }
  const label = () => options().find((o) => o.key === person)?.name ?? 'Everyone';

  function set(key) {
    person = key;
    try {
      if (key) sessionStorage.setItem(KEY, key);
      else sessionStorage.removeItem(KEY);
    } catch { /* the choice just won't survive a reload */ }
    cache.clear();
    nwState.accountId = '';
  }

  /** Whether the account or group a page is narrowed down to has anything of this person's. */
  function fits(scope) {
    const [kind, id] = (scope || '').split(':');
    if (kind === 'acct') return meta.accounts.some((a) => String(a.id) === id && includes(a));
    if (kind === 'group') return meta.groups.some((g) => String(g.id) === id && includesGroup(g));
    return true;
  }

  async function pick(key) {
    set(key);
    const { view, params } = parseHash();
    if (!fits(params.get('scope'))) {
      params.delete('scope');
      history.replaceState(null, '', hashFor(view, Object.fromEntries(params)));
    }
    await route();
  }

  /** Called for every page before it loads. */
  function draw(view, params) {
    // The person was removed, or a link leads to someone else's account.
    const scope = view === 'account' ? `acct:${params.get('id')}` : params.get('scope');
    if (person && (!options().some((o) => o.key === person) || !fits(scope))) set(null);
    const note = PAGES[view];
    const whole = WHOLE.has(view);
    const all = options();
    const bar = $('who-bar');
    bar.hidden = !all.length || note == null || (whole && !person);
    if (bar.hidden) return;
    bar.classList.toggle('on', Boolean(person) && !whole);
    $('who-pick').hidden = whole;
    const focused = document.activeElement?.dataset?.person;
    $('who-pick').replaceChildren(...all.map((o) => h('button', {
      type: 'button', text: o.name, 'data-person': o.key ?? '', class: o.key === person ? 'active' : null, 'aria-pressed': String(o.key === person),
      onclick: () => pick(o.key),
    })));
    if (focused != null) $('who-pick').querySelector('.active')?.focus();
    $('who-note').textContent = person ? note : '';
  }

  /** Adds the chosen person to the requests that can be filtered. */
  function url(path) {
    if (!person || !FILTERED.has(path.split('?')[0])) return path;
    return `${path}${path.includes('?') ? '&' : '?'}person=${encodeURIComponent(person)}`;
  }

  /** The currency totals are in: dollars if any account shown uses them, else the most common. */
  function currency() {
    if (!person) return meta.currency;
    const counts = {};
    for (const a of meta.accounts.filter(includes)) counts[a.currency] = (counts[a.currency] ?? 0) + 1;
    return counts.USD || !Object.keys(counts).length ? 'USD' : Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
  }

  /** On the Overview: whose net worth is whose. */
  function split(o) {
    if (person || !o.by_person?.some((p) => p.key !== 'none' && p.account_count)) return null;
    const owed = o.balance_sheet.owed_to_people_cents;
    return h('div', { class: 'who-split advanced-only' },
      o.by_person.map((p) => h('button', { type: 'button', onclick: () => pick(p.key), 'aria-label': `${p.name}: net worth ${money0(p.net_worth_cents)}. Show only these accounts` },
        h('span', { text: p.name }), h('strong', { class: 'num', text: money0(p.net_worth_cents) }))),
      owed > 0 ? h('p', { class: 'muted hint', text: `The ${money0(owed)} owed to people is not anyone's account, so it is not in these.` }) : null);
  }

  // --- Names & groups ---------------------------------------------------------

  function ownerCell(account) {
    const head = $('cd-owner-head');
    head.hidden = !meta.people.length;
    if (!meta.people.length) return h('td', { hidden: true });
    const select = h('select', { class: 'owner-select', 'data-focus-key': `owner-${account.id}`, 'aria-label': `Who ${account.display_name} belongs to` },
      h('option', { value: '', text: 'No label' }),
      meta.people.map((p) => h('option', { value: String(p.id), text: p.name })),
      h('option', { value: 'shared', text: 'Shared' }));
    select.value = account.owner?.key ?? '';
    select.onchange = async () => {
      const name = select.selectedOptions[0].textContent;
      try {
        await api(`/api/accounts/${account.id}/owner`, { owner: select.value || null });
        showMessage(select.value === '' ? `${account.display_name} has no label now.`
          : select.value === 'shared' ? `${account.display_name} is shared.` : `${account.display_name} belongs to ${name}.`);
      } catch (err) {
        showMessage(err.message, true);
      }
      await redraw(`owner-${account.id}`);
    };
    return h('td', {}, select);
  }

  /** Something added while looking at one person's accounts is theirs, or it would vanish from view. */
  async function claim(accountId) {
    if (person && person !== 'none') await api(`/api/accounts/${accountId}/owner`, { owner: person });
  }

  async function redraw(focusKey) {
    await loadMeta();
    await route();
    document.querySelector(`[data-focus-key="${focusKey}"]`)?.focus();
  }

  function personRow(p) {
    const own = meta.accounts.filter((a) => keyOf(a) === String(p.id)).length;
    const name = h('input', { value: p.name, maxlength: 30, 'data-focus-key': `person-${p.id}`, 'aria-label': `Name of ${p.name}` });
    name.onkeydown = (e) => { if (e.key === 'Enter') name.blur(); };
    name.onchange = async () => {
      try {
        await api(`/api/people/${p.id}/update`, { name: name.value });
        showMessage('Name saved.');
      } catch (err) {
        showMessage(err.message, true);
      }
      await redraw(`person-${p.id}`);
    };
    return h('div', { class: 'pp-row' }, name, h('span', { class: 'muted', text: plural(own, 'account') }),
      h('button', { type: 'button', class: 'small ghost', text: 'Remove', 'aria-label': `Remove ${p.name}`, onclick: async () => {
        const ok = await ask({
          title: `Remove ${p.name}?`, ok: 'Remove', danger: true,
          text: own ? `${own === 1 ? 'Their account stays' : `Their ${own} accounts stay`}, without a label.` : 'No accounts are labelled with this name.',
        });
        if (!ok) return;
        try {
          await api(`/api/people/${p.id}/delete`, {});
          showMessage(`Removed ${p.name}.`);
        } catch (err) {
          showMessage(err.message, true);
        }
        await redraw('person-new');
      } }));
  }

  function renderPeople() {
    const started = meta.people.length > 0;
    $('cd-owner-head').hidden = !started;
    const open = meta.accounts.filter((a) => keyOf(a) === 'none').length;
    $('pp-lead').textContent = !started
      ? 'Share your finances with someone? Add both names, then mark each account as one person\'s or shared. Every page can then show just one person\'s money.'
      : open ? `${plural(open, 'account has', 'accounts have')} no label yet. Choose who each one belongs to in the list below.`
        : 'Every account has a label. Use the buttons at the top of any page to see one person\'s money. These are labels, not separate logins.';
    $('pp-list').replaceChildren(...meta.people.map(personRow));
    const field = (text, placeholder, first) => h('label', { class: 'field' }, text,
      h('input', { maxlength: 30, placeholder, autocomplete: 'off', 'data-focus-key': first ? 'person-new' : null }));
    $('pp-names').replaceChildren(...(started ? [field('Add someone else', 'Name', true)]
      : [field('Your name', 'Alex', true), field('Their name', 'Sam')]));
    $('pp-add').textContent = started ? 'Add' : 'Save names';
    $('pp-add').className = started ? '' : 'primary';
    $('pp-form').onsubmit = async (e) => {
      e.preventDefault();
      const names = [...$('pp-names').querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
      if (!names.length) return $('pp-names').querySelector('input').focus();
      await busy($('pp-add'), async () => {
        try {
          await api('/api/people', { names });
        } catch (err) {
          showMessage(err.message, true);
          return;
        }
        const first = meta.accounts.find((a) => keyOf(a) === 'none');
        showMessage(first ? 'Saved. Now choose who each account belongs to, in the list below.' : 'Saved.');
        await redraw(first ? `owner-${first.id}` : 'person-new');
      });
    };
  }

  return {
    get person() { return person; },
    options, label, includes, includesGroup, pick, draw, url, currency, split, claim, ownerCell, renderPeople,
  };
})();

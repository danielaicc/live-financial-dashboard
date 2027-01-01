// Connecting banks with SimpleFIN, on the Banks & sync page: paste one token,
// then say what each account is. Uses the helpers in app.js (h, icon, $, api,
// ask, busy, ...), which are ready by the time any of these functions run.
(function () {
  const PATH = '/api/setup/simplefin';
  let state = null;
  let plaidSeen = false;
  let choosing = false; // opened by hand, with nothing new waiting

  async function load() {
    cache.delete(PATH);
    state = await api(PATH);
    return state;
  }

  /** Shows a new state, then refreshes the rest of the app around it. */
  async function show(next, message, isError) {
    state = next;
    cache.clear();
    await loadMeta();
    await renderSettings();
    if (message) showMessage(message, isError);
    $('bank-feeds-title')?.focus({ preventScroll: true });
  }

  const outLink = (href, text, attrs = {}) => h('a', { href, target: '_blank', rel: 'noopener noreferrer', text, ...attrs });

  function comparison() {
    const rows = [
      ['Bank files', 'Free', 'None', 'You download and add them'],
      ['SimpleFIN', 'About $15 a year, paid to SimpleFIN', 'Sign up and paste one token', 'By itself, about once a day'],
      ['Plaid', 'Free for up to 10 bank logins', 'A developer account and keys, with a short wait for approval', 'By itself, and also brings card interest rates and due dates'],
    ];
    const heads = ['Way', 'Cost', 'Setup', 'Updates'];
    return h('details', { class: 'disclosure' },
      h('summary', {}, icon('plus'), 'How does it compare?'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'stack' },
        h('thead', {}, h('tr', {}, heads.map((t) => h('th', { text: t })))),
        h('tbody', {}, rows.map((r) => h('tr', {}, r.map((t, i) => h('td', { 'data-label': heads[i], text: t }))))))),
      h('p', { class: 'muted', text: 'You can use more than one. SimpleFIN covers most banks, cards, loans and brokerages in the US and Canada.' }));
  }

  function tokenForm({ again }) {
    const input = h('textarea', {
      id: 'sf-token', rows: '3', required: '', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
      placeholder: 'One long line of letters and numbers', 'aria-describedby': 'sf-token-error',
    });
    if (state.practice) input.value = 'sample-token';
    const error = h('p', { id: 'sf-token-error', class: 'feed-error', role: 'alert', hidden: '' });
    const button = h('button', { type: 'submit', class: 'primary', id: 'sf-connect', text: 'Connect' });
    const form = h('form', {
      class: 'feed-form',
      onsubmit: (e) => {
        e.preventDefault();
        error.hidden = true;
        busy(button, async () => {
          try {
            const next = await apiWithStepUp(`${PATH}/connect`, { token: input.value });
            input.value = '';
            const found = next.accounts.filter((a) => a.choice === 'waiting').length;
            await show(next, found ? `Connected. ${plural(found, 'account')} found.` : 'Connected.');
          } catch (err) {
            if (err?.cancelled) return;
            // The token may be spent even though its accounts could not be listed yet.
            await load().catch(() => {});
            if (state.connected && !again) return show(state, err.message, true);
            error.textContent = err.message;
            error.hidden = false;
            input.focus();
          }
        });
      },
    }, h('label', { class: 'field' }, 'Setup token', input), error, h('div', {}, button));
    return form;
  }

  function step(n, title, ...body) {
    return h('li', { class: 'wizard-step' },
      h('div', { class: 'wizard-step-head' }, h('span', { class: 'wizard-step-num', 'aria-hidden': 'true', text: String(n) }), h('h3', { class: 'wizard-step-title', text: title })),
      h('div', { class: 'wizard-step-body' }, body));
  }

  function connectNodes() {
    const { links } = state;
    const steps = h('ol', { class: 'wizard-steps' },
      step(1, "Link your banks on SimpleFIN's site",
        h('p', { text: 'Make an account there and add your banks. You sign in to each bank there, so this dashboard never sees a bank password.' }),
        h('p', { class: 'feed-links' },
          outLink(links.create, 'Open SimpleFIN', { class: 'button' }),
          outLink(links.banks, 'Check that your banks are covered'))),
      step(2, 'Make a setup token',
        h('p', { text: 'Back on SimpleFIN, add this dashboard as a new app and copy the setup token it gives you. Each token works once.' })),
      step(3, 'Paste it here',
        state.practice ? h('p', { class: 'muted', text: 'This is sample data, so a made-up token is filled in. Press Connect to see what happens.' }) : null,
        tokenForm({ again: false })));
    return [
      h('h2', { id: 'bank-feeds-title', tabindex: '-1', text: 'Connect your banks with SimpleFIN' }),
      h('p', { class: 'muted lead', text: 'The simplest way to keep everything up to date: one token, no developer account. SimpleFIN is a separate service that costs $1.50 a month or $15 a year plus tax, for up to 25 banks.' }),
      steps,
      h('p', { class: 'muted', text: "SimpleFIN doesn't send card interest rates or payment due dates. You can add due dates yourself on the Calendar." }),
      comparison(),
    ];
  }

  function renewNodes() {
    return [
      h('h2', { id: 'bank-feeds-title', tabindex: '-1', text: 'SimpleFIN needs a new setup token' }),
      h('p', { class: 'muted lead', text: 'Your accounts and their history are still here. They only stopped updating.' }),
      h('p', { class: 'feed-links' }, outLink(state.links.create, 'Get a setup token', { class: 'button' })),
      tokenForm({ again: true }),
    ];
  }

  // -------------------------------------------------------------------------
  // What is each account?

  function accountRow(a) {
    if (!a.is_money) {
      return { node: h('li', {}, h('div', { class: 'feed-who' }, h('strong', { text: a.name }), h('span', { class: 'muted', text: a.institution ?? '' })),
        h('p', { class: 'muted', text: "Points or miles, not money, so it is left out." })), read: () => (a.choice === 'waiting' ? { id: a.id, choice: 'skip' } : null) };
    }
    const isAdded = a.choice === 'added';
    const own = state.own_accounts.filter((o) => o.currency === a.currency);
    const start = a.choice === 'skipped' || a.matches_plaid ? 'skip' : a.matches_own ? `own:${a.matches_own}` : 'new';
    const what = isAdded ? null : h('select', { 'aria-label': `What to do with ${a.name}` },
      h('option', { value: 'new', text: 'Add as a new account' }),
      own.map((o) => h('option', { value: `own:${o.id}`, text: `It is my ${[o.institution, o.name].filter(Boolean).join(' ')}${o.mask ? ` …${o.mask}` : ''}` })),
      h('option', { value: 'skip', text: 'Leave it out' }));
    if (what) what.value = start;
    const kind = h('select', { 'aria-label': `Kind of account for ${a.name}` }, state.kinds.map((k) => h('option', { value: k.key, text: k.label })));
    kind.value = a.kind;
    const owed = h('input', { type: 'checkbox', checked: a.owed_is_positive });
    const owedRow = h('label', { class: 'ask-check' }, owed, `The ${money(Math.abs(a.balance_cents ?? 0), a.currency)} is what I owe`);
    const kindRow = h('label', { class: 'field' }, 'Kind', kind);
    const amount = h('span', { class: 'feed-amount num' });
    const hint = h('p', { class: 'muted feed-hint' });

    const target = () => (what?.value.startsWith('own:') ? own.find((o) => o.id === Number(what.value.slice(4))) : null);
    const update = () => {
      const skip = what?.value === 'skip';
      const mine = target();
      const isCard = mine ? mine.type === 'credit' : kind.value === 'credit_card';
      const owes = mine ? ['credit', 'loan'].includes(mine.type) : Boolean(state.kinds.find((k) => k.key === kind.value)?.owed);
      kindRow.hidden = skip || Boolean(mine);
      owedRow.hidden = skip || !isCard || !(a.balance_cents > 0);
      const cents = a.balance_cents ?? 0;
      const credit = isCard && cents > 0 && !owed.checked;
      amount.textContent = a.balance_cents == null ? '' : owes && cents ? `${credit ? 'In your favor' : 'You owe'} ${money(Math.abs(cents), a.currency)}` : money(cents, a.currency);
      hint.textContent = skip
        ? a.matches_plaid && a.choice === 'waiting' ? `This looks like ${a.matches_plaid}, which Plaid already brings in. Adding it would count it twice.` : ''
        : mine ? 'Its history stays, and transactions you already have are not added again.' : '';
      hint.hidden = !hint.textContent;
    };
    what?.addEventListener('change', update);
    kind.addEventListener('change', update);
    owed.addEventListener('change', update);
    update();

    return {
      node: h('li', {},
        h('div', { class: 'feed-who' }, h('strong', { text: a.name }), h('span', { class: 'muted', text: a.institution ?? '' }), amount),
        h('div', { class: 'feed-choices' }, what ? h('label', { class: 'field' }, 'What to do', what) : null, kindRow),
        owedRow, hint),
      read() {
        const base = { id: a.id, kind: kind.value, owed_is_positive: owed.checked };
        if (isAdded) return base;
        if (what.value === 'skip') return { id: a.id, choice: 'skip' };
        const mine = target();
        return mine ? { ...base, choice: 'existing', account_id: mine.id } : { ...base, choice: 'new' };
      },
    };
  }

  function chooseNodes() {
    const waiting = state.accounts.filter((a) => a.choice === 'waiting');
    const rows = (choosing ? state.accounts : waiting).map(accountRow);
    const error = h('p', { class: 'feed-error', role: 'alert', hidden: '' });
    const button = h('button', { type: 'submit', class: 'primary', id: 'sf-save', text: waiting.length ? 'Add these accounts' : 'Save' });
    const form = h('form', {
      onsubmit: (e) => {
        e.preventDefault();
        error.hidden = true;
        busy(button, async () => {
          try {
            const next = await apiWithStepUp(`${PATH}/accounts`, { accounts: rows.map((r) => r.read()).filter(Boolean) });
            choosing = false;
            const r = next.result;
            if (r && !r.ok) return show(next, `Your accounts are added, but their transactions could not be fetched yet: ${r.error}`, true);
            await show(next, r ? `Done. ${plural(r.added, 'transaction')} added.${r.note ? ` ${r.note}` : ''}` : 'Saved.');
          } catch (err) {
            if (err?.cancelled) return;
            error.textContent = err.message;
            error.hidden = false;
          }
        });
      },
    },
    h('ul', { class: 'feed-list', id: 'sf-accounts' }, rows.map((r) => r.node)),
    error,
    h('div', { class: 'feed-links' }, button,
      choosing ? h('button', { type: 'button', class: 'ghost', text: 'Cancel', onclick: () => { choosing = false; render(); } }) : null));
    return [
      h('h2', { id: 'bank-feeds-title', tabindex: '-1', text: waiting.length ? 'Which accounts do you want here?' : 'Your SimpleFIN accounts' }),
      h('p', { class: 'muted lead', text: "SimpleFIN doesn't say what kind each account is, so check the guesses. If you already keep one here with bank files, choose it so nothing is counted twice." }),
      rows.length ? form : h('p', { class: 'muted', text: 'SimpleFIN has no accounts for you yet. Add your banks there, then look again.' }),
    ];
  }

  // -------------------------------------------------------------------------

  /** Two long setups on one page is one too many: Plaid's stays folded until someone starts it. */
  function foldPlaid() {
    const fold = $('plaid-wizard-fold');
    const summary = fold.querySelector('summary');
    const keys = plaidSetupStatus?.keys;
    const canFold = Boolean(state?.available) && !status.plaidEnabled && !keys?.sandbox?.saved && !keys?.production?.saved;
    if (canFold === !summary.hidden) return; // leaves it as the person last had it
    summary.hidden = !canFold;
    // Closed on the first look only: never on someone who just removed their keys there.
    if (!canFold) fold.open = true;
    else if (!plaidSeen) fold.open = false;
    plaidSeen = true;
  }

  function render() {
    foldPlaid();
    const section = $('bank-feeds-section');
    section.hidden = true;
    if (!state?.available) return;
    const waiting = state.accounts.some((a) => a.choice === 'waiting');
    const isFirst = !state.connected && state.connection_id == null;
    const nodes = isFirst ? connectNodes()
      : !state.connected || state.error_help?.link === state.links.create ? renewNodes()
        : waiting || choosing ? chooseNodes() : null;
    if (!nodes) return;
    // With Plaid already working this is a second way, so it stays folded.
    $('bank-feeds-panel').replaceChildren(...(isFirst && status.plaidEnabled && !state.practice
      ? [h('details', { class: 'disclosure feed-folded' }, h('summary', {}, icon('plus'), 'Also connect banks with SimpleFIN'), nodes)]
      : nodes));
    section.hidden = false;
  }

  async function refresh() {
    state = null;
    if (status?.capabilities?.bankFeeds) await load().catch(() => {});
    render();
  }

  async function removeFeed(c) {
    const v = await ask({
      title: 'Disconnect SimpleFIN?',
      text: 'This stops updates from every bank behind it and forgets the key.',
      fields: [{
        name: 'history', type: 'radio', label: 'What should happen to past transactions and balances?', value: 'keep',
        options: [
          { value: 'keep', label: 'Keep history (recommended)', desc: `${plural(c.account_count, 'account')} stay, and you can update them with bank files.` },
          { value: 'delete', label: 'Delete history', desc: `Permanently deletes ${plural(c.account_count, 'account')} with all transactions and balances, including any you imported into them.` },
        ],
      }],
      ok: 'Disconnect',
      danger: true,
    });
    if (!v) return;
    try {
      await apiWithStepUp(`/api/connections/${c.id}/remove`, { keepHistory: v.history !== 'delete' });
      choosing = false;
      await show(null, "Disconnected. To finish, also remove this app on SimpleFIN's site. Your subscription there goes on until you cancel it.");
      $('main').focus({ preventScroll: true });
    } catch (err) {
      if (!err?.cancelled) showMessage(err.message, true);
    }
  }

  /** The SimpleFIN line under "Bank connections". */
  function connectionRow(c, subtitle) {
    const help = c.error_help;
    const lookAgain = async (e) => busy(e.currentTarget, async () => {
      try {
        const next = await apiWithStepUp(`${PATH}/connect`, {});
        choosing = true;
        await show(next);
        $('bank-feeds-section').scrollIntoView({ block: 'start', behavior: reduceMotion() ? 'auto' : 'smooth' });
      } catch (err) {
        if (!err?.cancelled) showMessage(err.message, true);
      }
    });
    const small = (text, onclick, extra = {}) => h('button', { type: 'button', class: 'small ghost', text, onclick, ...extra });
    return h('li', { id: 'sf-connection' },
      h('div', {}, h('strong', { text: 'SimpleFIN' }),
        h('div', { class: 'muted', style: 'font-size:13px', text: subtitle }),
        help ? h('div', { class: 'conn-help' }, h('span', { text: help.action }), safeHttpsLink(help.link, help.link_label)) : null),
      h('div', { class: 'conn-right' },
        h('span', { class: `status-pill${c.status === 'active' ? '' : ' bad'}`, text: c.status_text }),
        small('Choose accounts', lookAgain, { id: 'sf-choose' }),
        c.account_count ? small('Pull history', (e) => pullFullHistory(e.currentTarget, { connectionId: c.id, name: 'SimpleFIN' }), { 'aria-label': 'Pull full history from SimpleFIN' }) : null,
        h('button', { type: 'button', class: 'small ghost danger', id: 'sf-remove', text: 'Disconnect', 'aria-label': 'Disconnect SimpleFIN', onclick: () => removeFeed(c) })));
  }

  window.BankFeeds = { refresh, connectionRow };
})();

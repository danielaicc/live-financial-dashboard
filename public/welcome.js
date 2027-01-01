// The first five minutes: the welcome screen on an empty dashboard, the short
// "finish setting up" list after it, and help finding each bank's download.
// Uses the helpers in app.js (h, icon, api, status, ...), which are ready by
// the time any of these functions run.
(function () {
  const SETTING = '/api/ui-settings/welcome';

  // Checked December 2026 against Apple's and U.S. Bank's own help pages and
  // step-by-step guides for the rest. Banks move their buttons, so steps name
  // what to look for, not where every pixel is.
  const BANKS = [
    { name: 'American Express', steps: ['Open Statements & Activity.', 'Pick a period, or Custom Date Range, and click Search.', 'Click Download and choose CSV.'], note: 'The download can be limited to recent activity and the last few statements.' },
    { name: 'Apple Card', steps: ['Go to card.apple.com and sign in.', 'Click Statements, then Export Transactions.', 'Choose your dates, pick CSV as the file format, and click Export.'], note: 'On an iPhone: Wallet, Apple Card, Card Balance, then Export Transactions.' },
    { name: 'Bank of America', steps: ['Open the account, so you see its list of transactions.', 'Click Download, near the top right of the list.', 'Choose a period, pick Microsoft Excel Format as the file type, and click Download transactions.'], note: 'Each file covers one statement period. Download several and drop them all in together.' },
    { name: 'Capital One', steps: ['Open the card or account.', 'For a card, open Statements & documents and choose Download transactions. For 360 checking or savings, look for Download near the top of the list.', 'Choose CSV and your dates, then click Export.'] },
    { name: 'Chase', steps: ['Open the account and scroll to its transactions.', 'Click the download arrow at the right of the Transactions bar.', 'Set File type to Spreadsheet (Excel, CSV), choose a date range, and click Download.'], note: 'Chase goes back up to 24 months.' },
    { name: 'Citi', steps: ['Open the card and find its transactions.', 'Use the filter to set your dates.', 'Click the download arrow above the list, choose CSV, and click Export.'], note: 'Citi usually goes back up to 24 months.' },
    { name: 'Discover', steps: ['Open the card, then Activity & Statements.', 'Look for Download near the list of transactions.', 'Choose your dates and CSV, then click Download.'] },
    { name: 'U.S. Bank', steps: ['Open the account.', 'In the Transactions box, click the download arrow in the top right corner.', 'Choose your dates and Spreadsheet (.CSV), then click Download.'], note: 'U.S. Bank goes back up to three years.' },
    { name: 'Wells Fargo', steps: ['Open the account.', 'Click Download Account Activity.', 'Enter your dates, choose Comma Delimited as the file format, and click Download.'] },
    { name: 'Another bank', steps: ['Open the card or account.', 'Look for Download or Export near the list of transactions.', 'Choose QFX, OFX or Quicken if it is offered. Otherwise choose CSV, sometimes called Spreadsheet or Excel.'], note: 'Most banks work, even ones that are not on this list.' },
  ];

  /** "Which bank?" and the steps for it. Used here and on the Import page. */
  function bankHelp() {
    const steps = h('div', { class: 'bank-help-steps', 'aria-live': 'polite' });
    const select = h('select', {
      onchange: () => {
        const bank = BANKS.find((b) => b.name === select.value);
        steps.replaceChildren(...(bank ? [
          h('ol', {}, h('li', { text: "Sign in on the website, not the phone app." }), bank.steps.map((s) => h('li', { text: s }))),
          bank.note ? h('p', { class: 'muted', text: bank.note }) : null,
          h('p', { class: 'muted', text: "Banks move their buttons, so the names may differ a little. Download each card and account separately. If your bank only offers PDF statements, those work too." }),
        ].filter(Boolean) : []));
      },
    },
    h('option', { value: '', text: 'Choose your bank…' }),
    BANKS.map((b) => h('option', { value: b.name, text: b.name })));
    return h('div', { class: 'bank-help' }, h('label', { class: 'field' }, 'Which bank is it?', select), steps);
  }

  function choice({ iconName, title, text, action, primary = false }) {
    return h('section', { class: `welcome-choice${primary ? ' primary-choice' : ''}` },
      icon(iconName), h('h2', { text: title }), h('p', { text }), action);
  }

  async function dismiss() {
    try {
      await api(SETTING, { value: { dismissed: true } });
      await route();
      $('main').focus({ preventScroll: true });
    } catch (err) {
      showMessage(err.message, true);
    }
  }

  async function openSample(button) {
    await busy(button, async () => {
      try {
        await SampleData.enter();
      } catch (err) {
        showMessage(err.message, true);
      }
    });
  }

  function welcomeNodes() {
    const canSample = Boolean(status?.capabilities?.sampleData);
    return [
      h('h1', { text: 'Welcome. Where would you like to start?' }),
      h('p', { class: 'muted welcome-lead', text: 'Pick one. You can do the others later, and nothing here is permanent.' }),
      h('div', { class: 'welcome-choices' }, [
        choice({
          primary: true,
          iconName: 'file',
          title: 'Add a bank file',
          text: "Download your transactions from your bank's website and drop the file in. You see everything before it is saved.",
          action: h('a', { class: 'button primary', href: '#/import', id: 'welcome-import', text: 'Add a file' }),
        }),
        choice({
          iconName: 'sync',
          title: 'Connect a bank',
          text: status?.plaidEnabled
            ? 'Sign in to your bank once, and balances and transactions keep themselves up to date.'
            : 'Balances and transactions keep themselves up to date. The simplest way is SimpleFIN, a separate service for about $15 a year: you paste one token. Plaid is free but takes more setup.',
          action: h('a', { class: 'button', href: '#/settings', id: 'welcome-connect', text: 'Connect a bank' }),
        }),
        canSample ? choice({
          iconName: 'search',
          title: 'Look around first',
          text: 'See the dashboard filled with a made-up household. It is kept apart from your own data, and you can leave at any time.',
          action: h('button', { type: 'button', id: 'welcome-sample', text: 'Show me sample data', onclick: (e) => openSample(e.currentTarget) }),
        }) : null,
      ]),
      h('details', { class: 'disclosure welcome-help' },
        h('summary', {}, icon('plus'), "How do I get a file from my bank?"), bankHelp()),
      h('button', { type: 'button', class: 'link-btn', id: 'welcome-dismiss', text: 'Skip this and show the empty dashboard', onclick: dismiss }),
    ];
  }

  /** What is left to do, worked out from the data itself, so it can't go stale. */
  function checklist(o) {
    const missing = o.accounts.filter((a) => a.balance_cents == null);
    return [
      { done: o.accounts.length > 0, text: 'Add your first account', href: '#/import' },
      { done: o.accounts.some((a) => a.transaction_count > 0), text: 'Bring in your transactions', href: '#/import' },
      {
        done: missing.length === 0,
        text: missing.length === 1
          ? `Enter today's balance for ${missing[0].display_name}, so your totals are right`
          : "Enter today's balance for each account, so your totals are right",
        href: '#/import',
      },
    ];
  }

  function checklistNodes(steps) {
    return [
      h('div', { class: 'section-head' },
        h('h2', { text: `Finish setting up · ${steps.filter((s) => s.done).length} of ${steps.length} done` }),
        h('button', { type: 'button', class: 'small ghost', text: 'Hide', 'aria-label': 'Hide the setup list', onclick: dismiss })),
      h('ul', { class: 'setup-list' }, steps.map((s) => h('li', { class: s.done ? 'done' : '' },
        s.done ? icon('check') : h('span', { class: 'todo-dot', 'aria-hidden': 'true' }),
        s.done ? h('span', {}, h('span', { class: 'sr-only', text: 'Done: ' }), s.text) : h('a', { href: s.href, text: s.text })))),
    ];
  }

  /** Called by the Overview with its data. Shows the welcome, the list, a one-line hint, or nothing. */
  async function render(o, scope) {
    const box = $('ov-welcome');
    const view = box.closest('.view');
    const inSample = status?.mode === 'demo';
    const empty = !meta.accounts.length && !meta.hidden_accounts?.length && !o.balance_sheet.owed_to_people_cents;
    const steps = empty || inSample || scope !== 'all' || !meta.accounts.length ? [] : checklist(o);
    const unfinished = steps.some((s) => !s.done);

    let dismissed = false;
    if (empty || unfinished) {
      const { value } = await api(SETTING);
      dismissed = Boolean(value?.dismissed);
    }

    const showWelcome = empty && !dismissed;
    view.toggleAttribute('data-first-run', showWelcome);
    if (showWelcome) {
      box.className = 'welcome';
      // Drawn once, so an open help panel survives a refresh.
      if (!$('welcome-import')) box.replaceChildren(...welcomeNodes());
    } else if (empty) {
      box.className = 'note';
      box.replaceChildren('Nothing here yet. ', h('a', { href: '#/import', text: 'Add a bank file' }), ' or ',
        h('a', { href: '#/settings', text: 'connect a bank' }), '.');
    } else if (unfinished && !dismissed) {
      box.className = 'panel';
      box.replaceChildren(...checklistNodes(steps));
    } else {
      box.replaceChildren();
    }
    box.hidden = !box.childNodes.length;
  }

  /** Says which accounts are missing from the totals because they use other money. */
  function renderLeftOut(el, data) {
    const left = data.left_out_accounts ?? [];
    el.hidden = !left.length;
    if (!left.length) return;
    const names = left.slice(0, 4).map((a) => `${a.name} (${a.balance_cents == null ? a.currency : money(a.balance_cents, a.currency)})`);
    if (left.length > 4) names.push(`${left.length - 4} more`);
    el.textContent = `Your accounts use more than one currency. Totals here are in ${data.currency} and leave out: ${names.join(', ')}.`;
  }

  window.Welcome = { render, bankHelp, openSample, renderLeftOut };
})();

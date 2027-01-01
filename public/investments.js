// The Investments page and its Overview panel: what you hold, the mix, gains
// and fund fees. Loaded before app.js and uses its helpers ($, h, api, ask,
// ...), so nothing here may run until a page is shown.

let invSeq = 0;
const INV_MAX_FILE = 12 * 1024 * 1024;

const invPrice = (price, currency) =>
  price.toLocaleString('en-US', { style: 'currency', currency, maximumFractionDigits: price < 1 ? 4 : 2 });
const invShares = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 4 });
const invPercent = (n) => `${n.toLocaleString('en-US', { maximumFractionDigits: 3 })}%`;
const invSigned = (cents, currency) => `${cents < 0 ? '−' : '+'}${money(Math.abs(cents), currency)}`;
const invTone = (cents) => (cents < 0 ? 'neg' : cents > 0 ? 'pos' : '');
/** "VTI, BND and 3 more" */
const invNames = (names) => (names.length > 4 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : listNames(names));
const invText = (v) => (v == null ? '' : String(v));

function drawInvestmentMix(box, o, limit = Infinity) {
  const rows = o.mix.slice(0, limit);
  Charts.hbars(box, rows.map((m) => ({
    label: m.share == null ? m.kind_label : `${m.kind_label} · ${m.share > 0 && m.share < 0.005 ? 'under 1' : Math.round(m.share * 100)}%`,
    value: m.value_cents,
  })), { format: (cents) => money0(cents, o.currency) });
}

function investmentStats(o) {
  const tile = (label, value, sub, cls = '') => h('div', { class: `stat ${cls}` }, h('span', { text: label }), h('strong', { text: value }), sub ? h('small', { text: sub }) : null);
  const { gain, fees } = o;
  const tiles = [tile('All investments', money0(o.total_cents, o.currency), plural(o.accounts.length, 'account'))];
  if (gain) {
    const part = gain.not_counted.length ? `On ${money0(gain.value_cents, o.currency)} of it` : 'Since you bought them';
    tiles.push(tile(gain.gain_cents < 0 ? 'Loss so far' : 'Gain so far', `${money0(Math.abs(gain.gain_cents), o.currency)} (${Math.abs(gain.gain_percent)}%)`, part, gain.gain_cents < 0 ? 'bad' : 'good'));
  }
  if (fees) tiles.push(tile('Fund fees a year', `About ${money0(fees.yearly_cents, o.currency)}`, `${invPercent(fees.average_percent)} of ${money0(fees.value_cents, o.currency)}`));
  return tiles;
}

function investmentNotes(o) {
  const notes = [];
  if (o.big_company) notes.push(`${o.big_company.name} makes up ${Math.round(o.big_company.share * 100)}% of your investments.`);
  if (o.gain?.not_counted.length) notes.push(`The gain leaves out ${invNames(o.gain.not_counted)}, because what you paid is not known.`);
  if (o.fees?.not_known.length) notes.push(`Fees leave out ${invNames(o.fees.not_known)}. Look up the "expense ratio" and add it with Edit.`);
  if (o.other_currency.length) notes.push(`Totals leave out ${listNames(o.other_currency)}, in another currency.`);
  return notes;
}

function holdingRow(x, account) {
  const cur = account.currency;
  const fromBank = account.holdings_from === 'bank';
  const sub = [x.symbol && x.symbol !== x.name ? x.symbol : null, x.kind_is_known ? x.kind_label : 'Kind not known', x.fee_percent ? `${invPercent(x.fee_percent)} a year` : null].filter(Boolean).join(' · ');
  const edit = h('button', { type: 'button', class: 'small ghost', 'data-focus-key': `holding-${x.id}`, 'aria-label': `Edit ${x.name}`, text: 'Edit', onclick: () => editHolding(x, account) });
  const remove = fromBank ? null : h('button', { type: 'button', class: 'small ghost danger', 'aria-label': `Remove ${x.name}`, text: 'Remove', onclick: () => removeHoldingRow(x, account) });
  return h('tr', {},
    h('td', { 'data-label': 'Holding' }, h('span', { class: 'inv-name' }, h('strong', { text: x.name }), h('small', { class: 'muted', text: sub }))),
    h('td', { class: 'num', 'data-label': 'Shares', text: x.shares == null ? '—' : invShares(x.shares) }),
    h('td', { class: 'num', 'data-label': 'Price' }, h('span', { class: 'inv-two' }, x.price == null ? '—' : invPrice(x.price, cur), h('small', { class: 'muted', text: shortDate(x.price_date) }))),
    h('td', { class: 'num', 'data-label': 'Value', text: money(x.value_cents, cur) }),
    h('td', { class: 'num', 'data-label': 'Gain' }, x.gain_cents == null
      ? h('span', { class: 'muted', text: '—' })
      : h('span', { class: `inv-two ${invTone(x.gain_cents)}` }, invSigned(x.gain_cents, cur), x.gain_percent == null ? null : h('small', { text: `${x.gain_percent < 0 ? '−' : ''}${Math.abs(x.gain_percent)}%` }))),
    h('td', { class: 'row-actions', 'data-label': '' }, h('div', {}, edit, remove)));
}

function investmentAccount(a) {
  const buttons = [];
  if (a.holdings_from === 'you') {
    if (a.holdings.length) buttons.push(h('button', { type: 'button', class: 'small', 'data-focus-key': `prices-${a.id}`, 'aria-label': `Update prices in ${a.name}`, text: 'Update prices', onclick: () => updateAccountPrices(a) }));
    buttons.push(h('button', { type: 'button', class: 'small ghost', 'data-focus-key': `add-${a.id}`, 'aria-label': `Add a holding to ${a.name}`, text: 'Add a holding', onclick: () => addHoldingDialog(a) }));
  }
  const body = [];
  if (a.ask_bank_connection_id) {
    body.push(h('div', { class: 'payoff-status' }, 'Plaid can keep this list up to date for you. ',
      h('button', { type: 'button', class: 'small', text: 'Get it from my bank', onclick: () => askBankForHoldings(a) })));
  } else if (a.bank_trouble && a.holdings_from === 'you') {
    body.push(h('p', { class: 'muted footnote', text: a.bank_trouble === 'unavailable'
      ? 'This bank doesn\'t share what the account holds through Plaid. Add a file or type it in instead.'
      : 'Getting this list from the bank didn\'t work last time. It is tried again with each sync.' }));
  }
  if (a.holdings.length) {
    body.push(h('div', { class: 'table-wrap' }, h('table', { class: 'stack' },
      h('thead', {}, h('tr', {}, h('th', { text: 'Holding' }), ...['Shares', 'Price', 'Value', 'Gain'].map((t) => h('th', { class: 'num', text: t })), h('th', {}, h('span', { class: 'sr-only', text: 'Actions' })))),
      h('tbody', {}, ...a.holdings.map((x) => holdingRow(x, a))))));
  } else {
    body.push(h('p', { class: 'muted', text: 'What\'s in this account isn\'t listed yet, so only its total is counted.' }));
  }
  if (a.unlisted_cents) {
    body.push(h('p', { class: 'muted footnote', text: `The holdings add up to ${money(a.holdings_cents, a.currency)}. The other ${money(a.unlisted_cents, a.currency)} of the balance is cash, or something not listed here.` }));
  }
  if (a.over_cents) {
    body.push(h('div', { class: 'payoff-status warn' },
      `These holdings add up to ${money(a.holdings_cents, a.currency)}, more than the balance of ${money(a.balance_cents, a.currency)}${a.balance_date ? ` from ${shortDate(a.balance_date)}` : ''}. `,
      a.is_own ? h('button', { type: 'button', class: 'small', text: `Use ${money(a.holdings_cents, a.currency)} as the balance`, onclick: () => useTotalAsBalance(a) }) : 'Update the prices to bring them back in line.'));
  }
  if (a.prices_are_old) body.push(h('p', { class: 'muted footnote', text: `Some prices are from ${shortDate(a.oldest_price_date)}. Use Update prices, or add a new file from your broker.` }));
  return h('section', { class: 'panel inv-account' },
    h('div', { class: 'inv-head' },
      h('div', {}, h('h2', { text: a.name }), h('p', { class: 'muted', text: a.is_own ? 'Added by you' : a.institution })),
      h('strong', { class: 'inv-balance num', text: money(a.balance_cents, a.currency) })),
    ...body,
    buttons.length ? h('div', { class: 'inv-buttons' }, ...buttons) : null);
}

async function renderInvestments() {
  $('inv-add').onclick = () => addHoldingDialog();
  const input = $('inv-file');
  $('inv-file-btn').onclick = () => input.click();
  input.onchange = () => {
    const [file] = input.files;
    if (file) previewHoldings(file);
    input.value = ''; // so the same file can be chosen again
  };

  const seq = ++invSeq;
  const o = await api('/api/investments');
  if (seq !== invSeq) return;
  const any = o.accounts.length > 0;
  $('inv-empty').hidden = any;
  $('inv-empty').querySelector('h2').textContent = Household.person ? `No investments under ${Household.label()} yet` : 'See what you own, and what it costs you';
  $('inv-stats').hidden = !any;
  $('inv-stats').replaceChildren(...investmentStats(o));
  const listed = o.accounts.some((a) => a.holdings.length);
  $('inv-mix-panel').hidden = !listed;
  if (listed) drawInvestmentMix($('inv-mix'), o);
  const notes = investmentNotes(o);
  $('inv-notes').replaceChildren(...notes.map((text) => h('li', { text })));
  $('inv-notes').hidden = !notes.length;
  $('inv-accounts').replaceChildren(...o.accounts.map(investmentAccount));
  $('inv-disclaimer').textContent = o.disclaimer;
  $('inv-disclaimer').hidden = !listed;
  investmentKinds = o.kinds;
  investmentAccountsNow = o.accounts;
}
let investmentKinds = [];
let investmentAccountsNow = [];

async function afterInvestmentChange(message, focusKey) {
  showMessage(message);
  const before = new Set(meta.accounts.map((a) => a.id));
  await loadMeta();
  const added = meta.accounts.filter((a) => !before.has(a.id));
  for (const a of added) await Household.claim(a.id);
  if (added.length && Household.person) await loadMeta();
  await renderInvestments();
  (focusKey && document.querySelector(`[data-focus-key="${focusKey}"]`) || $('inv-add')).focus();
}

const kindField = (value) => ({
  name: 'kind', label: 'What kind it is', type: 'select', value: value ?? '', required: false,
  options: [{ value: '', label: 'Let the app work it out' }, ...investmentKinds.map((k) => ({ value: k.kind, label: k.kind_label }))],
});
const feeField = (value, known) => ({
  name: 'fee', label: 'Yearly fee (%), called the expense ratio', inputmode: 'decimal', value: invText(value), placeholder: known != null ? `${known}` : '0.04', required: false,
});
const amountFields = (x = {}) => [
  { name: 'shares', label: 'Shares', inputmode: 'decimal', value: invText(x.shares), placeholder: '12.5', required: false },
  { name: 'price', label: 'Price of one share ($)', inputmode: 'decimal', value: invText(x.price), placeholder: '310.25', required: false },
  { name: 'value', label: 'Or just the total value ($)', inputmode: 'decimal', value: x.value_cents != null && (x.shares == null || x.price == null) ? typedDollars(x.value_cents) : '', placeholder: '3878.13', required: false },
  { name: 'cost', label: 'What you paid for all of it ($, optional)', inputmode: 'decimal', value: typedDollars(x.cost_cents), placeholder: '2900', required: false },
  { name: 'date', label: 'Day the price is from', type: 'date', value: x.price_date ?? today() },
];

async function addHoldingDialog(account = null) {
  let target = account;
  let newName = null;
  if (!target) {
    const own = investmentAccountsNow.filter((a) => a.holdings_from === 'you');
    const picked = await ask({
      title: 'Which account is it in?',
      fields: [
        own.length && { name: 'account', label: 'Account', type: 'select', options: [...own.map((a) => ({ value: String(a.id), label: a.name })), { value: 'new', label: 'A new account' }] },
        { name: 'name', label: own.length ? 'Name, for a new account' : 'Name for the account', placeholder: 'Roth IRA', maxlength: 60, required: !own.length },
      ].filter(Boolean),
      ok: 'Next',
      onSubmit: async (v) => {
        if ((!own.length || v.account === 'new') && !v.name.trim()) throw new Error('Give the new account a name.');
        return v;
      },
    });
    if (!picked) return;
    target = own.find((a) => String(a.id) === picked.account) ?? null;
    if (!target) newName = picked.name;
  }
  let id = null;
  const saved = await ask({
    title: `Add a holding to ${target?.name ?? newName}`,
    text: 'Your broker\'s site or latest statement shows all of this.',
    fields: [
      { name: 'symbol', label: 'Ticker, if it has one', placeholder: 'VTI', maxlength: 20, required: false },
      { name: 'name', label: 'Name', placeholder: 'Vanguard Total Stock Market', maxlength: 120, required: false },
      ...amountFields(),
    ],
    ok: 'Add holding',
    onSubmit: async (v) => {
      ({ id } = await api('/api/investments/holdings', { ...v, ...(target ? { account_id: target.id } : { new_account: newName }) }));
    },
  });
  if (!saved && id == null) return;
  await afterInvestmentChange('Holding added.', `holding-${id}`);
}

async function editHolding(x, account) {
  const fromBank = account.holdings_from === 'bank';
  const saved = await ask({
    title: x.name,
    text: fromBank ? 'The shares and value come from your bank. These two are yours to set, and they count wherever you hold this.' : 'The kind and the fee count wherever you hold this.',
    fields: [
      ...(fromBank ? [] : [
        { name: 'symbol', label: 'Ticker, if it has one', value: invText(x.symbol), maxlength: 20, required: false },
        { name: 'name', label: 'Name', value: x.name, maxlength: 120 },
        ...amountFields(x),
      ]),
      kindField(x.typed.kind),
      feeField(x.typed.fee_percent, x.fee_percent),
    ],
    ok: 'Save',
    onSubmit: (v) => api(`/api/investments/holdings/${x.id}/update`, v),
  });
  if (saved) await afterInvestmentChange('Holding updated.', `holding-${x.id}`);
}

async function removeHoldingRow(x, account) {
  const ok = await ask({
    title: `Remove ${x.name}?`,
    text: account.is_own && account.holdings_cents === account.balance_cents ? `The balance of ${account.name} goes down by ${money(x.value_cents, account.currency)} too.` : 'This only changes the list. The balance of the account stays the same.',
    ok: 'Remove holding', danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/investments/holdings/${x.id}/delete`, {});
    await afterInvestmentChange('Holding removed.', `add-${account.id}`);
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function updateAccountPrices(account) {
  const byPrice = (x) => x.shares != null && x.price != null;
  const saved = await ask({
    title: `Update prices in ${account.name}`,
    text: 'Leave a box empty to keep what is there.',
    fields: [
      { name: 'date', label: 'Day the prices are from', type: 'date', value: today() },
      ...account.holdings.map((x) => ({
        name: `h${x.id}`, inputmode: 'decimal', required: false,
        label: byPrice(x) ? `${x.symbol ?? x.name}: price of one share ($)` : `${x.symbol ?? x.name}: total value ($)`,
        placeholder: byPrice(x) ? invText(x.price) : typedDollars(x.value_cents),
      })),
    ],
    ok: 'Save prices',
    onSubmit: (v) => api(`/api/investments/accounts/${account.id}/prices`, {
      date: v.date,
      prices: account.holdings.map((x) => ({ id: x.id, [byPrice(x) ? 'price' : 'value']: v[`h${x.id}`] })),
    }),
  });
  if (saved) await afterInvestmentChange('Prices updated.', `prices-${account.id}`);
}

async function useTotalAsBalance(account) {
  try {
    await api(`/api/investments/accounts/${account.id}/use-total`, {});
    await afterInvestmentChange('Balance updated.', `prices-${account.id}`);
  } catch (err) {
    showMessage(err.message, true);
  }
}

async function askBankForHoldings(account) {
  const ok = await ask({
    title: `Get holdings from ${account.institution}?`,
    text: 'Plaid opens so you can agree to share them. After that they update with each sync.',
    warning: 'On a paid Plaid plan this adds a monthly charge for this bank, and Plaid only stops it when you remove the bank here. Adding a file from your broker is free.',
    ok: 'Open Plaid',
  });
  if (ok) openLink(account.ask_bank_connection_id, { addProducts: ['investments'] });
}

// ---------------------------------------------------------------------------
// A file from a broker: check it, pick the accounts, save

async function previewHoldings(file) {
  const box = $('inv-preview');
  box.hidden = false;
  const close = () => {
    box.hidden = true;
    box.replaceChildren();
    $('inv-file-btn').focus();
  };
  const fail = (message) => box.replaceChildren(h('h2', { text: file.name }), h('p', { class: 'error', role: 'alert', text: message }),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'ghost', text: 'Close', onclick: close })));
  if (file.size > INV_MAX_FILE) return fail('That file is too big to be a list of holdings.');
  let p;
  let content;
  try {
    content = await file.text();
    p = await api('/api/import/holdings/preview', { filename: file.name, content });
  } catch (err) {
    return fail(err.message);
  }

  const parts = p.accounts.map((part, i) => {
    const name = part.name || (part.last_digits ? `Account ${part.last_digits}` : 'Investments');
    const select = h('select', {},
      ...p.own_accounts.map((a) => h('option', { value: String(a.id), text: a.name })),
      h('option', { value: 'new', text: 'A new account' }),
      p.accounts.length > 1 ? h('option', { value: 'skip', text: 'Leave it out' }) : null);
    select.value = String(part.suggested_account_id ?? 'new');
    const nameInput = h('input', { type: 'text', value: name, maxlength: 60 });
    const nameField = h('label', { class: 'field' }, 'Name for the new account', nameInput);
    const effect = h('p', { class: 'muted footnote' });
    const sync = () => {
      nameField.hidden = select.value !== 'new';
      const own = p.own_accounts.find((a) => String(a.id) === select.value);
      effect.textContent = [
        own?.holding_count ? `Replaces the ${plural(own.holding_count, 'holding')} listed there now.` : null,
        own && !own.linked ? `Its balance becomes ${money(part.total_cents, own.currency)}.` : own ? 'Its balance still comes from the bank.' : null,
      ].filter(Boolean).join(' ');
    };
    select.onchange = sync;
    sync();
    return {
      value: () => ({ key: part.key, account_id: select.value, name: nameInput.value }),
      el: h('div', { class: 'inv-part' },
        h('p', {}, h('strong', { text: name }), ` · ${plural(part.holdings.length, 'holding')} · ${money(part.total_cents)}`),
        h('details', { open: p.accounts.length === 1 }, h('summary', { text: 'See what was read' }),
          h('ul', { class: 'inv-read' }, ...part.holdings.map((x) => h('li', {}, h('span', { text: x.symbol && x.symbol !== x.name ? `${x.symbol} · ${x.name}` : x.name }), h('strong', { class: 'num', text: money(x.value_cents) }))))),
        h('div', { class: 'inv-choice' }, h('label', { class: 'field' }, `Where do these go${p.accounts.length > 1 ? ` (${i + 1} of ${p.accounts.length})` : ''}?`, select), nameField),
        effect),
    };
  });
  const date = h('input', { type: 'date', value: p.date ?? today(), max: today() });
  const error = h('p', { class: 'error', role: 'alert', hidden: true });
  const save = h('button', { type: 'button', class: 'primary', text: 'Save holdings' });
  save.onclick = () => busy(save, async () => {
    try {
      await api('/api/import/holdings/save', { filename: file.name, content, date: date.value, accounts: parts.map((x) => x.value()) });
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      return;
    }
    close();
    await afterInvestmentChange('Holdings saved.');
  });
  box.replaceChildren(h('h2', { tabindex: '-1', text: `Check ${file.name}` }),
    ...parts.map((x) => x.el),
    p.skipped ? h('p', { class: 'muted footnote', text: `${plural(p.skipped, 'line')} had no value and ${p.skipped === 1 ? 'was' : 'were'} left out.` }) : '',
    h('label', { class: 'field inv-date' }, p.date ? 'Prices are from' : 'Prices are from (the file doesn\'t say, so check this)', date),
    error,
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'ghost', text: 'Cancel', onclick: close }), save));
  box.querySelector('h2').focus();
}

/** The Overview's Investments panel. Resolves to true when there is nothing to show. */
async function renderInvestmentsPanel(box) {
  const o = await api('/api/investments');
  if (!o.accounts.length) {
    box.replaceChildren(h('p', { class: 'muted', text: 'No investment accounts yet.' }));
    return true;
  }
  const line = [h('strong', { class: 'inv-balance num', text: money0(o.total_cents, o.currency) })];
  if (o.gain) line.push(h('span', { class: invTone(o.gain.gain_cents), text: `${o.gain.gain_cents < 0 ? '−' : '+'}${money0(Math.abs(o.gain.gain_cents), o.currency)} (${Math.abs(o.gain.gain_percent)}%) since you bought` }));
  const listed = o.accounts.some((a) => a.holdings.length);
  const bars = h('div', { class: 'bars' });
  box.replaceChildren(h('p', { class: 'inv-line' }, ...line),
    listed ? bars : h('p', { class: 'muted' }, 'Add what these accounts hold to see the mix, gains and fees. ', h('a', { href: '#/investments', text: 'Add it' })));
  if (listed) drawInvestmentMix(bars, o, 4);
  return false;
}

// "OK until payday": the page and its Overview panel. Loaded before app.js and
// uses its helpers ($, h, api, ask, ...), so nothing here may run until a page
// is shown. All the figures come from src/services/payday.js.

const weekday = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const listNames = (names) => new Intl.ListFormat('en-US').format(names);
const rangeText = (low, high) => (low === high ? `About ${money0(low)}` : `About ${money0(low)} to ${money0(high)}`);

/** The answer in one line, plus one line of context. */
function paydayAnswer(p) {
  const old = p.accounts.filter((a) => a.counted && a.is_old);
  if (p.state === 'no_accounts' && Household.person) return { text: `No checking account under ${Household.label()}`, sub: 'This needs the account pay goes into and bills come out of. Choose Everyone to see the whole household.' };
  if (p.state === 'no_accounts') return { text: 'Add a checking account to see this', sub: 'It needs the account your pay goes into and your bills come out of.', links: [['#/import', 'Import a bank file'], ['#/settings', 'Banks & sync']] };
  if (p.state === 'no_balance') return { text: 'A balance is missing', sub: 'Add the current balance of the account your bills come out of.', links: [['#/import', 'Add a balance']] };
  if (p.state === 'old_balance') {
    return {
      text: 'Your balance is too old to answer this',
      sub: `${listNames(old.map((a) => `${a.name} is from ${shortDate(a.balance_date)}`))}. A guess from old numbers could leave you short.`,
      links: old.some((a) => a.is_linked) ? [['#/settings', 'Sync your bank']] : [['#/import', 'Import a newer file']],
    };
  }
  const f = p.free;
  const when = p.payday ? `payday, ${weekday(f.until)}` : weekday(f.until);
  const sub = p.payday
    ? 'An estimate, after your bills and usual everyday spending.'
    : 'No regular payday found yet, so this looks two weeks ahead. You can add your pay below.';
  if (f.status === 'short') return { tone: 'neg', text: `You could be about ${money0(-f.high_rounded_cents)} short before ${when}`, sub: 'Bills and usual spending come to more than what is in the bank.' };
  if (f.status === 'tight') return { tone: 'warn', text: `Up to ${money0(f.high_rounded_cents)} is free until ${when}`, sub: 'It could also be nothing, if you spend a bit more than usual.' };
  return { text: `${rangeText(f.low_rounded_cents, f.high_rounded_cents)} is free until ${when}`, sub };
}

const paydayLinks = (links = []) => links.map(([href, label]) => h('a', { class: 'button small', href, text: label }));

function paydayWarning(p) {
  if (!p.warning) return null;
  const keep = p.settings.keep_cents;
  const what = keep ? `under the ${money0(keep)} you want to keep` : 'below zero';
  return h('p', { class: 'pd-warning' }, icon('alert'),
    `${p.warning.level === 'likely' ? 'Your money is on course to drop' : 'If you spend a bit more than usual, your money could drop'} ${what} on ${weekday(p.warning.date)}.`);
}

/** The panel on the Overview. */
async function renderPaydayPanel() {
  const box = $('ov-payday');
  try {
    const p = await api('/api/payday');
    const a = paydayAnswer(p);
    box.replaceChildren(...[
      h('p', { class: `pd-answer ${a.tone ?? ''}`, text: a.text }),
      h('p', { class: 'muted hint', text: a.sub }),
      paydayWarning(p),
      a.links ? h('div', { class: 'actions' }, paydayLinks(a.links)) : null].filter(Boolean));
  } catch {
    box.replaceChildren(h('p', { class: 'muted', text: 'This could not be worked out right now.' }));
  }
}

async function renderPayday() {
  const p = await api('/api/payday');
  const a = paydayAnswer(p);
  const ready = p.state === 'ready';
  Welcome.renderLeftOut($('pd-currency'), p);
  $('pd-answer').replaceChildren(...[
    h('p', { class: `pd-answer big ${a.tone ?? ''}`, text: a.text }),
    h('p', { class: 'muted', text: a.sub }),
    a.links ? h('div', { class: 'actions' }, paydayLinks(a.links)) : null].filter(Boolean));
  for (const id of ['pd-afford', 'pd-working-panel', 'pd-next']) $(id).hidden = !ready;
  drawPaydayAccounts(p);
  $('pd-add').onclick = () => editScheduled(null, { frequency: 'once' });
  if (!ready) return;
  drawPaydayWorking(p);
  drawNextDays(p);
  $('pd-afford-form').onsubmit = (e) => { e.preventDefault(); checkPurchase(); };
  // Settings may have changed since the last check.
  $('pd-afford-result').replaceChildren();
}

async function savePayday(p, change) {
  const { keep_cents, include_everyday, account_ids } = p.settings;
  await api('/api/ui-settings/payday', { value: { keep_cents, include_everyday, account_ids, ...change } });
}
async function changePayday(p, change) {
  const focused = document.activeElement?.id;
  try {
    await savePayday(p, change);
  } catch (err) {
    showMessage(err.message, true);
  }
  await route();
  if (focused) $(focused)?.focus();
}

function drawPaydayWorking(p) {
  const row = (label, sub, amount, extra) => h('li', {},
    h('span', { class: 'pay-main' }, h('strong', { text: label }), sub ? h('span', { class: 'pay-sub', text: sub }) : null, extra ?? null),
    h('strong', { class: 'num pay-amount', text: amount }));
  const minus = (cents) => (cents ? `−${money0(cents)}` : money0(0));
  const { everyday: e, settings } = p;
  const until = weekday(p.free.until);
  const everydayAmount = !e || !settings.include_everyday ? 'Not counted'
    : e.low_cents === e.high_cents ? minus(e.high_cents) : `−${money0(e.low_cents)} to −${money0(e.high_cents)}`;
  const everydaySub = !e
    ? 'Needs about six weeks of transactions before it can be estimated.'
    : `Groceries, gas, cash and money sent to savings or friends. In the last three months this was about ${money0(e.monthly_cents)} a month.${e.left_out_count ? ` ${plural(e.left_out_count, 'unusually large payment')} left out.` : ''}`;
  $('pd-working').replaceChildren(
    row('In your bank now', listNames(p.accounts.filter((a) => a.counted).map((a) => a.name)), money0(p.cash_cents)),
    row(`Bills through ${until}`, p.bills.length ? listNames(p.bills.map((b) => `${b.name} ${money0(b.amount_cents)}`)) : 'None found', minus(p.bills_cents)),
    row('Usual everyday spending', everydaySub, everydayAmount, e ? h('label', { class: 'switch' },
      h('input', { type: 'checkbox', id: 'pd-everyday', checked: settings.include_everyday, onchange: (ev) => changePayday(p, { include_everyday: ev.target.checked }) }),
      ' Count it') : null),
    row('Amount to always keep', 'Kept aside, so you never plan down to zero.', minus(settings.keep_cents),
      h('span', {}, h('button', { type: 'button', class: 'small ghost', id: 'pd-keep', text: 'Change', 'aria-label': 'Change the amount to always keep', onclick: () => editKeep(p) }))),
    h('li', { class: 'pd-total' }, h('strong', { text: 'Free to spend, rounded down' }),
      h('strong', { class: 'num', text: p.free.low_rounded_cents === p.free.high_rounded_cents
        ? money0(p.free.low_rounded_cents) : `${money0(p.free.low_rounded_cents)} to ${money0(p.free.high_rounded_cents)}` })));

  const notes = [];
  const card = p.bills.find((b) => b.basis === 'in_full' || b.basis === 'last_payment');
  if (card) notes.push('Card payments follow what you usually do: the whole statement if you pay in full, otherwise about what you paid last time.');
  const sameDay = p.payday ? p.bills.filter((b) => b.date === p.payday.date) : [];
  if (sameDay.length) notes.push(`Due on payday itself: ${listNames(sameDay.map((b) => b.name))}. Counted here, in case it leaves before your pay arrives.`);
  if (p.unknown_cards.length) notes.push(`Not counted: ${listNames(p.unknown_cards)}, because the payment is not known. Use "Add something" below if you know it.`);
  if (p.late_income.length) notes.push(`Not counted until it arrives: ${listNames(p.late_income.map((i) => `${i.name}, expected ${shortDate(i.due_date)}`))}.`);
  if (p.other_income.length) notes.push(`Smaller income before then is not counted: ${listNames(p.other_income.map((i) => `${i.name} ${money0(i.amount_cents)}`))}.`);
  const elsewhere = p.accounts.filter((a) => !a.counted && a.balance_cents > 0);
  if (elsewhere.length) notes.push(`Not counted: ${listNames(elsewhere.map((a) => a.name))}.${Household.person ? '' : ' You can change that under "Accounts to count".'}`);
  if (p.typed_payments_left_out) notes.push('Payments you typed in yourself are not counted here, because they are not on anyone\'s account. Choose Everyone to include them.');
  $('pd-notes').replaceChildren(...notes.map((text) => h('li', { text })));
}

function drawPaydayAccounts(p) {
  // The saved choice is for the whole household, so it is made with Everyone picked.
  $('pd-accounts-wrap').hidden = p.accounts.length < 2 || Boolean(Household.person);
  $('pd-accounts').replaceChildren(...p.accounts.map((a) => h('label', {},
    h('input', {
      type: 'checkbox', id: `pd-acct-${a.id}`, checked: a.counted,
      onchange: () => {
        const ids = p.accounts.filter((x) => $(`pd-acct-${x.id}`).checked).map((x) => x.id);
        if (ids.length) return changePayday(p, { account_ids: ids });
        $(`pd-acct-${a.id}`).checked = true;
        showMessage('Keep at least one account.', true);
      },
    }), ` ${a.name} `, h('span', { class: 'muted', text: money0(a.balance_cents) }))));
}

async function editKeep(p) {
  const saved = await ask({
    title: 'How much do you always want to keep?',
    text: 'The app holds this back and warns you if your money could drop below it. Enter 0 for none.',
    fields: [{ name: 'amount', label: 'Amount ($)', inputmode: 'decimal', value: String(p.settings.keep_cents / 100) }],
    ok: 'Save',
    onSubmit: ({ amount }) => {
      const text = amount.trim().replace(/[$,\s]/g, '');
      if (!/^\d{1,9}(\.\d{1,2})?$/.test(text)) throw new Error('Enter an amount like 300.');
      return savePayday(p, { keep_cents: Math.round(Number(text) * 100) });
    },
  });
  if (!saved) return;
  await route();
  $('pd-keep')?.focus();
}

async function checkPurchase() {
  const box = $('pd-afford-result');
  const amount = $('pd-afford-amount').value.trim().replace(/[$\s]/g, '');
  const say = (tone, title, text) => box.replaceChildren(h('strong', { class: tone, text: title }), h('span', { text }));
  if (!(Number(amount.replace(/,/g, '')) > 0)) return say('', 'Enter an amount', 'For example 120.');
  let p;
  try {
    p = await api(`/api/payday?amount=${encodeURIComponent(amount)}`);
  } catch {
    return say('', 'That amount did not work', 'Enter an amount like 120 or 120.50.');
  }
  if (!p.purchase) return renderPayday(); // balances got too old meanwhile
  const { verdict, problem_date: problem, fits_from: from, amount_cents: cents } = p.purchase;
  const until = p.payday ? 'payday' : weekday(p.free.until);
  const what = money0(cents);
  if (verdict === 'yes') return say('pos', 'Yes, it fits', `${what} still leaves enough for your bills and usual spending over the next 30 days.`);
  if (verdict === 'tight') {
    return say('warn', 'It would be tight', problem
      ? `${what} fits before ${until}, but your money could run low around ${weekday(problem)}.`
      : `${what} only fits if you spend less than usual until ${until}.`);
  }
  const later = from ? ` It looks like it would fit from ${weekday(from)}.` : ' It does not look like it fits in the next 30 days.';
  return say('neg', 'Not right now', (problem
    ? `${what} would fit before ${until}, but your money would then run short around ${weekday(problem)}.`
    : `${what} is more than what is free until ${until}.`) + later);
}

const BASIS_TEXT = { in_full: 'whole statement', last_payment: 'about what you paid last time', minimum: 'minimum payment' };

function drawNextDays(p) {
  const low = p.lowest;
  $('pd-low').replaceChildren(...[
    h('p', {}, 'Lowest on ', h('strong', { text: weekday(low.date) }), ': about ',
      h('strong', { class: low.expected_cents < 0 ? 'neg' : null, text: money0(low.expected_cents) }), '.'),
    paydayWarning(p)].filter(Boolean));

  const byDay = new Map();
  for (const e of p.entries) byDay.set(e.date, [...(byDay.get(e.date) ?? []), e]);
  const hasRange = p.days.some((d) => d.low_cents !== d.high_cents);
  const keep = p.settings.keep_cents;
  Charts.lines($('pd-chart'), {
    points: p.days.map((d) => ({
      date: d.date,
      notes: [
        ...(hasRange ? [`Likely between ${money0(d.low_cents)} and ${money0(d.high_cents)}`] : []),
        ...(byDay.get(d.date) ?? []).map((e) => `${e.name} ${e.direction === 'in' ? '+' : '−'}${money0(e.amount_cents)}`),
      ],
    })),
    band: hasRange ? { low: p.days.map((d) => d.low_cents), high: p.days.map((d) => d.high_cents), className: 'c-net' } : null,
    series: [
      { name: 'In the bank', className: 'c-net', values: p.days.map((d) => d.expected_cents) },
      ...(keep ? [{ name: 'Amount to keep', className: 'c-debt', dashed: true, values: p.days.map(() => keep) }] : []),
    ],
    height: 220,
    ariaLabel: `Expected bank balance for the next 30 days, lowest on ${shortDate(low.date)} at about ${money0(low.expected_cents)}`,
  });
  $('pd-legend').replaceChildren(...[
    h('span', {}, h('span', { class: 'sw c-net' }), 'Expected'),
    hasRange ? h('span', {}, h('span', { class: 'sw pd-band' }), 'Depends on everyday spending') : null,
    keep ? h('span', {}, h('span', { class: 'sw c-debt' }), 'Amount to keep') : null].filter(Boolean));

  $('pd-entries').replaceChildren(...(p.entries.length ? p.entries.map((e) => {
    const d = new Date(`${e.due_date}T12:00:00`);
    const sub = [e.status === 'unconfirmed' ? 'Not seen in your bank yet' : paymentStatus({ ...e, date: e.due_date }), BASIS_TEXT[e.basis] ?? KIND_TEXT[e.kind]];
    return h('li', {},
      h('span', { class: 'date-chip' }, d.toLocaleString('en-US', { month: 'short' }), h('strong', { text: String(d.getDate()) })),
      h('span', { class: 'pay-main' }, h('strong', { text: e.name }), h('span', { class: `pay-sub${e.status === 'overdue' ? ' neg' : ''}`, text: sub.filter(Boolean).join(' · ') })),
      h('span', { class: 'pd-entry-end' },
        h('strong', { class: `num pay-amount${e.direction === 'in' ? ' pos' : ''}`, text: paymentAmount(e) }),
        e.source === 'card' ? null : h('button', { type: 'button', class: 'small ghost danger', text: 'Remove', 'aria-label': `Remove ${e.name}, ${shortDate(e.due_date)}`, onclick: () => removePayment(e) })));
  }) : [h('li', { class: 'cal-note muted', text: 'No bills or pay found yet. The app spots them after about three months of transactions, or use "Add something".' })]));
}

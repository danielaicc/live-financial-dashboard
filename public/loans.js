// Loan payoff: the top half of the Loans & gifts page and the loan rows of the
// Overview panel. Loaded before app.js and uses its helpers ($, h, api, ask,
// ...), so nothing here may run until a page is shown.

const loanState = { extra: 100, seq: 0 };
const loansUrl = () => `/api/loans?extra=${loanState.extra}`;
const LOAN_KIND_OPTIONS = [
  { value: 'mortgage', label: 'Mortgage' }, { value: 'car_loan', label: 'Car loan' },
  { value: 'student_loan', label: 'Student loan' }, { value: 'loan', label: 'Other loan' },
];

const loanMoney = (cents, currency = 'USD') =>
  (cents == null ? '—' : (cents / 100).toLocaleString('en-US', { style: 'currency', currency, maximumFractionDigits: 0 }));

/** 57 -> "4 years 9 months" */
function monthsText(n) {
  const years = Math.floor(n / 12);
  const months = n % 12;
  return [years && plural(years, 'year'), (months || !years) && plural(months, 'month')].filter(Boolean).join(' ');
}

/** The next payment, split into where the money goes. */
function paymentSplit(loan) {
  const p = loan.next_payment;
  const parts = [
    ['interest', 'Interest', p.interest_cents],
    ['principal', 'Pays down the loan', p.principal_cents],
    ['escrow', 'Taxes and insurance', p.escrow_cents],
  ].filter(([, , v]) => v > 0);
  return h('div', { class: 'loan-block' },
    h('h4', { text: 'Where your next payment goes' }),
    h('div', { class: 'loan-split', 'aria-hidden': 'true' }, ...parts.map(([cls, , v]) => h('span', { class: `loan-${cls}`, style: `flex-grow:${v}` }))),
    h('ul', { class: 'loan-key' }, ...parts.map(([cls, label, v]) => h('li', {},
      h('span', { class: `sw loan-${cls}`, 'aria-hidden': 'true' }), label, h('strong', { class: 'num', text: loanMoney(v, loan.currency) })))));
}

/** Two bars on one time scale: as it is, and with the extra payment. */
function extraComparison(loan) {
  const x = loan.with_extra;
  const row = (label, months, month, cls = '') => h('div', { class: `loan-race-row ${cls}` },
    h('span', { text: label }),
    h('span', { class: 'loan-race-track', 'aria-hidden': 'true' }, h('span', { style: `width:${Math.max(2, (months / loan.months_left) * 100)}%` })),
    h('strong', { class: 'num', text: formatPayoffMonth(month) }));
  const sooner = x.months_saved > 0 ? `${monthsText(x.months_saved)} sooner` : 'In the same month';
  return h('div', { class: 'loan-block' },
    h('h4', { text: `What ${loanMoney(x.extra_cents, loan.currency)} more a month does` }),
    row('As it is', loan.months_left, loan.payoff_month),
    row('With extra', x.months_left, x.payoff_month, 'faster'),
    h('p', { class: 'loan-saves' }, `${sooner}, and `, h('strong', { text: `${loanMoney(x.interest_saved_cents, loan.currency)} less interest` }), '.'));
}

function loanNotes(loan) {
  const notes = [];
  if (loan.owed_is_estimate && loan.status === 'ready') {
    notes.push(`What you owe is worked out from ${loanMoney(loan.balance_cents, loan.currency)} on ${shortDate(loan.balance_date)} and the payments since.`);
  }
  if (loan.escrow_unknown) notes.push('If this payment includes property tax or insurance, add that amount under Edit. Otherwise the payoff date shown is too early.');
  if (loan.payment_may_be_shared) notes.push('Your lender lists the same payment on more than one loan. If you make one payment for all of them, type each loan’s share under Edit.');
  if (loan.rate_can_change) notes.push('This rate can change, so the date can too.');
  return notes;
}

function loanCard(loan, best) {
  const cur = loan.currency;
  const head = h('div', { class: 'loan-head' },
    h('div', {}, h('h3', { text: loan.name }),
      h('div', { class: 'muted', text: [loan.kind_label, loan.is_own ? 'added by you' : loan.lender].join(' · ') })),
    h('div', { class: 'loan-actions' },
      h('button', { type: 'button', class: 'small ghost', 'data-focus-key': `loan-edit-${loan.id}`, 'aria-label': `Edit ${loan.name}`, text: 'Edit', onclick: () => editLoan(loan) }),
      loan.is_own ? h('button', { type: 'button', class: 'small ghost danger', 'aria-label': `Remove ${loan.name}`, text: 'Remove', onclick: () => removeLoan(loan) }) : null));

  const body = [];
  if (loan.status === 'ready') {
    body.push(
      h('p', { class: 'loan-answer' }, 'Paid off in ', h('strong', { text: formatPayoffMonth(loan.payoff_month) }),
        h('span', { class: 'muted', text: `${monthsText(loan.months_left)} to go` })),
      h('dl', { class: 'loan-facts' }, ...[
        ['You owe', `${loan.owed_is_estimate ? 'About ' : ''}${loanMoney(loan.owed_now_cents, cur)}`],
        ['Interest still to pay', loanMoney(loan.interest_left_cents, cur)],
        ['Monthly payment', loanMoney(loan.payment_cents, cur)],
        ['Interest rate', `${loan.rate_percent}%`],
      ].map(([label, value]) => h('div', {}, h('dt', { text: label }), h('dd', { class: 'num', text: value })))),
      h('div', { class: 'loan-blocks' }, paymentSplit(loan), loan.with_extra ? extraComparison(loan) : null));
    if (best) body.push(h('p', { class: 'loan-best', text: 'This loan has your highest interest rate, so each extra dollar saves the most here.' }));
  } else if (loan.status === 'needs_details') {
    const labels = { balance: 'what you owe', rate: 'the interest rate', payment: 'the monthly payment' };
    body.push(
      loan.balance_cents != null ? h('p', { class: 'loan-answer' }, 'You owe ', h('strong', { text: loanMoney(loan.balance_cents, cur) })) : null,
      h('div', { class: 'payoff-status' }, `Add ${listNames(loan.missing.map((m) => labels[m]))} to see when this is paid off. Your latest statement shows it. `,
        h('button', { type: 'button', class: 'small', text: 'Add details', onclick: () => editLoan(loan) }),
        loan.ask_bank_connection_id ? h('button', { type: 'button', class: 'small', text: 'Get them from my bank', onclick: () => openLink(loan.ask_bank_connection_id, { addProducts: ['liabilities'] }) }) : null));
  } else if (loan.status === 'payment_too_low') {
    const { interest_cents: interest, to_loan_cents: paid } = loan.next_payment;
    body.push(
      h('p', { class: 'loan-answer' }, 'You owe ', h('strong', { text: loanMoney(loan.owed_now_cents, cur) })),
      h('div', { class: 'payoff-status warn', text: paid <= interest
        ? `This loan is not shrinking. It adds about ${loanMoney(interest, cur)} of interest a month, and ${loanMoney(paid, cur)} of your payment goes to the loan. If that looks wrong, check the numbers under Edit. If it is right, ask your lender about your options.`
        : `At ${loanMoney(paid, cur)} a month this loan would take more than 50 years. Check the numbers under Edit.` }));
  } else if (loan.status === 'probably_paid_off') {
    body.push(h('div', { class: 'payoff-status', text: 'With the payments since you last updated it, this loan should be paid off. If it is, set what you owe to match your statement, or remove it.' }));
  } else body.push(h('p', { class: 'loan-answer' }, h('strong', { text: 'Paid off' })));

  const notes = loanNotes(loan);
  if (notes.length) body.push(h('ul', { class: 'loan-notes' }, ...notes.map((text) => h('li', { text }))));
  return h('article', { class: 'loan-card' }, head, ...body.filter(Boolean));
}

async function renderLoanPayoff() {
  const slider = $('ln-extra');
  const label = () => { $('ln-extra-val').textContent = `$${Number(slider.value).toLocaleString('en-US')}`; };
  slider.value = String(loanState.extra);
  label();
  slider.oninput = label;
  slider.onchange = () => {
    loanState.extra = Number(slider.value);
    renderLoanPayoff().catch((err) => showMessage(err.message, true));
  };
  $('ln-add').onclick = addLoanDialog;

  const seq = ++loanState.seq;
  const o = await api(loansUrl());
  if (seq !== loanState.seq) return;
  const t = o.totals;
  const ready = o.loans.filter((l) => l.status === 'ready');
  $('ln-empty').hidden = o.loans.length > 0;
  $('ln-extra-wrap').hidden = !ready.length;
  $('ln-disclaimer').textContent = o.disclaimer;
  $('ln-disclaimer').hidden = !ready.length;
  $('ln-stats').hidden = o.loans.length < 2;
  $('ln-stats').replaceChildren(...[
    ['You owe in all', loanMoney(t.owed_cents, o.currency)],
    ['Interest still to pay', loanMoney(t.interest_left_cents, o.currency)],
    ['All paid off', t.loan_free_month ? formatPayoffMonth(t.loan_free_month) : '—'],
  ].map(([label, value]) => h('div', { class: 'stat' }, h('span', { text: label }), h('strong', { text: value }))));
  const left = [];
  if (t.not_counted.length && ready.length) left.push(`Interest and dates leave out ${listNames(t.not_counted)}.`);
  if (t.other_currency.length) left.push(`Totals leave out ${listNames(t.other_currency)}, in another currency.`);
  $('ln-left-out').textContent = left.join(' ');
  $('ln-left-out').hidden = !left.length || o.loans.length < 2;
  $('ln-list').replaceChildren(...o.loans.map((l) => loanCard(l, o.best_for_extra?.id === l.id)));
}

async function afterLoanChange(focusKey) {
  await loadMeta();
  await renderLoans();
  (focusKey && document.querySelector(`[data-focus-key="${focusKey}"]`) || $('ln-add')).focus();
}

const typedDollars = (cents) => (cents == null ? '' : (cents / 100).toFixed(2));
const ESCROW_LABEL = 'Taxes and insurance inside that payment ($, optional)';

async function editLoan(loan) {
  const { typed, suggested_payment: found } = loan;
  const fromBank = (value, source) => (source === 'bank' && value != null ? `${value} from your bank` : undefined);
  const help = [];
  if (found) help.push(`Your transactions show a monthly payment of ${money(found.amount_cents, loan.currency)} to ${found.name}, so it is filled in below. Change it if it belongs to something else.`);
  else help.push('Your latest statement shows these.');
  if (!loan.is_own) help.push('Leave a box empty to use your bank’s number.');
  const saved = await ask({
    title: loan.name,
    text: help.join(' '),
    fields: [
      loan.is_own && { name: 'balance', label: loan.balance_date ? `What you owe ($), last set ${shortDate(loan.balance_date)}` : 'What you owe ($)', inputmode: 'decimal', value: typedDollars(loan.balance_cents) },
      { name: 'rate', label: 'Interest rate (% a year)', inputmode: 'decimal', value: typed.rate_percent ?? '', placeholder: fromBank(loan.rate_percent, loan.rate_source) ?? '6.25', required: false },
      { name: 'payment', label: 'Monthly payment ($)', inputmode: 'decimal', value: typedDollars(typed.payment_cents ?? found?.amount_cents), placeholder: fromBank(typedDollars(loan.payment_cents), loan.payment_source) ?? '389', required: false },
      loan.kind === 'mortgage' && { name: 'escrow', label: ESCROW_LABEL, inputmode: 'decimal', value: typedDollars(typed.escrow_cents), placeholder: loan.escrow_cents && typed.escrow_cents == null ? `about ${typedDollars(loan.escrow_cents)}` : '450', required: false },
    ].filter(Boolean),
    ok: 'Save',
    onSubmit: (v) => api(`/api/loans/${loan.id}/update`, v),
  });
  if (!saved) return;
  showMessage('Loan updated.');
  await afterLoanChange(`loan-edit-${loan.id}`);
}

async function addLoanDialog() {
  let id = null;
  const saved = await ask({
    title: 'Add a loan',
    text: 'For a loan at a bank or lender you have not linked. Your latest statement shows all of this.',
    fields: [
      { name: 'kind', label: 'Kind of loan', type: 'select', options: LOAN_KIND_OPTIONS },
      { name: 'name', label: 'Name', placeholder: 'Car loan', maxlength: 60 },
      { name: 'balance', label: 'What you still owe ($)', inputmode: 'decimal', placeholder: '18500' },
      { name: 'rate', label: 'Interest rate (% a year)', inputmode: 'decimal', placeholder: '6.25' },
      { name: 'payment', label: 'Monthly payment ($)', inputmode: 'decimal', placeholder: '389' },
      { name: 'escrow', label: `For a mortgage: ${ESCROW_LABEL.toLowerCase()}`, inputmode: 'decimal', placeholder: '450', required: false },
    ],
    ok: 'Add loan',
    onSubmit: async (v) => { ({ id } = await api('/api/loans', v)); await Household.claim(id); },
  });
  if (!saved && id == null) return;
  showMessage('Loan added. It also counts in your net worth.');
  await afterLoanChange(`loan-edit-${id}`);
}

async function removeLoan(loan) {
  const ok = await ask({ title: `Remove ${loan.name}?`, text: 'This deletes the loan, its balance history and anything imported into it.', ok: 'Remove loan', danger: true });
  if (!ok) return;
  try {
    await api(`/api/accounts/${loan.id}/delete`, {});
    showMessage('Loan removed.');
    await afterLoanChange();
  } catch (err) {
    showMessage(err.message, true);
  }
}

/** The Overview's Loans & gifts panel. Resolves to true when there is nothing to show. */
async function renderLoansPanel(box) {
  const [{ loans }, { summary }] = await Promise.all([api(loansUrl()),
    // Money owed to people is not on any account, so it is not one person's.
    Household.person ? { summary: {} } : api('/api/manual-entries')]);
  const rows = loans.filter((l) => l.status !== 'paid_off').map((l) => h('li', {},
    h('span', { class: 'pay-main' }, h('strong', { text: l.name }),
      h('span', { class: 'pay-sub', text: l.status === 'ready' ? `Paid off ${formatPayoffMonth(l.payoff_month)}`
        : l.status === 'needs_details' ? 'Add its details to see when it is paid off'
          : l.status === 'payment_too_low' ? 'The payment may be too low' : 'Should be paid off by now' })),
    h('strong', { class: 'num', text: loanMoney(l.owed_now_cents, l.currency) })));
  if (summary.loansOutstandingCents) {
    rows.push(h('li', {}, h('span', { class: 'pay-main' }, h('strong', { text: 'Owed to people' })), h('strong', { class: 'num', text: money0(summary.loansOutstandingCents) })));
  }
  if (summary.giftsTotalCents) {
    rows.push(h('li', {}, h('span', { class: 'pay-main' }, h('strong', { text: 'Gifts received' })), h('strong', { class: 'num', text: money0(summary.giftsTotalCents) })));
  }
  box.replaceChildren(...(rows.length ? rows : [h('li', { class: 'muted', text: 'No loans or gifts yet.' })]));
  return !rows.length;
}

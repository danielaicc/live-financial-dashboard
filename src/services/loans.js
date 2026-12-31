/**
 * Loans made plain: when each mortgage, car loan or student loan is paid off,
 * how much interest is still to come, and what paying extra saves.
 *
 * The balance comes from the account. The rate and payment come from the bank
 * when it shares them (Plaid Liabilities), and anything the person types wins.
 * The month-by-month math is in payoff.js. Runs on every runtime, so plain SQL
 * and no Node imports. Money is integer cents.
 */
import { addFileAccount, setFileAccountBalance } from './accounts.js';
import { currentMonth, shiftMonth } from './classification.js';
import { levelPaymentCents, loanSchedule, parseMoneyInputCents } from './payoff.js';
import { accountsDetailed } from './reports.js';
import { localDate } from './sync.js';
import { upcomingPayments } from './upcoming.js';

export class LoanError extends Error {}

export const DEFAULT_EXTRA_CENTS = 10000;
export const LOAN_DISCLAIMER =
  'Estimate only, not financial advice. Assumes the rate and payment stay the same and every payment is on time. Your lender has the exact payoff amount.';

const KINDS = {
  mortgage: 'Mortgage', 'home equity': 'Home equity loan', auto: 'Car loan', student: 'Student loan',
  'line of credit': 'Line of credit', construction: 'Construction loan', consumer: 'Personal loan', commercial: 'Business loan',
};
const ADDABLE = ['mortgage', 'car_loan', 'student_loan', 'loan'];

const monthsBetween = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));

// ---------------------------------------------------------------------------
// What the bank reports

const cents = (dollars) => (dollars > 0 ? Math.round(dollars * 100) : null);
const rate = (value) => (Number.isFinite(value) && value >= 0 && value <= 100 ? value : null);

function mortgageTerm(m) {
  const [, n, unit] = /(\d+)\s*-?\s*(year|yr|month|mo)/i.exec(m.loan_term ?? '') ?? [];
  if (n) return /^y/i.test(unit) ? n * 12 : Number(n);
  return m.origination_date && m.maturity_date ? monthsBetween(m.origination_date, m.maturity_date) : null;
}

/** Saves the rates and payments in one Plaid Liabilities answer. Typed values are kept. */
export function saveBankLoanDetails(db, connectionId, { mortgage, student, loan } = {}) {
  const rows = [
    ...(mortgage ?? []).map((m) => ({
      id: m.account_id, rate: rate(m.interest_rate?.percentage), type: m.interest_rate?.type,
      payment: cents(m.next_monthly_payment), due: m.next_payment_due_date,
      original: cents(m.origination_principal_amount), term: mortgageTerm(m),
    })),
    ...(student ?? []).map((s) => ({
      id: s.account_id, rate: rate(s.interest_rate_percentage), type: null,
      payment: cents(s.minimum_payment_amount), due: s.next_payment_due_date,
      original: cents(s.origination_principal_amount), term: null,
    })),
    ...(loan ?? []).map((l) => ({
      id: l.account_id, rate: rate(l.interest_rate?.percentage), type: l.interest_rate?.type,
      // Only a monthly payment fits the month-by-month math.
      payment: !l.payment_frequency || /^monthly$/i.test(l.payment_frequency) ? cents(l.next_payment_amount) : null,
      due: l.next_payment_due_date, original: cents(l.origination_principal_amount), term: l.loan_term_months ?? null,
    })),
  ];
  const accountFor = db.prepare('SELECT id FROM accounts WHERE connection_id = ? AND provider_account_id = ?');
  const upsert = db.prepare(
    `INSERT INTO loan_details (account_id, bank_rate_percent, bank_rate_type, bank_payment_cents, bank_next_due_date,
            bank_original_cents, bank_term_months, bank_updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT (account_id) DO UPDATE SET bank_rate_percent = excluded.bank_rate_percent,
            bank_rate_type = excluded.bank_rate_type, bank_payment_cents = excluded.bank_payment_cents,
            bank_next_due_date = excluded.bank_next_due_date, bank_original_cents = excluded.bank_original_cents,
            bank_term_months = excluded.bank_term_months, bank_updated_at = excluded.bank_updated_at`
  );
  for (const r of rows) {
    const account = r.id && accountFor.get(connectionId, r.id);
    if (!account) continue;
    const type = /variable|adjustable/i.test(r.type ?? '') ? 'variable' : /fixed/i.test(r.type ?? '') ? 'fixed' : null;
    upsert.run(account.id, r.rate, type, r.payment, r.due ?? null, r.original, r.term > 0 ? r.term : null);
  }
}

// ---------------------------------------------------------------------------
// What the person types

function typedMoney(value, message) {
  try {
    return parseMoneyInputCents(value, 'Amount');
  } catch {
    throw new LoanError(message);
  }
}

/** Reads the rate and payment fields. Blank means "not typed". */
function readDetails(input) {
  const text = String(input.rate ?? '').trim().replace(/\s*%$/, '');
  const ratePercent = text === '' ? null : Number(text);
  if (ratePercent !== null && rate(ratePercent) === null) throw new LoanError('Enter the interest rate as a percentage, like 6.25.');
  const payment = typedMoney(input.payment, 'Enter the monthly payment as an amount, like 1850.');
  if (payment === 0) throw new LoanError('The monthly payment must be more than $0.');
  const escrow = typedMoney(input.escrow, 'Enter taxes and insurance as an amount, like 450, or leave it empty.');
  if (payment !== null && escrow !== null && escrow >= payment) {
    throw new LoanError('Taxes and insurance must be less than the whole monthly payment.');
  }
  return { ratePercent, payment, escrow };
}

function readBalance(value) {
  const balance = typedMoney(value, 'Enter what you still owe as an amount, like 18500.');
  if (!balance) throw new LoanError('Enter what you still owe, like 18500.');
  return balance;
}

function saveDetails(db, accountId, d) {
  db.prepare(
    `INSERT INTO loan_details (account_id, own_rate_percent, own_payment_cents, own_escrow_cents) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET own_rate_percent = excluded.own_rate_percent,
            own_payment_cents = excluded.own_payment_cents, own_escrow_cents = excluded.own_escrow_cents,
            updated_at = datetime('now')`
  ).run(accountId, d.ratePercent, d.payment, d.escrow);
}

/** Adds a loan no linked bank reports, and returns its account id. */
export function addLoan(db, input, { today } = {}) {
  if (!ADDABLE.includes(input.kind)) throw new LoanError('Choose what kind of loan this is.');
  const balance = readBalance(input.balance);
  const details = readDetails(input);
  const id = addFileAccount(db, { name: input.name, institution: input.lender, kind: input.kind, balance: (balance / 100).toFixed(2) }, { today });
  saveDetails(db, id, details);
  return id;
}

const loanAccounts = (db, environment) => accountsDetailed(db, environment).filter((a) => a.group === 'loans');

/** Saves typed details (blank goes back to the bank's number). False if there is no such loan. */
export function updateLoan(db, environment, id, input, { today } = {}) {
  const account = loanAccounts(db, environment).find((a) => a.id === Number(id));
  if (!account) return false;
  const details = readDetails(input);
  const newBalance = input.balance == null || input.balance === '' || account.connection_id != null ? null : readBalance(input.balance);
  saveDetails(db, account.id, details);
  // An unchanged balance keeps its date, so the payments made since still count.
  if (newBalance !== null && newBalance !== account.balance_cents) {
    setFileAccountBalance(db, account.id, (newBalance / 100).toFixed(2), { today });
  }
  return true;
}

// ---------------------------------------------------------------------------
// The answer

/** Splits the bank's payment: principal and interest from the original terms, the rest is taxes and insurance. */
function bankPayment(d) {
  const canWorkOut = d.bank_rate_type !== 'variable' && d.bank_rate_percent != null && d.bank_original_cents && d.bank_term_months;
  const level = canWorkOut
    ? levelPaymentCents({ balanceCents: d.bank_original_cents, ratePercent: d.bank_rate_percent, months: d.bank_term_months })
    : null;
  if (!d.bank_payment_cents) return { payment: level, escrow: level ? 0 : null };
  // Less than half would be loan payment: the terms do not match, so do not guess.
  if (!level || level < d.bank_payment_cents / 2) return { payment: d.bank_payment_cents, escrow: null };
  // A few dollars is rounding, not taxes.
  const rest = d.bank_payment_cents - level;
  return { payment: d.bank_payment_cents, escrow: rest > 500 ? rest : 0 };
}

function explainLoan(account, d, { extraCents, month }) {
  const isMortgage = account.subtype === 'mortgage';
  const fromBank = bankPayment(d);
  const ratePercent = d.own_rate_percent ?? d.bank_rate_percent ?? null;
  const payment = d.own_payment_cents ?? fromBank.payment;
  const knownEscrow = d.own_escrow_cents ?? (d.own_payment_cents ? null : isMortgage ? fromBank.escrow : 0);
  const escrow = payment ? Math.min(knownEscrow ?? 0, payment) : 0;
  const loan = {
    id: account.id,
    name: account.display_name,
    kind: account.subtype ?? 'loan',
    kind_label: KINDS[account.subtype] ?? 'Loan',
    lender: account.institution,
    currency: account.currency,
    is_own: account.connection_id == null,
    balance_cents: account.balance_cents,
    balance_date: account.balance_date,
    rate_percent: ratePercent,
    rate_source: d.own_rate_percent != null ? 'typed' : ratePercent != null ? 'bank' : null,
    rate_can_change: d.bank_rate_type === 'variable',
    payment_cents: payment,
    payment_source: d.own_payment_cents != null ? 'typed' : payment ? 'bank' : null,
    escrow_cents: escrow,
    // A mortgage payment often includes taxes and insurance; ask when we cannot tell.
    escrow_unknown: isMortgage && payment != null && knownEscrow == null,
    typed: { rate_percent: d.own_rate_percent ?? null, payment_cents: d.own_payment_cents ?? null, escrow_cents: d.own_escrow_cents ?? null },
    next_due_date: d.bank_next_due_date ?? null,
    missing: [],
    owed_now_cents: account.balance_cents,
    owed_is_estimate: false,
  };
  if (account.balance_cents == null) loan.missing.push('balance');
  if (account.balance_cents != null && account.balance_cents <= 0) return { ...loan, status: 'paid_off' };
  if (ratePercent == null) loan.missing.push('rate');
  if (!payment) loan.missing.push('payment');
  if (loan.missing.length) return { ...loan, status: 'needs_details' };

  const toLoan = payment - escrow;
  const terms = { ratePercent, paymentCents: toLoan };
  const plan = loanSchedule({ balanceCents: account.balance_cents, ...terms });
  // No bank updates a loan typed in by hand, so count the payments made since.
  const paidSince = loan.is_own && account.balance_date ? Math.max(0, monthsBetween(account.balance_date, month)) : 0;
  if (paidSince && !plan.cannot_pay_off) {
    loan.owed_now_cents = plan.balances[Math.min(paidSince, plan.months)];
    loan.owed_is_estimate = true;
    if (paidSince >= plan.months) return { ...loan, status: 'probably_paid_off' };
  }
  const owed = loan.owed_now_cents;
  const interestNow = Math.round(owed * (ratePercent / 100 / 12));
  if (plan.cannot_pay_off) return { ...loan, status: 'payment_too_low', next_payment: { interest_cents: interestNow, to_loan_cents: toLoan } };

  const months = plan.months - Math.min(paidSince, plan.months);
  const interestLeft = plan.total_interest_cents - plan.interest[plan.months - months];
  const faster = extraCents > 0 ? loanSchedule({ balanceCents: owed, ratePercent, paymentCents: toLoan + extraCents }) : null;
  return {
    ...loan,
    status: 'ready',
    months_left: months,
    payoff_month: shiftMonth(month, months),
    interest_left_cents: interestLeft,
    next_payment: {
      interest_cents: Math.min(interestNow, toLoan),
      principal_cents: Math.min(owed, toLoan - interestNow),
      escrow_cents: escrow,
    },
    with_extra: faster && {
      extra_cents: extraCents,
      months_left: faster.months,
      payoff_month: shiftMonth(month, faster.months),
      interest_left_cents: faster.total_interest_cents,
      months_saved: months - faster.months,
      interest_saved_cents: interestLeft - faster.total_interest_cents,
    },
  };
}

/** The one repeating loan payment in the transactions that no loan accounts for yet, if it is clear which one it is. */
function likelyPayment(db, environment, loans, today) {
  if (loans.filter((l) => l.missing.includes('payment')).length !== 1) return null;
  const known = loans.map((l) => l.payment_cents).filter(Boolean);
  const found = upcomingPayments(db, environment, { from: today, to: today, today }).recurring.filter((r) =>
    r.source === 'found' && r.kind === 'loan' && r.direction === 'out' && r.frequency === 'monthly'
    && !known.some((p) => Math.abs(p - r.amount_cents) <= p * 0.02));
  return found.length === 1 ? { name: found[0].name, amount_cents: found[0].amount_cents } : null;
}

/** Every loan explained, with totals. `extra` is dollars a month on top of the payment. */
export function loansOverview(db, environment, { extra, accountIds = null, today = localDate() } = {}) {
  const extraCents = typedMoney(extra, 'Enter the extra payment as an amount, like 100.') ?? DEFAULT_EXTRA_CENTS;
  if (extraCents > 100_000_000) throw new LoanError('That extra payment is too large.');
  const month = currentMonth(today);
  const details = new Map(db.prepare('SELECT * FROM loan_details').all().map((d) => [d.account_id, d]));
  const currencies = new Map(db.prepare('SELECT id, currency FROM accounts').all().map((a) => [a.id, a.currency || 'USD']));
  const accounts = loanAccounts(db, environment);
  const all = accounts.map((a) =>
    explainLoan({ ...a, currency: currencies.get(a.id) }, details.get(a.id) ?? {}, { extraCents, month }));

  // Some student lenders repeat one payment for the whole account on every loan.
  const connectionOf = new Map(accounts.map((a) => [a.id, a.connection_id]));
  const askable = new Set(db.prepare(`SELECT id FROM connections WHERE liabilities_status = 'consent_required'`).pluck().all());
  for (const l of all) {
    // The bank may fill this in once the person lets it share interest rates.
    l.ask_bank_connection_id = l.status === 'needs_details' && ['mortgage', 'student'].includes(l.kind) && askable.has(connectionOf.get(l.id))
      ? connectionOf.get(l.id) : null;
    l.payment_may_be_shared = l.kind === 'student' && l.payment_source === 'bank' && all.some((o) => o !== l && o.kind === 'student'
      && o.payment_source === 'bank' && o.payment_cents === l.payment_cents && connectionOf.get(o.id) === connectionOf.get(l.id));
  }

  const suggested = likelyPayment(db, environment, all, today);
  if (suggested) all.find((l) => l.missing.includes('payment')).suggested_payment = suggested;

  const loans = all.filter((l) => !accountIds || accountIds.includes(l.id))
    .sort((a, b) => (b.owed_now_cents ?? 0) - (a.owed_now_cents ?? 0) || a.id - b.id);
  // Totals are in one currency; loans in another are listed but not added.
  const currency = !loans.length || loans.some((l) => l.currency === 'USD') ? 'USD' : loans[0].currency;
  const counted = loans.filter((l) => l.currency === currency);
  const ready = counted.filter((l) => l.status === 'ready');
  const unknown = counted.filter((l) => ['needs_details', 'payment_too_low'].includes(l.status));
  // Each extra dollar saves the most on the highest rate. (Comparing the savings
  // themselves would favor long loans, which also take the extra for longer.)
  const byRate = ready.filter((l) => l.with_extra).sort((a, b) => b.rate_percent - a.rate_percent);
  const sum = (list, f) => list.reduce((s, l) => s + (f(l) ?? 0), 0);
  return {
    as_of: today,
    currency,
    extra_cents: extraCents,
    loans,
    totals: {
      owed_cents: sum(counted, (l) => l.owed_now_cents),
      monthly_payment_cents: sum(ready, (l) => l.payment_cents),
      interest_left_cents: ready.length ? sum(ready, (l) => l.interest_left_cents) : null,
      // Only a real answer once every loan has one.
      loan_free_month: ready.length && !unknown.length ? ready.map((l) => l.payoff_month).sort().at(-1) : null,
      not_counted: unknown.map((l) => l.name),
      other_currency: loans.filter((l) => l.currency !== currency).map((l) => l.name),
    },
    best_for_extra: byRate.length > 1 && byRate[0].rate_percent > byRate[1].rate_percent ? { id: byRate[0].id, name: byRate[0].name } : null,
    disclaimer: LOAN_DISCLAIMER,
  };
}

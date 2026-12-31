import { currentMonth, shiftMonth } from './dashboard.js';
import { accountsDetailed } from './reports.js';
import { inCurrency, mainCurrency } from './currency.js';

const MAX_MONTHS = 600;
const DEFAULT_EXTRA_DELTA_CENTS = 5000;
const MIN_FLOOR_CENTS = 2500;

export const PAYOFF_DISCLAIMER =
  'Arithmetic estimate only, not financial advice. Assumes steady APRs, no new charges, and monthly compounding.';

export function parseMoneyInputCents(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const cleaned = typeof value === 'string' ? value.trim().replace(/^\$/, '').replace(/,/g, '') : value;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0) throw new RangeError(`${label} must be a number of dollars (0 or more).`);
  return Math.round(n * 100);
}

function parseAprOverride(value, cardName) {
  if (value === undefined || value === null || value === '') return null;
  const cleaned = typeof value === 'string' ? value.trim().replace(/%$/, '') : value;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    throw new RangeError(`APR for ${cardName} must be a percentage between 0 and 100.`);
  }
  return Math.round(n * 1000) / 1000;
}

function estimateMinimumCents(balanceCents) {
  if (balanceCents <= 0) return 0;
  return Math.min(balanceCents, Math.max(MIN_FLOOR_CENTS, Math.round(balanceCents * 0.02)));
}

function formatMoney(cents) {
  return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/**
 * Pure month-by-month integer-cent payoff simulator.
 *
 * Each month:
 *  1. Every card with a remaining balance accrues `Math.round(remaining * (apr / 100 / 12))` in interest.
 *  2. In `minimums_only`, each active card receives `min(remaining, minimum_payment_cents)`.
 *  3. In `avalanche` and `snowball`, each active card receives its minimum first, then any leftover
 *     dollars from `monthlyBudgetCents` (including freed minimums from paid-off cards) roll into
 *     the highest-priority remaining card:
 *       - `avalanche`: highest APR first, tie-break lowest remaining balance, then id.
 *       - `snowball`: lowest remaining balance first, tie-break highest APR, then id.
 */
export function simulatePayoff(cards, { strategy, monthlyBudgetCents = null, startMonth }) {
  const state = cards.map((c) => ({
    id: c.id,
    display_name: c.display_name,
    remaining: c.balance_cents,
    apr_percent: c.apr_percent,
    minimum_payment_cents: c.minimum_payment_cents,
    total_interest_cents: 0,
    total_paid_cents: 0,
    months_to_payoff: null,
    payoff_month: null,
  }));

  const sortOrder = (a, b) => {
    if (strategy === 'snowball') {
      return a.remaining - b.remaining || b.apr_percent - a.apr_percent || a.id - b.id;
    }
    return b.apr_percent - a.apr_percent || a.remaining - b.remaining || a.id - b.id;
  };

  let monthCount = 0;
  let totalInterest = 0;
  let totalPaid = 0;
  let cannotPayOff = false;

  while (state.some((c) => c.remaining > 0)) {
    monthCount += 1;
    if (monthCount > MAX_MONTHS) {
      cannotPayOff = true;
      break;
    }

    const active = state.filter((c) => c.remaining > 0);
    const totalBefore = active.reduce((s, c) => s + c.remaining, 0);

    // 1. Accrue monthly interest
    for (const c of active) {
      const interest = c.apr_percent > 0 ? Math.round(c.remaining * (c.apr_percent / 100 / 12)) : 0;
      c.remaining += interest;
      c.total_interest_cents += interest;
      totalInterest += interest;
    }

    // 2. Apply payments
    if (strategy === 'minimums_only') {
      for (const c of active) {
        const pay = Math.min(c.remaining, c.minimum_payment_cents);
        c.remaining -= pay;
        c.total_paid_cents += pay;
        totalPaid += pay;
      }
    } else {
      let pool = monthlyBudgetCents;
      // Pay minimums first across all active cards
      for (const c of active) {
        const minPay = Math.min(c.remaining, c.minimum_payment_cents, pool);
        c.remaining -= minPay;
        c.total_paid_cents += minPay;
        totalPaid += minPay;
        pool -= minPay;
      }
      // Roll remaining budget into the priority card(s)
      if (pool > 0) {
        const ordered = active.filter((c) => c.remaining > 0).sort(sortOrder);
        for (const c of ordered) {
          if (pool <= 0) break;
          const extra = Math.min(c.remaining, pool);
          c.remaining -= extra;
          c.total_paid_cents += extra;
          totalPaid += extra;
          pool -= extra;
        }
      }
    }

    // 3. Record payoff month for any card that reached $0
    for (const c of active) {
      if (c.remaining === 0 && c.months_to_payoff == null) {
        c.months_to_payoff = monthCount;
        c.payoff_month = shiftMonth(startMonth, monthCount);
      }
    }

    const totalAfter = state.reduce((s, c) => s + c.remaining, 0);
    if (totalAfter >= totalBefore) {
      cannotPayOff = true;
      break;
    }
  }

  return {
    strategy,
    cannot_pay_off: cannotPayOff,
    months: cannotPayOff ? null : monthCount,
    debt_free_month: cannotPayOff ? null : shiftMonth(startMonth, monthCount),
    total_interest_cents: cannotPayOff ? null : totalInterest,
    total_paid_cents: cannotPayOff ? null : totalPaid,
    cards: state.map((c) => ({
      id: c.id,
      display_name: c.display_name,
      months_to_payoff: c.months_to_payoff,
      payoff_month: c.payoff_month,
      total_interest_cents: c.total_interest_cents,
      total_paid_cents: c.total_paid_cents,
    })),
  };
}

/**
 * One loan with a steady payment, month by month: interest is added to what is
 * owed, then the payment comes off. `balances[n]` is what is owed after `n`
 * payments and `interest[n]` the interest paid by then. `cannot_pay_off` means
 * the payment never clears the loan (or takes more than 50 years).
 */
export function loanSchedule({ balanceCents, ratePercent, paymentCents }) {
  const balances = [balanceCents];
  const interest = [0];
  let owed = balanceCents;
  while (owed > 0) {
    const charge = Math.round(owed * (ratePercent / 100 / 12));
    if (paymentCents <= charge || balances.length > MAX_MONTHS) return { cannot_pay_off: true, balances, interest };
    owed += charge - paymentCents;
    // Lenders add a last few dollars to the final payment, not another month.
    if (owed < paymentCents * 0.05) owed = 0;
    balances.push(owed);
    interest.push(interest[interest.length - 1] + charge);
  }
  return { cannot_pay_off: false, months: balances.length - 1, total_interest_cents: interest[interest.length - 1], balances, interest };
}

/** The level payment that clears a loan in `months`. */
export function levelPaymentCents({ balanceCents, ratePercent, months }) {
  const r = ratePercent / 100 / 12;
  return Math.ceil(r > 0 ? (balanceCents * r) / (1 - (1 + r) ** -months) : balanceCents / months);
}

function diffPlan(baseline, candidate) {
  if (!baseline || !candidate || baseline.cannot_pay_off || candidate.cannot_pay_off) {
    return { months_saved: null, interest_saved_cents: null };
  }
  return {
    months_saved: baseline.months - candidate.months,
    interest_saved_cents: baseline.total_interest_cents - candidate.total_interest_cents,
  };
}

/**
 * Computes a complete credit card payoff plan from the database's active cards.
 *
 * Used identically by `POST /api/cards/payoff-plan` and the MCP `card_payoff_plan` tool.
 */
export function cardPayoffPlan(
  db,
  environment,
  {
    monthlyBudget = undefined,
    monthlyBudgetCents = undefined,
    extraDelta = undefined,
    extraDeltaCents = undefined,
    aprOverrides = {},
    accountIds = null,
    today = undefined,
    startMonth = undefined,
  } = {}
) {
  const baseMonth = startMonth || currentMonth(today);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(baseMonth)) {
    throw new RangeError('startMonth must be in YYYY-MM format.');
  }

  const extraCents =
    extraDeltaCents !== undefined && extraDeltaCents !== null
      ? Math.round(Number(extraDeltaCents))
      : extraDelta !== undefined && extraDelta !== null && extraDelta !== ''
        ? parseMoneyInputCents(extraDelta, 'Extra monthly amount')
        : DEFAULT_EXTRA_DELTA_CENTS;
  if (!Number.isInteger(extraCents) || extraCents < 0 || extraCents > 100_000_000) {
    throw new RangeError('Extra monthly amount must be $0 or more.');
  }

  // One budget can only pay cards in one currency.
  const accounts = accountsDetailed(db, environment)
    .filter((a) => !accountIds || accountIds.includes(a.id));
  const allCards = inCurrency(accounts, mainCurrency(accounts))
    .filter((a) => a.is_card && a.balance_cents != null && a.balance_cents > 0);

  if (allCards.length === 0) {
    return {
      status: 'no_debt',
      start_month: baseMonth,
      total_balance_cents: 0,
      minimums_total_cents: 0,
      monthly_budget_cents: 0,
      suggested_budget_cents: 0,
      extra_delta_cents: extraCents,
      cards: [],
      missing_apr_card_ids: [],
      plans: null,
      comparison: null,
      message: 'No credit card balances to pay off right now.',
      disclaimer: PAYOFF_DISCLAIMER,
    };
  }

  const overrides = aprOverrides && typeof aprOverrides === 'object' ? aprOverrides : {};
  const cards = allCards.map((a) => {
    const bankApr = a.card_details?.purchase_apr ?? null;
    const rawOverride = overrides[String(a.id)] ?? overrides[a.id];
    const parsedOverride = parseAprOverride(rawOverride, a.display_name);
    let aprPercent = null;
    let aprSource = 'missing';
    if (parsedOverride !== null) {
      aprPercent = parsedOverride;
      aprSource = 'typed';
    } else if (bankApr !== null && Number.isFinite(Number(bankApr))) {
      aprPercent = Number(bankApr);
      aprSource = 'bank';
    }

    const bankMin = a.card_details?.minimum_payment_cents ?? null;
    let minCents;
    let minSource;
    if (bankMin != null && bankMin > 0) {
      minCents = Math.min(a.balance_cents, bankMin);
      minSource = 'bank';
    } else {
      minCents = estimateMinimumCents(a.balance_cents);
      minSource = 'estimated';
    }

    return {
      id: a.id,
      display_name: a.display_name,
      institution: a.institution,
      mask: a.mask,
      balance_cents: a.balance_cents,
      bank_apr_percent: bankApr,
      apr_percent: aprPercent,
      apr_source: aprSource,
      minimum_payment_cents: minCents,
      minimum_source: minSource,
      next_payment_due_date: a.card_details?.next_payment_due_date ?? null,
    };
  });

  const totalBalanceCents = cards.reduce((s, c) => s + c.balance_cents, 0);
  const minimumsTotalCents = cards.reduce((s, c) => s + c.minimum_payment_cents, 0);
  const suggestedBudgetCents = Math.min(totalBalanceCents, minimumsTotalCents + 10000);

  let budgetCents;
  if (monthlyBudgetCents !== undefined && monthlyBudgetCents !== null) {
    budgetCents = Math.round(Number(monthlyBudgetCents));
    if (!Number.isInteger(budgetCents) || budgetCents < 0) {
      throw new RangeError('Monthly payment must be $0 or more.');
    }
  } else if (monthlyBudget !== undefined && monthlyBudget !== null && monthlyBudget !== '') {
    budgetCents = parseMoneyInputCents(monthlyBudget, 'Monthly payment');
  } else {
    budgetCents = suggestedBudgetCents;
  }

  const missingAprIds = cards.filter((c) => c.apr_percent === null).map((c) => c.id);
  if (missingAprIds.length > 0) {
    return {
      status: 'missing_apr',
      start_month: baseMonth,
      total_balance_cents: totalBalanceCents,
      minimums_total_cents: minimumsTotalCents,
      monthly_budget_cents: budgetCents,
      suggested_budget_cents: suggestedBudgetCents,
      extra_delta_cents: extraCents,
      cards,
      missing_apr_card_ids: missingAprIds,
      plans: null,
      comparison: null,
      message: `Enter an interest rate (APR) for ${missingAprIds.length === 1 ? 'the card missing one' : `the ${missingAprIds.length} cards missing one`} to calculate a payoff plan.`,
      disclaimer: PAYOFF_DISCLAIMER,
    };
  }

  if (budgetCents < minimumsTotalCents) {
    const shortfall = minimumsTotalCents - budgetCents;
    return {
      status: 'below_minimums',
      start_month: baseMonth,
      total_balance_cents: totalBalanceCents,
      minimums_total_cents: minimumsTotalCents,
      monthly_budget_cents: budgetCents,
      shortfall_cents: shortfall,
      suggested_budget_cents: suggestedBudgetCents,
      extra_delta_cents: extraCents,
      cards,
      missing_apr_card_ids: [],
      plans: null,
      comparison: null,
      message: `Your monthly payment (${formatMoney(budgetCents)}) is ${formatMoney(shortfall)} below the combined minimums (${formatMoney(minimumsTotalCents)}). Enter at least ${formatMoney(minimumsTotalCents)} per month so every card's minimum payment is covered.`,
      disclaimer: PAYOFF_DISCLAIMER,
    };
  }

  const minimumsOnly = simulatePayoff(cards, { strategy: 'minimums_only', startMonth: baseMonth });
  const avalanche = simulatePayoff(cards, { strategy: 'avalanche', monthlyBudgetCents: budgetCents, startMonth: baseMonth });
  const snowball = simulatePayoff(cards, { strategy: 'snowball', monthlyBudgetCents: budgetCents, startMonth: baseMonth });

  const extraBudgetCents = budgetCents + extraCents;
  const avalancheExtra =
    extraCents > 0
      ? simulatePayoff(cards, { strategy: 'avalanche', monthlyBudgetCents: extraBudgetCents, startMonth: baseMonth })
      : null;
  const snowballExtra =
    extraCents > 0
      ? simulatePayoff(cards, { strategy: 'snowball', monthlyBudgetCents: extraBudgetCents, startMonth: baseMonth })
      : null;

  const packExtra = (basePlan, plusPlan) =>
    plusPlan
      ? {
          monthly_budget_cents: extraBudgetCents,
          extra_delta_cents: extraCents,
          cannot_pay_off: plusPlan.cannot_pay_off,
          months: plusPlan.months,
          debt_free_month: plusPlan.debt_free_month,
          total_interest_cents: plusPlan.total_interest_cents,
          ...diffPlan(basePlan, plusPlan),
        }
      : null;

  const cannotPayOff = avalanche.cannot_pay_off || snowball.cannot_pay_off;

  return {
    status: cannotPayOff ? 'cannot_pay_off' : 'ready',
    start_month: baseMonth,
    total_balance_cents: totalBalanceCents,
    minimums_total_cents: minimumsTotalCents,
    monthly_budget_cents: budgetCents,
    suggested_budget_cents: suggestedBudgetCents,
    extra_delta_cents: extraCents,
    cards,
    missing_apr_card_ids: [],
    plans: {
      minimums_only: minimumsOnly,
      avalanche: {
        ...avalanche,
        vs_minimums: diffPlan(minimumsOnly, avalanche),
        with_extra: packExtra(avalanche, avalancheExtra),
      },
      snowball: {
        ...snowball,
        vs_minimums: diffPlan(minimumsOnly, snowball),
        with_extra: packExtra(snowball, snowballExtra),
      },
    },
    comparison:
      !avalanche.cannot_pay_off && !snowball.cannot_pay_off
        ? {
            avalanche_vs_snowball_interest_saved_cents: snowball.total_interest_cents - avalanche.total_interest_cents,
            avalanche_vs_snowball_months_saved: snowball.months - avalanche.months,
          }
        : null,
    message: cannotPayOff
      ? `At ${formatMoney(budgetCents)} per month, monthly interest grows as fast as or faster than your payment. Increase the monthly amount to pay these cards down.`
      : null,
    disclaimer: PAYOFF_DISCLAIMER,
  };
}

/**
 * Single source of truth for date math, balance-sheet grouping, category
 * labels, and SQL transaction classification shared by the web app
 * (services/reports.js) and AI tools (services/dashboard.js).
 *
 * Kept free of Node-only imports so the browser demo bundle can run it on
 * sql.js without shims.
 */
import { inCurrency, mainCurrency } from './currency.js';
import { localDate } from './sync.js';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Dates

export const currentMonth = (today = localDate()) => today.slice(0, 7);

export function assertMonth(month) {
  if (!MONTH_RE.test(month)) throw new RangeError(`Month must look like 2026-11 (got "${month}").`);
  return month;
}

export function assertDate(date, name = 'date') {
  if (date != null && !DATE_RE.test(date)) throw new RangeError(`${name} must look like 2026-11-30 (got "${date}").`);
  return date;
}

/** First and last day of a YYYY-MM month. */
export function monthRange(month) {
  assertMonth(month);
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

/** The month `delta` months away from `month` (negative = earlier). */
export function shiftMonth(month, delta) {
  const [y, m] = assertMonth(month).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function addDays(date, delta) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Balance sheet

/** Which bucket of the balance sheet an account belongs to. */
export function accountGroup(a) {
  if (a.kind === 'liability') return a.type === 'credit' ? 'credit_cards' : 'loans';
  if (a.type === 'depository') return 'cash';
  if (a.type === 'investment') return 'investments';
  if (a.type === 'real_estate') return 'real_estate';
  return 'other_assets';
}

/**
 * Net worth and its parts, from the latest balance of each account plus
 * `owedToPeopleCents`, the money still owed on manual loans (money someone
 * paid for you that you'll repay). Gifts are not owed, so they don't change
 * net worth. Mortgages stay in `loans_cents` while properties stay in
 * `real_estate_cents` so home equity is never double-counted.
 *
 * Everything is in one currency; accounts in another one are left out (list
 * them with `leftOutAccounts`), never added as if they were the same money.
 */
export function balanceSheet(accounts, owedToPeopleCents = 0, currency = mainCurrency(accounts)) {
  const t = {
    cash_cents: 0,
    investments_cents: 0,
    real_estate_cents: 0,
    other_assets_cents: 0,
    credit_cards_cents: 0,
    loans_cents: 0,
    owed_to_people_cents: 0,
  };
  for (const a of inCurrency(accounts, currency)) {
    if (a.current_cents == null) continue;
    t[`${accountGroup(a)}_cents`] += a.current_cents;
  }
  t.owed_to_people_cents = Math.max(0, owedToPeopleCents || 0);
  const assets = t.cash_cents + t.investments_cents + t.real_estate_cents + t.other_assets_cents;
  const debt = t.credit_cards_cents + t.loans_cents + t.owed_to_people_cents;
  return { ...t, total_assets_cents: assets, total_debt_cents: debt, net_worth_cents: assets - debt };
}

// ---------------------------------------------------------------------------
// Transaction classification (SQL on aliases t = transactions, a = accounts, c = connections)

export const VISIBLE_SQL = `a.is_hidden = 0 AND (a.connection_id IS NULL OR c.environment = @environment)`;

export const IS_INTEREST = `(COALESCE(t.category_detailed, '') = 'BANK_FEES_INTEREST_CHARGE'
  OR (a.kind = 'liability' AND COALESCE(t.category_primary, '') <> 'INCOME'
      AND (UPPER(COALESCE(t.description, '')) LIKE '%INTEREST CHARGE%' OR UPPER(COALESCE(t.description, '')) LIKE '%PURCHASE INTEREST%'
           OR UPPER(COALESCE(t.description, '')) LIKE '%INTEREST CHARGED%')))`;

// Plaid files bounced payments ("Returned Payment", "Returned Insufficient
// Funds - ACH Txn") under bank fees, but they are money moving back, not a fee.
// A "Returned Payment" on a card is a card payment that bounced, so it is a
// transfer too.
export const IS_RETURNED_PAYMENT = `((COALESCE(t.category_primary, '') = 'BANK_FEES' AND NOT ${IS_INTEREST}
    AND UPPER(COALESCE(t.description, '')) LIKE '%RETURN%' AND UPPER(COALESCE(t.description, '')) NOT LIKE '%FEE%')
  OR (a.kind = 'liability' AND UPPER(COALESCE(t.description, '')) LIKE 'RETURNED PAYMENT%'))`;

export const IS_TRANSFER = `(COALESCE(t.category_primary, '') IN ('TRANSFER_IN', 'TRANSFER_OUT')
  OR COALESCE(t.category_detailed, '') = 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' OR ${IS_RETURNED_PAYMENT})`;

// Paychecks, interest earned, etc. Uncategorized money in also counts as income.
export const IS_INCOME = `(COALESCE(t.category_primary, '') = 'INCOME' OR (t.category_primary IS NULL AND t.amount_cents > 0))`;

export const IS_FEE = `(COALESCE(t.category_primary, '') = 'BANK_FEES' AND NOT ${IS_INTEREST} AND NOT ${IS_RETURNED_PAYMENT})`;

/** The category name used for card interest in breakdowns and filters. */
export const INTEREST_CATEGORY = 'CARD_INTEREST';

export const IS_SPENDING = `(NOT ${IS_TRANSFER} AND NOT ${IS_INCOME})`;

/** SQL expression for a spending row's category key (card interest gets its own bucket). */
export function spendingCategorySql(detailed = false) {
  const column = detailed ? 't.category_detailed' : 't.category_primary';
  return `COALESCE(CASE WHEN ${IS_INTEREST} THEN '${INTEREST_CATEGORY}' ELSE ${column} END, 'UNCATEGORIZED')`;
}

/** SQL predicate matching a category filter value bound to `@category`. */
export function categoryFilterSql(category) {
  if (!category) return null;
  const upper = String(category).toUpperCase();
  if (upper === INTEREST_CATEGORY) return IS_INTEREST;
  if (upper === 'UNCATEGORIZED') return `(t.category_primary IS NULL OR t.category_primary = 'UNCATEGORIZED') AND NOT ${IS_INTEREST}`;
  return `(t.category_primary = @category OR t.category_detailed = @category) AND NOT ${IS_INTEREST}`;
}

const PRIMARY_CATEGORY_PREFIXES = [
  'GOVERNMENT_AND_NON_PROFIT',
  'GENERAL_MERCHANDISE',
  'RENT_AND_UTILITIES',
  'GENERAL_SERVICES',
  'HOME_IMPROVEMENT',
  'FOOD_AND_DRINK',
  'TRANSPORTATION',
  'ENTERTAINMENT',
  'LOAN_PAYMENTS',
  'PERSONAL_CARE',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'BANK_FEES',
  'MEDICAL',
  'TRAVEL',
  'INCOME',
];

function formatCategoryWords(raw) {
  const words = raw.toLowerCase().replace(/_/g, ' ').replace(/\batm\b/g, 'ATM');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Human-readable category label. Strips redundant Plaid primary prefixes from
 * detailed codes (e.g. "FOOD_AND_DRINK_GROCERIES" -> "Groceries"). When
 * `primary` is supplied (for nested sub-items under a primary heading),
 * "OTHER_<PRIMARY>" simplifies to "Other".
 */
export function categoryLabel(category, primary = null) {
  if (!category) return 'Uncategorized';
  const upper = String(category).toUpperCase();
  if (upper === INTEREST_CATEGORY) return 'Card interest';
  const primaryUpper = primary ? String(primary).toUpperCase() : null;
  if (primaryUpper && upper.startsWith(`${primaryUpper}_`)) {
    const rest = upper.slice(primaryUpper.length + 1);
    if (rest === `OTHER_${primaryUpper}`) return 'Other';
    if (rest) return formatCategoryWords(rest);
  }
  for (const prefix of PRIMARY_CATEGORY_PREFIXES) {
    if (upper.startsWith(`${prefix}_`)) {
      const rest = upper.slice(prefix.length + 1);
      if (rest) return formatCategoryWords(rest);
    }
  }
  return formatCategoryWords(upper);
}

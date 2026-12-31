/**
 * Keeps different currencies apart. Nothing here converts money: totals are
 * worked out in one currency, and accounts in any other currency are left out
 * of them and listed, so the screen can say so.
 *
 * No Node-only imports, so the browser demo can use it.
 */
const currencyOf = (a) => a.currency || 'USD';

/** US dollars when any account uses them, otherwise the most common currency. */
export function mainCurrency(accounts) {
  const counts = new Map();
  for (const a of accounts) counts.set(currencyOf(a), (counts.get(currencyOf(a)) ?? 0) + 1);
  if (!counts.size || counts.has('USD')) return 'USD';
  return [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0][0];
}

export const inCurrency = (accounts, currency = mainCurrency(accounts)) =>
  accounts.filter((a) => currencyOf(a) === currency);

/** The accounts left out of totals in `currency`: `[{ id, name, currency, balance_cents }]`. */
export function leftOutAccounts(accounts, currency = mainCurrency(accounts)) {
  return accounts
    .filter((a) => currencyOf(a) !== currency)
    .map((a) => ({
      id: a.id,
      name: a.display_name ?? a.nickname ?? a.name,
      currency: currencyOf(a),
      balance_cents: a.balance_cents ?? a.current_cents ?? null,
    }));
}

/** Formats cents in a currency; an unknown code falls back to "12.00 XYZ". */
export function formatMoney(cents, currency = 'USD', options = {}) {
  try {
    return (cents / 100).toLocaleString('en-US', { style: 'currency', currency, ...options });
  } catch {
    return `${(cents / 100).toFixed(options.maximumFractionDigits ?? 2)} ${currency}`;
  }
}

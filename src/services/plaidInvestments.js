/**
 * Holdings from Plaid. Plaid adds a monthly charge per bank for these and only
 * stops it when the bank is removed, so they are never fetched until the person
 * turns them on for that bank (Investments page, "Get them from my bank").
 */
import { PlaidApiError } from '../plaid/client.js';
import { savePlaidHoldings } from './investments.js';
import { localDate } from './localDate.js';

const NEEDS_CONSENT = new Set(['ADDITIONAL_CONSENT_REQUIRED', 'ACCESS_NOT_GRANTED', 'PRODUCT_NOT_CONSENTED']);
const UNAVAILABLE = new Set(['PRODUCTS_NOT_SUPPORTED', 'NO_INVESTMENT_ACCOUNTS', 'INSTITUTION_NOT_SUPPORTED', 'INVALID_PRODUCT', 'PRODUCT_NOT_ENABLED', 'PRODUCTS_NOT_ENABLED']);

/** `turnOn` is true right after the person agreed. Never throws: a problem here must not break the sync. */
export async function syncPlaidInvestments(db, plaid, conn, { turnOn = false, now = new Date() } = {}) {
  const before = conn.investments_status ?? null;
  if (typeof plaid.getHoldings !== 'function' || !(turnOn || before === 'ok' || before === 'error')) return { status: before };
  let status = 'ok';
  try {
    const answer = await plaid.getHoldings(conn.access_token);
    db.transaction(() => savePlaidHoldings(db, conn.id, answer, localDate(now)))();
  } catch (err) {
    const code = err instanceof PlaidApiError ? err.code : null;
    status = NEEDS_CONSENT.has(code) ? 'consent_required' : UNAVAILABLE.has(code) ? 'unavailable' : 'error';
  }
  db.prepare('UPDATE connections SET investments_status = ? WHERE id = ?').run(status, conn.id);
  return { status };
}

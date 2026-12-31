/**
 * Credit card details from Plaid Liabilities: APRs, last statement balance,
 * statement interest, minimum payment and due date. Rates and payments of
 * mortgages, student loans and other loans come along and go to loans.js.
 *
 * Bank logins linked before this feature only gave permission for
 * transactions. For those, Plaid answers ADDITIONAL_CONSENT_REQUIRED and the
 * web app shows a "Turn on interest rates" button, which reopens Plaid in
 * update mode to ask for that one extra permission. That does NOT use up
 * a new Plaid connection.
 */
import { PlaidApiError } from '../plaid/client.js';
import { saveBankLoanDetails } from './loans.js';
const toCents = (value) => (value === null || value === undefined ? null : Math.round(value * 100));

const CONSENT_CODES = new Set(['ADDITIONAL_CONSENT_REQUIRED', 'ACCESS_NOT_GRANTED', 'PRODUCT_NOT_CONSENTED']);
const UNAVAILABLE_CODES = new Set(['PRODUCTS_NOT_SUPPORTED', 'NO_LIABILITY_ACCOUNTS', 'INSTITUTION_NOT_SUPPORTED']);
const NOT_ENABLED_CODES = new Set(['INVALID_PRODUCT', 'PRODUCT_NOT_ENABLED', 'PRODUCTS_NOT_ENABLED']);
const RETRY_AFTER_DAYS = 7;

/** Human words for each status, shown in the app and to AI agents. */
export const LIABILITIES_STATUS_TEXT = {
  ok: 'Interest rates and statements are coming in.',
  consent_required: 'Needs a one-time OK in Plaid to share interest rates (does not use a new connection).',
  unavailable: "This bank doesn't share interest rates through Plaid.",
  not_enabled: 'Interest rates (Plaid Liabilities) are not turned on for your Plaid account yet.',
  error: 'Could not get interest rates last time; it will try again on the next sync.',
};

/** Whether a sync should ask Plaid for card details for this connection now. */
export function shouldFetchLiabilities(conn, { force = false, now = new Date() } = {}) {
  if (force) return true;
  const status = conn.liabilities_status;
  if (!status || status === 'ok' || status === 'error') return true;
  if (status === 'consent_required') return false; // waits for the button
  const last = conn.liabilities_updated_at ? Date.parse(`${conn.liabilities_updated_at}Z`) : 0;
  return now.getTime() - last > RETRY_AFTER_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Fetches and saves card details for one connection. Never throws: card
 * details are extra, so a problem here must not break the regular sync.
 */
export async function syncLiabilities(db, plaid, conn, opts = {}) {
  if (typeof plaid.getLiabilities !== 'function' || !shouldFetchLiabilities(conn, opts)) {
    return { status: conn.liabilities_status ?? null, skipped: true };
  }
  const setStatus = db.prepare(
    `UPDATE connections SET liabilities_status = ?, liabilities_error = ?, liabilities_updated_at = datetime('now') WHERE id = ?`
  );
  try {
    const liabilities = await plaid.getLiabilities(conn.access_token);
    const saved = saveCreditDetails(db, conn.id, liabilities.credit);
    saveBankLoanDetails(db, conn.id, liabilities);
    setStatus.run('ok', null, conn.id);
    return { status: 'ok', cards: saved };
  } catch (err) {
    const code = err instanceof PlaidApiError ? err.code : null;
    let status = 'error';
    if (CONSENT_CODES.has(code)) status = 'consent_required';
    else if (UNAVAILABLE_CODES.has(code)) status = 'unavailable';
    else if (NOT_ENABLED_CODES.has(code)) status = 'not_enabled';
    setStatus.run(status, code ? `${code}: ${err.message}` : err.message, conn.id);
    return { status, errorCode: code };
  }
}

function saveCreditDetails(db, connectionId, credit) {
  const accountIdFor = db.prepare('SELECT id FROM accounts WHERE connection_id = ? AND provider_account_id = ?');
  const upsert = db.prepare(
    `INSERT INTO credit_card_details (account_id, purchase_apr, aprs_json, last_statement_balance_cents,
        last_statement_issue_date, minimum_payment_cents, next_payment_due_date, last_payment_amount_cents,
        last_payment_date, is_overdue, statement_interest_cents, updated_at)
     VALUES (@accountId, @purchaseApr, @aprsJson, @lastStatementBalanceCents, @lastStatementIssueDate,
        @minimumPaymentCents, @nextPaymentDueDate, @lastPaymentAmountCents, @lastPaymentDate, @isOverdue,
        @statementInterestCents, datetime('now'))
     ON CONFLICT (account_id) DO UPDATE SET
        purchase_apr = excluded.purchase_apr, aprs_json = excluded.aprs_json,
        last_statement_balance_cents = excluded.last_statement_balance_cents,
        last_statement_issue_date = excluded.last_statement_issue_date,
        minimum_payment_cents = excluded.minimum_payment_cents,
        next_payment_due_date = excluded.next_payment_due_date,
        last_payment_amount_cents = excluded.last_payment_amount_cents,
        last_payment_date = excluded.last_payment_date, is_overdue = excluded.is_overdue,
        statement_interest_cents = excluded.statement_interest_cents, updated_at = datetime('now')`
  );
  let saved = 0;
  db.transaction(() => {
    for (const c of credit ?? []) {
      const account = c.account_id && accountIdFor.get(connectionId, c.account_id);
      if (!account) continue;
      const aprs = (c.aprs ?? []).map((a) => ({
        type: a.apr_type,
        percent: a.apr_percentage,
        balance_subject_cents: toCents(a.balance_subject_to_apr),
        interest_charge_cents: toCents(a.interest_charge_amount),
      }));
      const purchase = aprs.find((a) => a.type === 'purchase_apr') ?? aprs[0];
      const interest = aprs.some((a) => a.interest_charge_cents != null)
        ? aprs.reduce((s, a) => s + (a.interest_charge_cents ?? 0), 0)
        : null;
      upsert.run({
        accountId: account.id,
        purchaseApr: purchase?.percent ?? null,
        aprsJson: JSON.stringify(aprs),
        lastStatementBalanceCents: toCents(c.last_statement_balance),
        lastStatementIssueDate: c.last_statement_issue_date ?? null,
        minimumPaymentCents: toCents(c.minimum_payment_amount),
        nextPaymentDueDate: c.next_payment_due_date ?? null,
        lastPaymentAmountCents: toCents(c.last_payment_amount),
        lastPaymentDate: c.last_payment_date ?? null,
        isOverdue: c.is_overdue == null ? null : c.is_overdue ? 1 : 0,
        statementInterestCents: interest,
      });
      saved++;
    }
  })();
  return saved;
}

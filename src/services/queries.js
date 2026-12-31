import { CORRECTED_TRANSACTIONS } from './classification.js';
import { inCurrency } from './currency.js';

/** Accounts with their most recent balance. */
export function listAccounts(db, environment, { includeHidden = false } = {}) {
  const hiddenClause = includeHidden ? '' : 'a.is_hidden = 0 AND ';
  return db
    .prepare(
      `SELECT a.id, a.name, a.nickname, a.official_name, a.mask, a.type, a.subtype, a.kind, a.currency,
              a.connection_id, a.is_hidden, COALESCE(NULLIF(c.nickname, ''), c.institution_name, a.manual_institution) AS institution_name,
              b.as_of_date AS balance_date, b.current_cents, b.available_cents, b.credit_limit_cents
         FROM accounts a
         LEFT JOIN connections c ON c.id = a.connection_id
         LEFT JOIN balance_snapshots b ON b.account_id = a.id
              AND b.as_of_date = (SELECT MAX(as_of_date) FROM balance_snapshots WHERE account_id = a.id)
        WHERE ${hiddenClause}(a.connection_id IS NULL OR c.environment = ?)
        ORDER BY institution_name, a.kind, a.name`
    )
    .all(environment);
}

/** Simple cash totals from the latest balances: cash on hand minus card/loan debt. */
export function cashSummary(accounts) {
  let cashCents = 0;
  let debtCents = 0;
  for (const a of inCurrency(accounts)) {
    if (a.current_cents == null) continue;
    if (a.kind === 'liability') debtCents += a.current_cents;
    else if (a.type === 'depository') cashCents += a.current_cents;
  }
  return { cashCents, debtCents, netCashCents: cashCents - debtCents };
}

/** Transactions, newest first, with optional filters. */
export function listTransactions(db, environment, { accountId, from, to, limit = 100, offset = 0 } = {}) {
  const where = ['a.is_hidden = 0', '(a.connection_id IS NULL OR c.environment = @environment)'];
  if (accountId) where.push('t.account_id = @accountId');
  if (from) where.push('t.date >= @from');
  if (to) where.push('t.date <= @to');
  return db
    .prepare(
      `SELECT t.id, t.account_id, a.name AS account_name, COALESCE(NULLIF(c.nickname, ''), c.institution_name, a.manual_institution) AS institution_name, t.date, t.amount_cents,
              t.currency, t.description, t.merchant_name, t.category_primary, t.category_detailed,
              t.pending, t.source, t.category_source, t.note
         FROM ${CORRECTED_TRANSACTIONS} t
         JOIN accounts a ON a.id = t.account_id
         LEFT JOIN connections c ON c.id = a.connection_id
        WHERE ${where.join(' AND ')}
        ORDER BY t.date DESC, t.id DESC
        LIMIT @limit OFFSET @offset`
    )
    .all({
      environment,
      accountId: accountId ? Number(accountId) : null,
      from: from ?? null,
      to: to ?? null,
      limit: Math.min(Math.max(Number(limit) || 100, 1), 1000),
      offset: Math.max(Number(offset) || 0, 0),
    });
}

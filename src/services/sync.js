import { PlaidApiError, REAUTH_ERROR_CODES } from '../plaid/client.js';
import { fillInstitutionInfo } from './connections.js';
import { syncLiabilities } from './liabilities.js';
import { syncPlaidInvestments } from './plaidInvestments.js';
import { localDate } from './localDate.js';
import { applyRules, carryCorrections } from './corrections.js';

export { localDate };

const LIABILITY_TYPES = new Set(['credit', 'loan']);
const MAX_PAGINATION_RESTARTS = 3;

export const toCents = (value) => (value === null || value === undefined ? null : Math.round(value * 100));

/**
 * Pulls the latest accounts, balances and transactions for one connection
 * and saves them. Safe to run as often as you like: transactions are
 * fetched incrementally with Plaid's /transactions/sync cursor.
 *
 * When `fullHistory: true`, asks Plaid to refresh transactions (best-effort)
 * and re-pages from scratch (`cursor = undefined`) so up to 730 days of
 * available bank history are backfilled without deleting older local rows.
 */
export async function syncConnection(
  db,
  plaid,
  connectionId,
  { now = new Date(), forceLiabilities = false, turnOnInvestments = false, fullHistory = false } = {}
) {
  const conn = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
  if (!conn) throw new Error(`No connection with id ${connectionId}`);

  const runId = db.prepare('INSERT INTO sync_runs (connection_id) VALUES (?)').run(conn.id).lastInsertRowid;

  try {
    let refreshed = false;
    if (fullHistory && typeof plaid.refreshTransactions === 'function') {
      try {
        await plaid.refreshTransactions(conn.access_token);
        refreshed = true;
      } catch {
        // Best-effort: some institutions or plans reject /transactions/refresh;
        // still re-pull all available pages from cursor undefined.
      }
    }
    const accounts = await plaid.getAccounts(conn.access_token);
    const { pages, nextCursor, updateStatus } = await fetchAllTransactionPages(plaid, conn, {
      resetCursor: fullHistory,
    });

    const counts = db.transaction(() => {
      saveAccounts(db, conn.id, accounts, localDate(now));
      const c = applyTransactionPages(db, conn.id, pages, { preserveRemoved: fullHistory });
      db.prepare(
        `UPDATE connections
            SET sync_cursor = ?, status = 'active', last_error_code = NULL,
                last_error_message = NULL, last_synced_at = datetime('now')
          WHERE id = ?`
      ).run(nextCursor, conn.id);
      db.prepare(
        `UPDATE sync_runs SET status = 'ok', finished_at = datetime('now'),
                added = ?, modified = ?, removed = ? WHERE id = ?`
      ).run(c.added, c.modified, c.removed, runId);
      return c;
    })();

    // If the bank's name could not be fetched when the connection was added,
    // fill it in now; a failure here never breaks the sync.
    if (!conn.institution_name) {
      await fillInstitutionInfo(db, plaid, conn.id, conn.access_token);
    }

    // Card APRs and statements: extra, never breaks the sync above.
    const liabilities = accounts.some((a) => a.type === 'credit')
      ? await syncLiabilities(db, plaid, conn, { force: forceLiabilities, now })
      : { status: conn.liabilities_status ?? null, skipped: true };
    const investments = await syncPlaidInvestments(db, plaid, conn, { turnOn: turnOnInvestments, now });

    return {
      connectionId: conn.id,
      ok: true,
      accounts: accounts.length,
      updateStatus,
      historyComplete: updateStatus === 'HISTORICAL_UPDATE_COMPLETE',
      ...(fullHistory ? { fullHistory: true, refreshed } : {}),
      ...counts,
      liabilities,
      investments,
    };
  } catch (err) {
    const code = err instanceof PlaidApiError ? err.code : null;
    const status = code && REAUTH_ERROR_CODES.has(code) ? 'needs_reauth' : 'error';
    db.prepare(
      `UPDATE connections SET status = ?, last_error_code = ?, last_error_message = ? WHERE id = ?`
    ).run(status, code, err.message, conn.id);
    db.prepare(
      `UPDATE sync_runs SET status = 'error', finished_at = datetime('now'),
              error_code = ?, error_message = ? WHERE id = ?`
    ).run(code, err.message, runId);
    return { connectionId: conn.id, ok: false, status, errorCode: code, error: err.message };
  }
}

/** Syncs every connection (or one targeted connectionId) for the current Plaid environment. */
export async function syncAll(db, plaid, opts = {}) {
  if (plaid.enabled === false) return [];
  const targetId = opts?.connectionId != null ? Number(opts.connectionId) : null;
  const ids =
    targetId != null
      ? db
          .prepare(`SELECT id FROM connections WHERE provider = 'plaid' AND environment = ? AND id = ? ORDER BY id`)
          .pluck()
          .all(plaid.env, targetId)
      : db
          .prepare(`SELECT id FROM connections WHERE provider = 'plaid' AND environment = ? ORDER BY id`)
          .pluck()
          .all(plaid.env);
  const results = [];
  for (const id of ids) results.push(await syncConnection(db, plaid, id, opts));
  return results;
}

/**
 * Reads every page from /transactions/sync before writing anything, as Plaid
 * recommends. If the data changes mid-way, start over from the saved cursor
 * (or from scratch when `resetCursor` is true).
 */
async function fetchAllTransactionPages(plaid, conn, { resetCursor = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const pages = [];
      let cursor = resetCursor ? undefined : conn.sync_cursor || undefined;
      let page;
      do {
        page = await plaid.syncTransactions(conn.access_token, cursor);
        pages.push(page);
        cursor = page.nextCursor;
      } while (page.hasMore);
      return { pages, nextCursor: cursor ?? conn.sync_cursor ?? null, updateStatus: page.updateStatus };
    } catch (err) {
      if (
        err instanceof PlaidApiError &&
        err.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' &&
        attempt < MAX_PAGINATION_RESTARTS
      ) {
        continue;
      }
      throw err;
    }
  }
}

function saveAccounts(db, connectionId, accounts, asOfDate) {
  const upsertAccount = db.prepare(
    `INSERT INTO accounts (connection_id, provider_account_id, name, official_name, mask, type, subtype, kind, currency)
     VALUES (@connectionId, @providerAccountId, @name, @officialName, @mask, @type, @subtype, @kind, @currency)
     ON CONFLICT (connection_id, provider_account_id) DO UPDATE SET
       name = excluded.name, official_name = excluded.official_name, mask = excluded.mask,
       type = excluded.type, subtype = excluded.subtype, kind = excluded.kind,
       currency = excluded.currency, updated_at = datetime('now')
     RETURNING id`
  );
  const upsertBalance = db.prepare(
    `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, credit_limit_cents, currency)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id, as_of_date) DO UPDATE SET
       current_cents = excluded.current_cents, available_cents = excluded.available_cents,
       credit_limit_cents = excluded.credit_limit_cents, currency = excluded.currency,
       recorded_at = datetime('now')`
  );

  for (const a of accounts) {
    const currency = a.balances?.iso_currency_code || a.balances?.unofficial_currency_code || 'USD';
    const { id } = upsertAccount.get({
      connectionId,
      providerAccountId: a.account_id,
      name: a.name,
      officialName: a.official_name ?? null,
      mask: a.mask ?? null,
      type: a.type,
      subtype: a.subtype ?? null,
      kind: LIABILITY_TYPES.has(a.type) ? 'liability' : 'asset',
      currency,
    });
    upsertBalance.run(
      id,
      asOfDate,
      toCents(a.balances?.current),
      toCents(a.balances?.available),
      toCents(a.balances?.limit),
      currency
    );
  }
}

function applyTransactionPages(db, connectionId, pages, { preserveRemoved = false } = {}) {
  const accountIdFor = db.prepare(
    'SELECT id FROM accounts WHERE connection_id = ? AND provider_account_id = ?'
  );
  const upsert = db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, authorized_date, amount_cents,
                               currency, description, merchant_name, category_primary, category_detailed,
                               payment_channel, pending, pending_transaction_id, raw_json)
     VALUES (@accountId, 'plaid', @providerTransactionId, @date, @authorizedDate, @amountCents,
             @currency, @description, @merchantName, @categoryPrimary, @categoryDetailed,
             @paymentChannel, @pending, @pendingTransactionId, @rawJson)
     ON CONFLICT (source, provider_transaction_id) DO UPDATE SET
       account_id = excluded.account_id, date = excluded.date, authorized_date = excluded.authorized_date,
       amount_cents = excluded.amount_cents, currency = excluded.currency, description = excluded.description,
       merchant_name = excluded.merchant_name, category_primary = excluded.category_primary,
       category_detailed = excluded.category_detailed, payment_channel = excluded.payment_channel,
       pending = excluded.pending, pending_transaction_id = excluded.pending_transaction_id,
       raw_json = excluded.raw_json, updated_at = datetime('now')`
  );
  const remove = db.prepare(
    `DELETE FROM transactions WHERE source = 'plaid' AND provider_transaction_id = ?
       AND account_id IN (SELECT id FROM accounts WHERE connection_id = ?)`
  );

  const counts = { added: 0, modified: 0, removed: 0, skipped: 0 };
  const saved = new Set();
  // A pending transaction comes back under a new id once it posts, and the old
  // one is removed. Read its corrections first so they move across.
  const moveCorrections = carryCorrections(
    db,
    connectionId,
    pages.flatMap((p) => [...p.added, ...p.modified])
  );
  const save = (t) => {
    const account = accountIdFor.get(connectionId, t.account_id);
    if (!account) {
      counts.skipped++;
      return false;
    }
    upsert.run({
      accountId: account.id,
      providerTransactionId: t.transaction_id,
      date: t.date,
      authorizedDate: t.authorized_date ?? null,
      // Plaid: positive = money out. We store money in as positive.
      amountCents: -toCents(t.amount),
      currency: t.iso_currency_code || t.unofficial_currency_code || 'USD',
      description: t.name || t.merchant_name || '(no description)',
      merchantName: t.merchant_name ?? null,
      categoryPrimary: t.personal_finance_category?.primary ?? null,
      categoryDetailed: t.personal_finance_category?.detailed ?? null,
      paymentChannel: t.payment_channel ?? null,
      pending: t.pending ? 1 : 0,
      pendingTransactionId: t.pending_transaction_id ?? null,
      rawJson: JSON.stringify(t),
    });
    saved.add(t.transaction_id);
    return true;
  };

  for (const page of pages) {
    for (const t of page.added) if (save(t)) counts.added++;
    for (const t of page.modified) if (save(t)) counts.modified++;
    if (!preserveRemoved) {
      for (const r of page.removed) counts.removed += remove.run(r.transaction_id, connectionId).changes;
    }
  }
  moveCorrections();
  if (saved.size) applyRules(db, { providerIds: [...saved] });
  return counts;
}

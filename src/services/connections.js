import { SettingsError } from './accountSettings.js';

/**
 * Saves a newly linked Plaid login. Called after Plaid Link succeeds in the
 * browser and hands us a short-lived public token.
 */
export async function addPlaidConnection(db, plaid, publicToken, { plaidClient = null, onStored } = {}) {
  const { accessToken, itemId } = await plaid.exchangePublicToken(publicToken);

  const existed = Boolean(
    db.prepare(`SELECT 1 FROM connections WHERE provider = 'plaid' AND provider_item_id = ?`).get(itemId)
  );

  const row = db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, plaid_client)
       VALUES ('plaid', ?, ?, ?, ?)
       ON CONFLICT (provider, provider_item_id) DO UPDATE SET
         access_token = excluded.access_token,
         status = 'active',
         plaid_client = COALESCE(excluded.plaid_client, connections.plaid_client)
       RETURNING id`
    )
    .get(plaid.env, itemId, accessToken, plaidClient ?? null);

  if (typeof onStored === 'function') {
    onStored({ id: row.id, isNew: !existed });
  }

  await fillInstitutionInfo(db, plaid, row.id, accessToken);
  return row.id;
}

/**
 * Fills in `plaid_client` on pre-migration connection rows (`NULL`) for the
 * given environment when the database opens with Plaid keys in use (D7).
 */
export function backfillConnectionPlaidClient(db, environment, plaidClient) {
  if (!plaidClient) return 0;
  return db
    .prepare(
      `UPDATE connections
          SET plaid_client = ?
        WHERE provider = 'plaid' AND environment = ? AND plaid_client IS NULL`
    )
    .run(plaidClient, environment).changes;
}

/**
 * Fetches the bank's id and name from Plaid and updates the connection row.
 * Failures are ignored: the access token is already stored, and a later sync
 * can fill in a missing name.
 */
export async function fillInstitutionInfo(db, plaid, connectionId, accessToken) {
  if (typeof plaid.getInstitution !== 'function') return;
  try {
    const { institutionId, institutionName } = await plaid.getInstitution(accessToken);
    if (institutionId || institutionName) {
      db.prepare(
        `UPDATE connections
            SET institution_id = COALESCE(NULLIF(?, ''), institution_id),
                institution_name = COALESCE(NULLIF(?, ''), institution_name)
          WHERE id = ?`
      ).run(institutionId ?? null, institutionName ?? null, connectionId);
    }
  } catch {
    // Ignore: the connection is already stored, and a later sync will retry.
  }
}

export function getConnection(db, id) {
  return db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
}

/** Sets or clears a user-defined display name for a bank connection. */
export function setConnectionNickname(db, connectionId, nickname) {
  const value = nickname == null ? '' : String(nickname).trim();
  if (value.length > 60) throw new SettingsError('Keep the connection name to 60 characters or fewer.');
  // Naming a feed would put that name on every bank behind it.
  const res = db
    .prepare(`UPDATE connections SET nickname = ? WHERE id = ? AND provider = 'plaid'`)
    .run(value || null, Number(connectionId));
  return res.changes > 0;
}

// A feed such as SimpleFIN covers many banks, so its own name stays out of
// institution_name: its accounts then show the bank kept on each of them.
const FEED_NAME_SQL = `CASE c.provider WHEN 'simplefin' THEN 'SimpleFIN' END`;

/** Connections for the current environment, without access tokens. */
export function listConnections(db, environment) {
  return db
    .prepare(
      `SELECT c.id, c.provider, c.institution_id, COALESCE(c.institution_name, ${FEED_NAME_SQL}) AS institution_name, c.nickname,
              COALESCE(NULLIF(c.nickname, ''), c.institution_name, ${FEED_NAME_SQL}) AS display_name,
              c.status, c.last_error_code, c.last_error_message, c.created_at, c.last_synced_at,
              (SELECT COUNT(*) FROM accounts a WHERE a.connection_id = c.id) AS account_count,
              (SELECT COUNT(*) FROM feed_accounts f WHERE f.connection_id = c.id AND f.choice = 'waiting') AS waiting_accounts
         FROM connections c
        WHERE c.environment = ?
        ORDER BY display_name, c.id`
    )
    .all(environment);
}

function hasTable(db, name) {
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name)
  );
}

const REMOVED_PREFIX = 'plaid:prod_removed:';

function readRemovedProductionCount(db, plaidClient = null) {
  if (!hasTable(db, 'ui_settings')) return 0;
  const key = `${REMOVED_PREFIX}${plaidClient || '__all__'}`;
  const row = db.prepare('SELECT value_json FROM ui_settings WHERE key = ?').get(key);
  if (!row) return 0;
  try {
    const parsed = JSON.parse(row.value_json);
    const n = Number(parsed?.count ?? parsed);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function incrementRemovedProductionCount(db, plaidClient) {
  db.exec(`CREATE TABLE IF NOT EXISTS ui_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const key = `${REMOVED_PREFIX}${plaidClient || '__all__'}`;
  const next = readRemovedProductionCount(db, plaidClient) + 1;
  db.prepare(
    `INSERT INTO ui_settings (key, value_json, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
  ).run(key, JSON.stringify({ count: next }));
}

function liveProductionConnectionsCount(db, plaidClient = null) {
  if (!plaidClient) {
    return db
      .prepare(`SELECT COUNT(*) FROM connections WHERE provider = 'plaid' AND environment = 'production'`)
      .pluck()
      .get();
  }
  return db
    .prepare(
      `SELECT COUNT(*) FROM connections
        WHERE provider = 'plaid' AND environment = 'production'
          AND (plaid_client = ? OR plaid_client IS NULL)`
    )
    .pluck()
    .get(plaidClient);
}

/**
 * How many Plaid Production connections have been made in this database for the
 * given Plaid account fingerprint (or all Production rows when no fingerprint is
 * supplied, matching pre-D7 behavior and the live demo). Monotonic: includes
 * previously removed Production connections so Trial counts never go down (I9).
 */
export function productionConnectionsUsed(db, plaidClient = null) {
  return liveProductionConnectionsCount(db, plaidClient) + readRemovedProductionCount(db, plaidClient);
}

/**
 * Counts Production connection rows that belong to a different Plaid account
 * than `plaidClient`. When `includeUnassigned` is true, pre-migration rows with
 * `plaid_client IS NULL` are also counted.
 */
export function otherAccountProductionConnections(db, plaidClient, { includeUnassigned = false } = {}) {
  if (!plaidClient) {
    return db
      .prepare(`SELECT COUNT(*) FROM connections WHERE provider = 'plaid' AND environment = 'production'`)
      .pluck()
      .get();
  }
  if (includeUnassigned) {
    return db
      .prepare(
        `SELECT COUNT(*) FROM connections
          WHERE provider = 'plaid' AND environment = 'production'
            AND (plaid_client IS NULL OR plaid_client != ?)`
      )
      .pluck()
      .get(plaidClient);
  }
  return db
    .prepare(
      `SELECT COUNT(*) FROM connections
        WHERE provider = 'plaid' AND environment = 'production'
          AND plaid_client IS NOT NULL AND plaid_client != ?`
    )
    .pluck()
    .get(plaidClient);
}

/**
 * Deletes a connection here. Its accounts either stay, as ordinary accounts
 * fed by files, or go with all their history.
 */
export function detachConnection(db, conn, { keepHistory = true, institution }) {
  return db.transaction(() => {
    const accountCount = db.prepare('SELECT COUNT(*) FROM accounts WHERE connection_id = ?').pluck().get(conn.id);
    if (keepHistory) {
      db.prepare(
        `UPDATE accounts
            SET connection_id = NULL,
                provider_account_id = NULL,
                manual_institution = COALESCE(NULLIF(manual_institution, ''), ?),
                updated_at = datetime('now')
          WHERE connection_id = ?`
      ).run(institution, conn.id);
    }
    if (hasTable(db, 'link_sessions')) {
      db.prepare('DELETE FROM link_sessions WHERE connection_id = ? OR result_connection_id = ?').run(conn.id, conn.id);
    }
    db.prepare('DELETE FROM connections WHERE id = ?').run(conn.id);
    return {
      removed: true,
      kept_history: Boolean(keepHistory),
      accounts_kept: keepHistory ? accountCount : 0,
      accounts_deleted: keepHistory ? 0 : accountCount,
    };
  })();
}

const wait = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Removes a Plaid bank connection:
 *  - Revokes access at Plaid (`removeItem`) with retries so transient errors
 *    still end Plaid access cleanly. Treats `ITEM_NOT_FOUND` as already revoked.
 *  - Never silently drops a token if Plaid revoke fails unless `forceLocal` is
 *    explicitly set by the caller (architecture D7).
 *  - Preserves the monotonic Production connection counter (architecture I9).
 *  - Either keeps account history (converting accounts into ordinary file-fed
 *    accounts) or deletes the accounts and all their transactions/balances.
 *  - Clears any link_sessions referencing the removed connection so nothing
 *    about the removed bank's access remains in the database.
 */
export async function removePlaidConnection(
  db,
  plaid,
  connectionId,
  {
    environment = null,
    keepHistory = true,
    forceLocal = false,
    retries = 2,
    retryDelayMs = 150,
    onBeforeDelete = null,
  } = {}
) {
  const id = Number(connectionId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const conn = environment
    ? db.prepare(`SELECT * FROM connections WHERE id = ? AND provider = 'plaid' AND environment = ?`).get(id, environment)
    : db.prepare(`SELECT * FROM connections WHERE id = ? AND provider = 'plaid'`).get(id);
  if (!conn) return null;

  let plaidRevoked = false;
  let lastError = null;
  const canCallPlaid = Boolean(plaid?.enabled && typeof plaid.removeItem === 'function' && conn.access_token);
  if (canCallPlaid) {
    const attempts = Math.max(1, 1 + Number(retries || 0));
    for (let i = 0; i < attempts; i++) {
      try {
        await plaid.removeItem(conn.access_token);
        plaidRevoked = true;
        lastError = null;
        break;
      } catch (err) {
        if (err?.code === 'ITEM_NOT_FOUND') {
          plaidRevoked = true;
          lastError = null;
          break;
        }
        lastError = err;
        if (i + 1 < attempts) await wait(retryDelayMs * (i + 1));
      }
    }
    if (!plaidRevoked && !forceLocal) {
      return {
        removed: false,
        plaid_revoked: false,
        can_force_local: true,
        error_code: lastError?.code || 'PLAID_REMOVE_FAILED',
        error:
          'Could not reach Plaid to revoke this bank connection after retrying. Your connection was kept so access is not dropped silently. Try again, or remove it from this dashboard anyway and revoke it in your Plaid Dashboard.',
      };
    }
  }

  const usedAllBefore = conn.environment === 'production' ? productionConnectionsUsed(db, null) : 0;
  const usedFpBefore = conn.environment === 'production' && conn.plaid_client ? productionConnectionsUsed(db, conn.plaid_client) : 0;
  if (typeof onBeforeDelete === 'function') {
    onBeforeDelete(conn, { usedAll: usedAllBefore, usedFp: usedFpBefore });
  }

  const institutionLabel = (conn.nickname || conn.institution_name || 'Former bank connection').slice(0, 60);
  const summary = db.transaction(() => {
    if (conn.environment === 'production') {
      incrementRemovedProductionCount(db, null);
      if (conn.plaid_client) incrementRemovedProductionCount(db, conn.plaid_client);
    }
    return { ...detachConnection(db, conn, { keepHistory, institution: institutionLabel }), plaid_revoked: plaidRevoked };
  })();

  return summary;
}

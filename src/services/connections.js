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
  const res = db
    .prepare('UPDATE connections SET nickname = ? WHERE id = ?')
    .run(value || null, Number(connectionId));
  return res.changes > 0;
}

/** Connections for the current environment, without access tokens. */
export function listConnections(db, environment) {
  return db
    .prepare(
      `SELECT c.id, c.institution_id, c.institution_name, c.nickname,
              COALESCE(NULLIF(c.nickname, ''), c.institution_name) AS display_name,
              c.status, c.last_error_code, c.last_error_message, c.created_at, c.last_synced_at,
              (SELECT COUNT(*) FROM accounts a WHERE a.connection_id = c.id) AS account_count
         FROM connections c
        WHERE c.provider = 'plaid' AND c.environment = ?
        ORDER BY COALESCE(NULLIF(c.nickname, ''), c.institution_name), c.id`
    )
    .all(environment);
}

/**
 * How many Plaid Production connections have been made in this database for the
 * given Plaid account fingerprint (or all Production rows when no fingerprint is
 * supplied, matching pre-D7 behavior and the live demo).
 */
export function productionConnectionsUsed(db, plaidClient = null) {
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

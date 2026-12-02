/**
 * Saves a newly linked Plaid login. Called after Plaid Link succeeds in the
 * browser and hands us a short-lived public token.
 */
export async function addPlaidConnection(db, plaid, publicToken) {
  const { accessToken, itemId } = await plaid.exchangePublicToken(publicToken);
  const { institutionId, institutionName } = await plaid.getInstitution(accessToken);

  const row = db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_id, institution_name)
       VALUES ('plaid', ?, ?, ?, ?, ?)
       ON CONFLICT (provider, provider_item_id) DO UPDATE SET
         access_token = excluded.access_token, status = 'active'
       RETURNING id`
    )
    .get(plaid.env, itemId, accessToken, institutionId, institutionName);
  return row.id;
}

export function getConnection(db, id) {
  return db.prepare('SELECT * FROM connections WHERE id = ?').get(id);
}

/** Connections for the current environment, without access tokens. */
export function listConnections(db, environment) {
  return db
    .prepare(
      `SELECT c.id, c.institution_id, c.institution_name, c.status, c.last_error_code,
              c.last_error_message, c.created_at, c.last_synced_at,
              (SELECT COUNT(*) FROM accounts a WHERE a.connection_id = c.id) AS account_count
         FROM connections c
        WHERE c.provider = 'plaid' AND c.environment = ?
        ORDER BY c.institution_name, c.id`
    )
    .all(environment);
}

/**
 * How many Plaid Production connections have ever been made from this app.
 * Plaid's free Trial plan allows a fixed number for life, and removing one
 * does not give it back (see PLAID_CONNECTION_LIMIT).
 */
export function productionConnectionsUsed(db) {
  return db
    .prepare(`SELECT COUNT(*) FROM connections WHERE provider = 'plaid' AND environment = 'production'`)
    .pluck()
    .get();
}

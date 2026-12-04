-- Record the Plaid account fingerprint (first 12 hex chars of SHA-256(client_id))
-- that created each connection, so Trial limits count per Plaid account (D7).
ALTER TABLE connections ADD COLUMN plaid_client TEXT;

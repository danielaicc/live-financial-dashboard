-- Transactions imported from files you download from your bank (CSV, QFX/OFX),
-- for history Plaid does not cover, or banks you have not linked. Imported rows go into the normal
-- transactions table with source = 'import' and a stable key in
-- provider_transaction_id, so importing the same rows again changes nothing.

CREATE TABLE import_batches (
  id             INTEGER PRIMARY KEY,
  filename       TEXT NOT NULL,
  file_sha256    TEXT NOT NULL,
  format         TEXT NOT NULL,               -- e.g. 'chase_card_csv', 'ofx'
  account_id     INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  rows_in_file   INTEGER NOT NULL,
  added          INTEGER NOT NULL,
  first_date     TEXT,
  last_date      TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE transactions ADD COLUMN import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE SET NULL;
CREATE INDEX transactions_by_import_batch ON transactions (import_batch_id);

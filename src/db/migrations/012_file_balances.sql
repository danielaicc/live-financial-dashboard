-- Where each balance on an account you added yourself came from: typed in by
-- you, or read from (or confirmed while importing) a bank file. The newest
-- entry for a day is the one shown in balance_snapshots, so undoing an import
-- removes its entries and the balance before it comes back.
-- current_cents follows balance_snapshots: for cards and loans it is what is owed.

CREATE TABLE balance_entries (
  id              INTEGER PRIMARY KEY,
  account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  as_of_date      TEXT NOT NULL,              -- YYYY-MM-DD
  current_cents   INTEGER NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('typed', 'confirmed', 'file')),
  import_batch_id INTEGER REFERENCES import_batches(id) ON DELETE CASCADE,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX balance_entries_by_day ON balance_entries (account_id, as_of_date, id);
CREATE INDEX balance_entries_by_batch ON balance_entries (import_batch_id);

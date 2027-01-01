-- Services such as SimpleFIN, where one key brings in accounts from many
-- banks. This lists every account the service offers and what the person chose
-- to do with it, so nothing is added, or added twice, without being asked.

CREATE TABLE feed_accounts (
  id                  INTEGER PRIMARY KEY,
  connection_id       INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  provider_account_id TEXT NOT NULL,
  account_id          INTEGER REFERENCES accounts(id) ON DELETE SET NULL,  -- where it goes, once added
  choice              TEXT NOT NULL DEFAULT 'waiting' CHECK (choice IN ('waiting', 'added', 'skipped')),
  name                TEXT NOT NULL,
  institution         TEXT,
  currency            TEXT,                       -- NULL = points or miles, not money
  balance_cents       INTEGER,                    -- exactly as the service sent it
  balance_date        TEXT,
  guessed_kind        TEXT NOT NULL,              -- a key of ACCOUNT_KINDS
  owed_is_positive    INTEGER NOT NULL DEFAULT 0, -- this bank sends what you owe as a positive number
  history_done        INTEGER NOT NULL DEFAULT 0, -- older transactions were fetched
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (connection_id, provider_account_id)
);

-- How many requests a sync used, for services that limit them per day.
ALTER TABLE sync_runs ADD COLUMN requests INTEGER NOT NULL DEFAULT 0;

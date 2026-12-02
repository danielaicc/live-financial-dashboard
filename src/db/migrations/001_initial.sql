-- Initial schema: cash accounts from Plaid.
-- All money is stored as integer cents to avoid rounding errors.
-- See docs/DATA_MODEL.md for how later steps (manual entries, investments,
-- debt, budgets, alerts) plug into these tables.

-- One row per linked login at a data provider (a Plaid "Item").
CREATE TABLE connections (
  id                 INTEGER PRIMARY KEY,
  provider           TEXT NOT NULL,              -- 'plaid' (later maybe 'simplefin')
  environment        TEXT NOT NULL,              -- 'sandbox' | 'production'
  provider_item_id   TEXT NOT NULL,
  access_token       TEXT NOT NULL,
  institution_id     TEXT,
  institution_name   TEXT,
  status             TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'needs_reauth' | 'error'
  last_error_code    TEXT,
  last_error_message TEXT,
  sync_cursor        TEXT,                       -- Plaid /transactions/sync cursor
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  last_synced_at     TEXT,
  UNIQUE (provider, provider_item_id)
);

-- Every account, linked or manual. connection_id is NULL for manual accounts.
CREATE TABLE accounts (
  id                  INTEGER PRIMARY KEY,
  connection_id       INTEGER REFERENCES connections(id) ON DELETE CASCADE,
  provider_account_id TEXT,
  name                TEXT NOT NULL,
  official_name       TEXT,
  mask                TEXT,                      -- last 4 digits
  type                TEXT NOT NULL,             -- depository | credit | loan | investment | other
  subtype             TEXT,                      -- checking, savings, credit card, ...
  kind                TEXT NOT NULL CHECK (kind IN ('asset', 'liability')),
  currency            TEXT NOT NULL DEFAULT 'USD',
  is_hidden           INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (connection_id, provider_account_id)
);

-- One balance per account per day, so net worth can be charted over time.
-- For liabilities (credit cards, loans) current_cents is the amount owed.
CREATE TABLE balance_snapshots (
  account_id         INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  as_of_date         TEXT NOT NULL,              -- YYYY-MM-DD (server local time)
  current_cents      INTEGER,
  available_cents    INTEGER,
  credit_limit_cents INTEGER,
  currency           TEXT NOT NULL DEFAULT 'USD',
  recorded_at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, as_of_date)
);

-- Every transaction, linked or manual.
-- amount_cents: money IN is positive, money OUT is negative
-- (the opposite of Plaid's convention; we flip it on import).
CREATE TABLE transactions (
  id                      INTEGER PRIMARY KEY,
  account_id              INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source                  TEXT NOT NULL,          -- 'plaid' | 'manual'
  provider_transaction_id TEXT,                   -- NULL for manual entries
  date                    TEXT NOT NULL,          -- YYYY-MM-DD posted (or pending) date
  authorized_date         TEXT,
  amount_cents            INTEGER NOT NULL,
  currency                TEXT NOT NULL DEFAULT 'USD',
  description             TEXT NOT NULL,
  merchant_name           TEXT,
  category_primary        TEXT,                   -- Plaid personal_finance_category.primary, e.g. FOOD_AND_DRINK
  category_detailed       TEXT,                   -- e.g. FOOD_AND_DRINK_RESTAURANT
  payment_channel         TEXT,
  pending                 INTEGER NOT NULL DEFAULT 0,
  pending_transaction_id  TEXT,
  raw_json                TEXT,                   -- full provider record, for future features
  created_at              TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at              TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, provider_transaction_id)
);
CREATE INDEX transactions_by_date ON transactions (date);
CREATE INDEX transactions_by_account_date ON transactions (account_id, date);
CREATE INDEX transactions_by_category ON transactions (category_primary, date);

-- A log of each sync, so problems are visible.
CREATE TABLE sync_runs (
  id             INTEGER PRIMARY KEY,
  connection_id  INTEGER NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT,
  status         TEXT NOT NULL DEFAULT 'running', -- 'running' | 'ok' | 'error'
  added          INTEGER NOT NULL DEFAULT 0,
  modified       INTEGER NOT NULL DEFAULT 0,
  removed        INTEGER NOT NULL DEFAULT 0,
  error_code     TEXT,
  error_message  TEXT
);

-- What is inside each investment account. This is the latest picture only:
-- net worth over time still comes from balance_snapshots, never from here.
-- Money in integer cents.

CREATE TABLE holdings (
  id           INTEGER PRIMARY KEY,
  account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  holding_key  TEXT NOT NULL,     -- the ticker in capitals, or the name in lower case
  source       TEXT NOT NULL CHECK (source IN ('typed', 'file', 'simplefin', 'plaid')),
  symbol       TEXT,
  name         TEXT NOT NULL,
  bank_type    TEXT,              -- what the bank calls it, e.g. 'mutual fund'
  shares       REAL,
  price        REAL,              -- for one share
  value_cents  INTEGER NOT NULL,
  cost_cents   INTEGER,           -- paid for all of it; NULL = not known
  as_of_date   TEXT NOT NULL,     -- the day the price is from
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (account_id, holding_key)
);

-- What the person said about a fund or stock. Kept apart from holdings so a
-- sync or a new file never loses it, and it counts in every account.
CREATE TABLE security_details (
  holding_key  TEXT PRIMARY KEY,
  kind         TEXT,              -- a key of HOLDING_KINDS
  fee_percent  REAL,              -- yearly fee, e.g. 0.04
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Plaid charges for holdings, so they are only fetched after the person turns
-- them on for that bank. NULL = not turned on.
ALTER TABLE connections ADD COLUMN investments_status TEXT;

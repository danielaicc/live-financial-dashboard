-- Card nicknames, account groups, and interest-rate data from Plaid Liabilities.

-- A short name you choose for an account, e.g. "Travel card" or "Joint checking".
ALTER TABLE accounts ADD COLUMN nickname TEXT;

-- Your own groupings of accounts, e.g. "Business cards" or "Household".
CREATE TABLE account_groups (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE account_group_members (
  group_id    INTEGER NOT NULL REFERENCES account_groups(id) ON DELETE CASCADE,
  account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, account_id)
);

-- Whether Plaid Liabilities (APRs, statements, due dates) works for a bank login:
-- NULL = not tried yet, 'ok', 'consent_required' (needs a one-time OK in Plaid),
-- 'unavailable' (the bank doesn't offer it), 'error'.
ALTER TABLE connections ADD COLUMN liabilities_status TEXT;
ALTER TABLE connections ADD COLUMN liabilities_error TEXT;
ALTER TABLE connections ADD COLUMN liabilities_updated_at TEXT;

-- Latest credit card details from Plaid Liabilities. Money in integer cents.
CREATE TABLE credit_card_details (
  account_id                    INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  purchase_apr                  REAL,     -- percent, e.g. 24.99
  aprs_json                     TEXT,     -- every APR Plaid returned (purchase, cash, balance transfer, ...)
  last_statement_balance_cents  INTEGER,
  last_statement_issue_date     TEXT,
  minimum_payment_cents         INTEGER,
  next_payment_due_date         TEXT,
  last_payment_amount_cents     INTEGER,
  last_payment_date             TEXT,
  is_overdue                    INTEGER,
  statement_interest_cents      INTEGER,  -- interest on the last statement, summed over APRs
  updated_at                    TEXT NOT NULL DEFAULT (datetime('now'))
);

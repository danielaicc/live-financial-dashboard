-- Corrections people make to their transactions, and rules that repeat them.
-- What the bank sent (category_primary, category_detailed, merchant_name) is
-- never overwritten, so a sync cannot undo a correction and a correction can
-- always be taken back. Read corrected values through CORRECTED_TRANSACTIONS
-- in src/services/classification.js.

-- category_choice: NULL = follow the rules, then the bank;
--                  'user' = use user_category_*; 'bank' = keep the bank's.
ALTER TABLE transactions ADD COLUMN category_choice TEXT;
ALTER TABLE transactions ADD COLUMN user_category_primary TEXT;
ALTER TABLE transactions ADD COLUMN user_category_detailed TEXT;
ALTER TABLE transactions ADD COLUMN user_merchant_name TEXT;
ALTER TABLE transactions ADD COLUMN note TEXT;

-- What the rules currently say about this transaction. Always worked out
-- again from category_rules, never edited directly.
ALTER TABLE transactions ADD COLUMN category_rule_id INTEGER;
ALTER TABLE transactions ADD COLUMN rule_category_primary TEXT;
ALTER TABLE transactions ADD COLUMN rule_category_detailed TEXT;
ALTER TABLE transactions ADD COLUMN rule_merchant_name TEXT;

-- "Every transaction like this is groceries." The lowest position wins.
CREATE TABLE category_rules (
  id                INTEGER PRIMARY KEY,
  position          INTEGER NOT NULL,
  match_field       TEXT NOT NULL CHECK (match_field IN ('merchant', 'description')),
  match_value       TEXT NOT NULL,            -- merchant is, or description contains
  account_id        INTEGER REFERENCES accounts(id) ON DELETE CASCADE,  -- NULL = every account
  category_primary  TEXT,
  category_detailed TEXT,
  merchant_name     TEXT,                     -- the name to show instead, if any
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What was there before each change, so it can be undone.
CREATE TABLE correction_history (
  id            INTEGER PRIMARY KEY,
  summary       TEXT NOT NULL,
  before_json   TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  undone_at     TEXT
);

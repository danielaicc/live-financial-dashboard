-- Manual entries: money that never passes through a linked account,
-- e.g. a relative paying a bill for you directly.
--   entry_type 'loan' = to be repaid (shows up as money owed),
--   entry_type 'gift' = not repaid.
-- Amounts are positive integer cents. Loan repayments are tracked separately
-- so the outstanding balance is always amount minus repayments.

CREATE TABLE manual_entries (
  id            INTEGER PRIMARY KEY,
  entry_type    TEXT NOT NULL CHECK (entry_type IN ('loan', 'gift')),
  date          TEXT NOT NULL,                     -- YYYY-MM-DD the money was paid or given
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  currency      TEXT NOT NULL DEFAULT 'USD',
  counterparty  TEXT NOT NULL,                     -- who paid or gave it, e.g. 'Alex'
  description   TEXT NOT NULL,                     -- e.g. 'Car repair'
  category      TEXT,                              -- spending category, Plaid style, e.g. EDUCATION
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX manual_entries_by_date ON manual_entries (date);
CREATE INDEX manual_entries_by_counterparty ON manual_entries (counterparty);

-- Repayments against a loan entry.
CREATE TABLE manual_entry_repayments (
  id            INTEGER PRIMARY KEY,
  entry_id      INTEGER NOT NULL REFERENCES manual_entries(id) ON DELETE CASCADE,
  date          TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX manual_entry_repayments_by_entry ON manual_entry_repayments (entry_id);

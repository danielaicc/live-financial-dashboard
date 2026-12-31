-- Upcoming payments calendar.
-- Most of the calendar is worked out from data already here (card due dates
-- and payments that repeat in `transactions`), so only what a person tells
-- the app is stored: payments they add, and repeating ones they remove.

CREATE TABLE scheduled_payments (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,                     -- e.g. 'Property tax'
  direction     TEXT NOT NULL DEFAULT 'out' CHECK (direction IN ('out', 'in')),
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  frequency     TEXT NOT NULL CHECK (frequency IN ('once', 'weekly', 'biweekly', 'monthly', 'quarterly', 'yearly')),
  first_date    TEXT NOT NULL,                     -- YYYY-MM-DD of the first payment
  end_date      TEXT,                              -- last possible day, NULL = keeps going
  replaces_key  TEXT,                              -- the found payment this one corrects, if any
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Found payments the person said are not a regular bill.
CREATE TABLE hidden_recurring (
  key           TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

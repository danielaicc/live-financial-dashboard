-- A monthly amount per spending category ('ALL' = everything together).
-- A row counts from its month until the next row for that category, so past
-- months keep the budget they had. No amount means "no budget from here on".
CREATE TABLE budgets (
  category     TEXT NOT NULL,
  from_month   TEXT NOT NULL,                  -- YYYY-MM
  amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents > 0),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (category, from_month)
);

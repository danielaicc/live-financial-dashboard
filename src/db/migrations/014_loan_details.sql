-- Loan payoff: the rate and payment behind each loan account.
-- `bank_*` columns are what the bank reports and are replaced on every sync;
-- `own_*` columns are what the person typed and win over the bank's numbers.
-- Money in integer cents.

CREATE TABLE loan_details (
  account_id                INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  bank_rate_percent         REAL,     -- yearly interest rate, e.g. 6.25
  bank_rate_type            TEXT,     -- 'fixed' | 'variable' when known
  bank_payment_cents        INTEGER,  -- the whole monthly payment, including any escrow
  bank_next_due_date        TEXT,
  bank_original_cents       INTEGER,  -- amount first borrowed
  bank_term_months          INTEGER,
  bank_updated_at           TEXT,
  own_rate_percent          REAL,
  own_payment_cents         INTEGER,
  own_escrow_cents          INTEGER,  -- part of the payment that is taxes and insurance
  updated_at                TEXT NOT NULL DEFAULT (datetime('now'))
);

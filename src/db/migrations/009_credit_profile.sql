-- Credit score snapshots and optional credit-report factor summaries.
-- Kept strictly free of SSNs, dates of birth, or identity document fields.

CREATE TABLE IF NOT EXISTS credit_scores (
  id          INTEGER PRIMARY KEY,
  as_of_date  TEXT NOT NULL,
  score       INTEGER NOT NULL CHECK (score BETWEEN 300 AND 850),
  bureau      TEXT NOT NULL CHECK (bureau IN ('experian','equifax','transunion','other')),
  model       TEXT NOT NULL DEFAULT 'fico_8'
              CHECK (model IN ('fico_8','fico_9','vantagescore_3','vantagescore_4','other')),
  source      TEXT,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS credit_scores_by_date ON credit_scores (as_of_date DESC, id DESC);

CREATE TABLE IF NOT EXISTS credit_factors (
  id                     INTEGER PRIMARY KEY,
  as_of_date             TEXT NOT NULL,
  bureau                 TEXT NOT NULL CHECK (bureau IN ('experian','equifax','transunion','other')),
  on_time_payment_pct    REAL CHECK (on_time_payment_pct IS NULL OR (on_time_payment_pct >= 0 AND on_time_payment_pct <= 100)),
  oldest_account_months  INTEGER CHECK (oldest_account_months IS NULL OR oldest_account_months >= 0),
  average_account_months INTEGER CHECK (average_account_months IS NULL OR average_account_months >= 0),
  hard_inquiries_2y      INTEGER CHECK (hard_inquiries_2y IS NULL OR hard_inquiries_2y >= 0),
  derogatory_marks       INTEGER CHECK (derogatory_marks IS NULL OR derogatory_marks >= 0),
  notes                  TEXT,
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS credit_factors_by_date ON credit_factors (as_of_date DESC, id DESC);

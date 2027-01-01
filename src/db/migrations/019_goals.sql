-- Things the person is saving for. What was saved is either typed in
-- (saved_cents) or the balance of an account kept for it.
-- The cushion ("how many months could you cover") needs no table: its choices
-- are the 'cushion' ui-setting and the rest is worked out.
CREATE TABLE goals (
  id               INTEGER PRIMARY KEY,
  name             TEXT NOT NULL,
  target_cents     INTEGER NOT NULL CHECK (target_cents > 0),
  target_date      TEXT,                              -- YYYY-MM-DD, NULL = no date
  follows_account  INTEGER NOT NULL DEFAULT 0 CHECK (follows_account IN (0, 1)),
  account_id       INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  saved_cents      INTEGER NOT NULL DEFAULT 0 CHECK (saved_cents >= 0), -- not used when it follows an account
  start_cents      INTEGER NOT NULL DEFAULT 0,        -- saved when this plan began, to tell if it is on track
  started_on       TEXT NOT NULL,
  done_on          TEXT,                              -- finished: no longer set aside
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who each account belongs to: one person, or everyone in the household.
-- An account with no row in account_owners has no label.
CREATE TABLE people (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,   -- never reused: an open page may still filter by it
  name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE account_owners (
  account_id  INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  person_id   INTEGER REFERENCES people(id) ON DELETE CASCADE   -- NULL = shared
);

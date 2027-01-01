-- Changes an AI app suggested. Nothing in here has any effect until the person
-- approves it in the dashboard (src/services/suggestions.js).
CREATE TABLE ai_suggestions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,   -- never reused: approving names an id
  kind          TEXT NOT NULL CHECK (kind IN ('transactions', 'rule')),
  title         TEXT NOT NULL,
  payload_json  TEXT NOT NULL,                       -- never edited after it is saved
  app_name      TEXT NOT NULL,
  reason        TEXT,                                -- the AI app's own words
  status        TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'dismissed')),
  change_id     INTEGER,                             -- correction_history row, once approved
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at    TEXT
);

-- What the person allows AI apps to do besides reading. No row = not allowed.
CREATE TABLE ai_permissions (
  name          TEXT PRIMARY KEY,
  allowed_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

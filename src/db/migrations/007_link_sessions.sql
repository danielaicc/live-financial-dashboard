-- Link sessions for Hosted Link and resilient server-side linking (Issue #6, PR-08, hosted-link.md H1).
CREATE TABLE IF NOT EXISTS link_sessions (
  id                   TEXT PRIMARY KEY,
  environment          TEXT NOT NULL,
  kind                 TEXT NOT NULL,
  connection_id        INTEGER REFERENCES connections(id) ON DELETE SET NULL,
  add_products         TEXT NOT NULL DEFAULT '',
  origin_id            TEXT,
  attempt_id           TEXT,
  link_token           TEXT,
  hosted_url           TEXT,
  public_token         TEXT,
  status               TEXT NOT NULL DEFAULT 'pending',
  cancel_requested     INTEGER NOT NULL DEFAULT 0,
  result_connection_id INTEGER,
  last_exit_code       TEXT,
  last_exit_at         TEXT,
  error_code           TEXT,
  error_message        TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at           TEXT NOT NULL,
  finished_at          TEXT,
  UNIQUE (origin_id, attempt_id)
);

CREATE INDEX IF NOT EXISTS link_sessions_status ON link_sessions (status, environment);

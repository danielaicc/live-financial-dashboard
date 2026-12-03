// Small display preferences saved on the server so they follow you between
// your phone and laptop, e.g. the order and size of Overview widgets.
// Created on first use (like web_sessions), so it needs no migration.

const KEY_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_BYTES = 10_000;

export class UiSettingsError extends Error {}

function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ui_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

export function getUiSetting(db, key) {
  if (!KEY_RE.test(key)) throw new UiSettingsError('Unknown setting.');
  ensureTable(db);
  const row = db.prepare('SELECT value_json FROM ui_settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value_json) : null;
}

/** Saves any JSON value under `key`; null removes it (back to the default). */
export function setUiSetting(db, key, value) {
  if (!KEY_RE.test(key)) throw new UiSettingsError('Unknown setting.');
  ensureTable(db);
  if (value == null) {
    db.prepare('DELETE FROM ui_settings WHERE key = ?').run(key);
    return null;
  }
  const json = JSON.stringify(value);
  if (json.length > MAX_BYTES) throw new UiSettingsError('That setting is too big.');
  db.prepare(
    `INSERT INTO ui_settings (key, value_json) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`
  ).run(key, json);
  return value;
}

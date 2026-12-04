import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

/**
 * Opens (or creates) the SQLite database and applies any new migrations.
 * Pass ':memory:' for a throwaway database in tests.
 */
export function openDatabase(databasePath) {
  const isFile = databasePath !== ':memory:';
  if (isFile) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
  }

  const db = new Database(databasePath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  if (isFile) {
    // The database holds bank access tokens: only this computer's user may read it.
    for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    }
  }

  migrate(db, { backupOf: isFile ? databasePath : null });
  return db;
}

const BACKUPS_TO_KEEP = 5;

/**
 * Saves a full copy of the database next to it, in a "backups" folder, and
 * keeps only the newest few. Manual copies (`{ manual: true }`) use their own
 * name pattern and their own newest-five retention rule so routine automatic
 * backups never push out a copy the user asked for. Returns the copy's path.
 */
export function backupDatabase(db, databasePath, label = 'backup', { manual = false } = {}) {
  const dir = path.join(path.dirname(databasePath), 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = path.basename(databasePath, path.extname(databasePath));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const safe = String(label).replace(/[^\w.-]/g, '_');
  const manualPrefix = `${base}-manual-`;
  const stem = manual
    ? `${manualPrefix}${stamp}${safe && safe !== 'manual' ? `-${safe}` : ''}`
    : `${base}-${stamp}-${safe}`;
  let file = path.join(dir, `${stem}.db`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${stem}-${n}.db`);
  db.prepare('VACUUM INTO ?').run(file);
  fs.chmodSync(file, 0o600);

  const isManualFile = (f) => f.startsWith(manualPrefix) && f.endsWith('.db');
  const isAutoFile = (f) => f.startsWith(`${base}-`) && !f.startsWith(manualPrefix) && f.endsWith('.db');
  const old = fs
    .readdirSync(dir)
    .filter(manual ? isManualFile : isAutoFile)
    .sort()
    .slice(0, -BACKUPS_TO_KEEP);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}

/**
 * Applies migrations in src/db/migrations in filename order, once each.
 * When an existing database is about to change shape (after an update), a
 * backup copy is saved first so the old version can be restored.
 */
export function migrate(db, { backupOf = null } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const applied = new Set(db.prepare('SELECT name FROM schema_migrations').pluck().all());
  const pending = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !applied.has(f))
    .sort();
  if (!pending.length) return;

  if (backupOf && applied.size > 0) {
    const file = backupDatabase(db, backupOf, `before-${pending[0].replace(/\.sql$/, '')}`);
    console.log(`Updating the database for this version. Backup saved first: ${file}`);
  }

  for (const file of pending) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(file);
    })();
  }
}

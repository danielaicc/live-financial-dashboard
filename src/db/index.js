import crypto from 'node:crypto';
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

function parseBackupSortKey(filename) {
  const m = filename.match(/(\d{8}T\d{6})(?:-[^-.\s]+)*?(?:-(\d+))?\.db$/);
  if (!m) return { stamp: filename, seq: 0 };
  return { stamp: m[1], seq: m[2] ? Number.parseInt(m[2], 10) : 1 };
}

function compareBackupNames(a, b) {
  const ka = parseBackupSortKey(a);
  const kb = parseBackupSortKey(b);
  if (ka.stamp !== kb.stamp) return ka.stamp < kb.stamp ? -1 : 1;
  if (ka.seq !== kb.seq) return ka.seq - kb.seq;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Saves a full copy of the database next to it, in a "backups" folder, and
 * keeps only the newest few. Manual copies (`{ manual: true }`) use their own
 * name pattern and their own newest-five retention rule so routine automatic
 * backups never push out a copy the user asked for. Returns the copy's path.
 */
export function backupDatabase(db, databasePath, label = 'backup', { manual = false } = {}) {
  const dir = path.join(path.dirname(databasePath), 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
  }
  const base = path.basename(databasePath, path.extname(databasePath));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const safe = String(label).replace(/[^\w.-]/g, '_');
  const manualPrefix = `${base}-manual-`;
  const stem = manual
    ? `${manualPrefix}${stamp}${safe && safe !== 'manual' ? `-${safe}` : ''}`
    : `${base}-${stamp}-${safe}`;
  let maxSeq = 0;
  for (const existing of fs.readdirSync(dir)) {
    if (existing === `${stem}.db`) {
      if (maxSeq < 1) maxSeq = 1;
    } else if (existing.startsWith(`${stem}-`) && existing.endsWith('.db')) {
      const tail = existing.slice(stem.length + 1, -3);
      if (/^\d+$/.test(tail)) {
        const n = Number.parseInt(tail, 10);
        if (n > maxSeq) maxSeq = n;
      }
    }
  }
  let file = path.join(dir, maxSeq === 0 ? `${stem}.db` : `${stem}-${maxSeq + 1}.db`);
  for (let n = Math.max(2, maxSeq + 2); fs.existsSync(file); n++) file = path.join(dir, `${stem}-${n}.db`);

  // Write to a hidden temp file inside the 0700 backups directory, tighten it to
  // 0600, then atomically rename so the final backup file is private from byte 0.
  const tmpFile = path.join(dir, `.backup.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    db.prepare('VACUUM INTO ?').run(tmpFile);
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpFile, 0o600);
    }
    fs.renameSync(tmpFile, file);
  } catch (err) {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }

  const createdName = path.basename(file);
  const isManualFile = (f) => f.startsWith(manualPrefix) && f.endsWith('.db');
  const isAutoFile = (f) => f.startsWith(`${base}-`) && !f.startsWith(manualPrefix) && f.endsWith('.db');
  const old = fs
    .readdirSync(dir)
    .filter(manual ? isManualFile : isAutoFile)
    .sort(compareBackupNames)
    .slice(0, -BACKUPS_TO_KEEP);
  for (const f of old) {
    if (f === createdName) continue;
    fs.rmSync(path.join(dir, f), { force: true });
  }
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

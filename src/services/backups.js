/**
 * Encrypted backup download, inspection, listing, and safe restore without
 * losing bank connections (Issue #6, PR-12; architecture.md D1, D5, D7, D9, D11, D12).
 *
 * Security boundary (D6 / Invariant I3):
 * - Never imports anything from the settings store.
 * - Downloaded backups contain ONLY the SQLite database snapshot (never
 *   the settings file, .env, Plaid secrets, or password hashes — D1).
 * - Transient session/OAuth/link-token rows are stripped from downloaded copies
 *   and always replaced from the live database on restore (D5).
 * - Registers flat `app.get` / `app.post` handlers only (D12) with
 *   `Cache-Control: no-store`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { readMoveSetup } from './moveSetup.js';
import { migrate } from '../db/index.js';
import { compareVersions } from '../updates.js';
import {
  BACKUP_MAGIC,
  SQLITE_MAGIC,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  MAX_BACKUP_BYTES,
  BackupError,
  encryptEnvelope,
  encryptPortableSnapshot,
  exportPortableSnapshot,
  decryptBackupEnvelope,
  inspectPortableSnapshot,
  restorePortableSnapshot,
  createBackupRoutes,
} from './backupPortable.js';

export {
  BACKUP_MAGIC,
  SQLITE_MAGIC,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  MAX_BACKUP_BYTES,
  BackupError,
  createBackupRoutes,
};

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/migrations');

function knownMigrationNames() {
  return new Set(
    fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
  );
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function ensureAuthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS web_sessions (
      token_hash  TEXT PRIMARY KEY,
      expires_at  INTEGER NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id   TEXT PRIMARY KEY,
      info_json TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash      TEXT PRIMARY KEY,
      client_id      TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      redirect_uri   TEXT NOT NULL,
      scopes         TEXT NOT NULL DEFAULT '',
      resource       TEXT,
      expires_at     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      token_hash  TEXT PRIMARY KEY,
      kind        TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      client_id   TEXT NOT NULL,
      scopes      TEXT NOT NULL DEFAULT '',
      resource    TEXT,
      expires_at  INTEGER NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(dir, 0o700);
  }
}

function removeFileQuiet(filePath) {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.rmSync(filePath + suffix, { force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
  }
}

/**
 * Encrypts a SQLite database buffer into the `PFDBKP01` format using scrypt
 * (`N=32768, r=8, p=1, maxmem=64 MiB`) + AES-256-GCM with the magic, length,
 * and header JSON authenticated as AAD.
 */
export async function encryptBackupBuffer(sqliteBytes, passphrase, { appVersion = null, createdAt, mode = null } = {}) {
  return encryptEnvelope(sqliteBytes, passphrase, {
    format: 'pfd-backup-v1',
    appVersion,
    createdAt,
    mode,
  });
}

/**
 * Decrypts a `PFDBKP01` backup buffer (`pfd-backup-v1` SQLite or
 * `pfd-backup-json-v2` portable JSON) or recognizes a raw SQLite `.db` buffer.
 * Throws `BackupError` with a plain-English message on bad format or wrong passphrase.
 */
export async function decryptBackupBuffer(rawBuf, passphrase = '') {
  const result = await decryptBackupEnvelope(rawBuf, passphrase);
  if (result.kind === 'portable') {
    return {
      encrypted: result.encrypted,
      kind: 'portable',
      snapshot: result.snapshot,
      header: result.header,
    };
  }
  return {
    encrypted: result.encrypted,
    sqliteBytes: result.sqliteBytes,
    header: result.header,
  };
}

/**
 * Validates a backup SQLite file read-only (integrity check, required tables,
 * version check) and returns a safe summary for previewing before restore.
 */
export function inspectSqliteBackupFile(
  sqlitePath,
  { currentVersion = null, currentMode = null, liveConnections = [], encrypted = false, header = null, fallbackCreatedAt = null } = {}
) {
  let db;
  try {
    db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    const integrity = db.pragma('integrity_check');
    const isOk =
      Array.isArray(integrity) &&
      integrity.length === 1 &&
      String(integrity[0]?.integrity_check || '').toLowerCase() === 'ok';
    if (!isOk) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This backup file is damaged and cannot be restored.');
    }

    for (const reqTable of ['schema_migrations', 'connections', 'accounts', 'transactions']) {
      if (!tableExists(db, reqTable)) {
        throw new BackupError('INVALID_BACKUP', 400, 'This file is not a valid dashboard backup.');
      }
    }

    // Refuse a backup made by a newer version (either header appVersion or unknown migrations).
    if (header?.appVersion && currentVersion && compareVersions(header.appVersion, currentVersion) > 0) {
      throw new BackupError(
        'NEWER_VERSION',
        409,
        `This backup was made by dashboard version ${header.appVersion}, which is newer than this version (${currentVersion}). Update the dashboard before restoring it.`
      );
    }
    const known = knownMigrationNames();
    const applied = db.prepare('SELECT name FROM schema_migrations').pluck().all();
    for (const mig of applied) {
      if (!known.has(mig)) {
        throw new BackupError(
          'NEWER_VERSION',
          409,
          'This backup was made by a newer version of the dashboard. Update the dashboard before restoring it.'
        );
      }
    }

    const accountsCount = db.prepare('SELECT COUNT(*) FROM accounts').pluck().get();
    const transactionsCount = db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
    const connectionsCount = db.prepare('SELECT COUNT(*) FROM connections').pluck().get();
    const manualEntriesCount = tableExists(db, 'manual_entries')
      ? db.prepare('SELECT COUNT(*) FROM manual_entries').pluck().get()
      : 0;
    const range = db.prepare('SELECT MIN(date) AS firstDate, MAX(date) AS lastDate FROM transactions').get() || {};

    let createdAt = header?.createdAt || fallbackCreatedAt || null;
    if (!createdAt) {
      const latest = db
        .prepare(
          `SELECT MAX(ts) AS ts FROM (
             SELECT MAX(updated_at) AS ts FROM transactions
             UNION ALL SELECT MAX(updated_at) AS ts FROM accounts
             UNION ALL SELECT MAX(applied_at) AS ts FROM schema_migrations
           )`
        )
        .pluck()
        .get();
      if (latest) createdAt = latest.includes('T') ? latest : `${latest.replace(' ', 'T')}Z`;
    }

    const backupConns = db.prepare('SELECT provider, environment, provider_item_id FROM connections').all();
    const backupKeys = new Set(backupConns.map((c) => `${c.provider}\0${c.provider_item_id}`));
    const preserved = liveConnections.filter(
      (c) => !backupKeys.has(`${c.provider}\0${c.provider_item_id}`)
    );

    let backupMode = header?.mode === 'real' || header?.mode === 'sandbox' ? header.mode : null;
    if (!backupMode && backupConns.length > 0) {
      const envs = new Set(backupConns.map((c) => c.environment));
      if (envs.has('sandbox') && !envs.has('production')) backupMode = 'sandbox';
      else if (envs.has('production') && !envs.has('sandbox')) backupMode = 'real';
    }
    const modeMismatch = Boolean(backupMode && currentMode && backupMode !== currentMode);

    return {
      encrypted: Boolean(encrypted),
      appVersion: header?.appVersion || null,
      createdAt,
      backupMode,
      currentMode: currentMode || null,
      modeMismatch,
      accountsCount,
      transactionsCount,
      connectionsCount,
      manualEntriesCount,
      firstDate: range.firstDate || null,
      lastDate: range.lastDate || null,
      preservedConnectionsCount: preserved.length,
      preservedConnectionNames: preserved.map((c) => c.institution_name || 'Connected bank'),
    };
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError('CORRUPT_BACKUP', 400, 'This backup file could not be read or is damaged.');
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Builds a clean SQLite snapshot buffer from `db` via `VACUUM INTO`, stripping
 * transient web sessions, AI-app tokens/codes, and link tokens from the snapshot
 * copy (never touching the live database).
 */
export function createCleanSnapshotBytes(liveDb, tempDir) {
  ensurePrivateDir(tempDir);
  const tmpFile = path.join(tempDir, `.download.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    liveDb.prepare('VACUUM INTO ?').run(tmpFile);
    if (process.platform !== 'win32') fs.chmodSync(tmpFile, 0o600);

    const snapDb = new Database(tmpFile);
    try {
      snapDb.pragma('journal_mode = DELETE');
      if (tableExists(snapDb, 'web_sessions')) snapDb.prepare('DELETE FROM web_sessions').run();
      if (tableExists(snapDb, 'mcp_oauth_tokens')) snapDb.prepare('DELETE FROM mcp_oauth_tokens').run();
      if (tableExists(snapDb, 'mcp_oauth_codes')) snapDb.prepare('DELETE FROM mcp_oauth_codes').run();
      if (tableExists(snapDb, 'link_sessions')) {
        snapDb
          .prepare(
            `UPDATE link_sessions
                SET status = CASE WHEN status IN ('pending', 'exchanging') THEN 'expired' ELSE status END,
                    finished_at = CASE WHEN status IN ('pending', 'exchanging') THEN COALESCE(finished_at, datetime('now')) ELSE finished_at END,
                    link_token = NULL,
                    hosted_url = NULL,
                    public_token = NULL`
          )
          .run();
      }
      snapDb.exec('VACUUM');
    } finally {
      snapDb.close();
    }

    return fs.readFileSync(tmpFile);
  } finally {
    removeFileQuiet(tmpFile);
  }
}

/**
 * Prepares a staged restored SQLite database file ready to swap in:
 * 1. Writes decrypted bytes & runs pending migrations.
 * 2. Closes unfinished backup `link_sessions` as `expired` and clears all
 *    link/hosted/public tokens without asking Plaid.
 * 3. Keeps every connection that exists in `liveDb` now but not in the backup
 *    (re-inserted with empty `transactions_cursor` so it re-syncs cleanly).
 * 4. Replaces `web_sessions`, `mcp_oauth_clients`, `mcp_oauth_tokens`, and
 *    clears `mcp_oauth_codes` from `liveDb` so who is signed in comes strictly
 *    from now, never from the backup.
 * 5. Checkpoints WAL and closes cleanly.
 */
export function prepareRestoredStagingDb({
  sqliteBytes,
  stagingPath,
  liveDb,
  passwordChangedAt = null,
  nowMs = Date.now(),
}) {
  ensurePrivateDir(path.dirname(stagingPath));
  fs.writeFileSync(stagingPath, sqliteBytes, { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(stagingPath, 0o600);

  const stagingDb = new Database(stagingPath);
  try {
    stagingDb.pragma('journal_mode = WAL');
    stagingDb.pragma('foreign_keys = ON');
    stagingDb.pragma('busy_timeout = 5000');

    migrate(stagingDb, { backupOf: null });
    ensureAuthTables(stagingDb);

    // 1. Link sessions inside the backup: close unfinished ones (both pending and
    //    exchanging) as expired and wipe all link tokens/public tokens without
    //    contacting Plaid.
    if (tableExists(stagingDb, 'link_sessions')) {
      stagingDb
        .prepare(
          `UPDATE link_sessions
              SET status = CASE WHEN status IN ('pending', 'exchanging') THEN 'expired' ELSE status END,
                  finished_at = CASE WHEN status IN ('pending', 'exchanging') THEN COALESCE(finished_at, datetime('now')) ELSE finished_at END,
                  link_token = NULL,
                  hosted_url = NULL,
                  public_token = NULL`
        )
        .run();
    }

    // 2. Keep every connection that exists now in liveDb but NOT in the backup,
    //    with an empty sync cursor so it re-syncs cleanly.
    const liveConns = tableExists(liveDb, 'connections')
      ? liveDb.prepare('SELECT * FROM connections ORDER BY id ASC').all()
      : [];
    const backupConns = stagingDb
      .prepare('SELECT provider, provider_item_id FROM connections')
      .all();
    const backupKeys = new Set(
      backupConns.map((c) => `${c.provider}\0${c.provider_item_id}`)
    );

    const insertConn = stagingDb.prepare(
      `INSERT INTO connections
         (provider, environment, provider_item_id, access_token, institution_id, institution_name, nickname,
          sync_cursor, last_synced_at, status, last_error_code, last_error_message,
          created_at, liabilities_status, liabilities_error, liabilities_updated_at, plaid_client, investments_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)`
    );

    let preservedConnectionsCount = 0;
    stagingDb.transaction(() => {
      for (const c of liveConns) {
        const key = `${c.provider}\0${c.provider_item_id}`;
        if (backupKeys.has(key)) continue;
        insertConn.run(
          c.provider,
          c.environment,
          c.provider_item_id,
          c.access_token,
          c.institution_id ?? null,
          c.institution_name ?? null,
          c.nickname ?? null,
          c.status || 'active',
          c.created_at || new Date(nowMs).toISOString().replace('T', ' ').slice(0, 19),
          c.liabilities_status ?? null,
          c.liabilities_error ?? null,
          c.liabilities_updated_at ?? null,
          c.plaid_client ?? null,
          c.investments_status ?? null
        );
        backupKeys.add(key);
        preservedConnectionsCount += 1;
      }

      // 3. Who is signed in comes from NOW (liveDb), never from the backup (D5).
      stagingDb.prepare('DELETE FROM web_sessions').run();
      stagingDb.prepare('DELETE FROM mcp_oauth_tokens').run();
      stagingDb.prepare('DELETE FROM mcp_oauth_codes').run();
      stagingDb.prepare('DELETE FROM mcp_oauth_clients').run();

      const nowSec = Math.floor(nowMs / 1000);
      const minCreated = Number.isInteger(passwordChangedAt) ? passwordChangedAt : null;

      if (tableExists(liveDb, 'web_sessions')) {
        const rows = minCreated !== null
          ? liveDb
              .prepare(
                "SELECT token_hash, expires_at, created_at FROM web_sessions WHERE expires_at > ? AND CAST(strftime('%s', created_at) AS INTEGER) >= ?"
              )
              .all(nowSec, minCreated)
          : liveDb
              .prepare('SELECT token_hash, expires_at, created_at FROM web_sessions WHERE expires_at > ?')
              .all(nowSec);
        const insSess = stagingDb.prepare(
          'INSERT INTO web_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)'
        );
        for (const r of rows) insSess.run(r.token_hash, r.expires_at, r.created_at);
      }

      if (tableExists(liveDb, 'mcp_oauth_clients')) {
        const clients = liveDb
          .prepare('SELECT client_id, info_json, created_at FROM mcp_oauth_clients')
          .all();
        const insClient = stagingDb.prepare(
          'INSERT INTO mcp_oauth_clients (client_id, info_json, created_at) VALUES (?, ?, ?)'
        );
        for (const c of clients) insClient.run(c.client_id, c.info_json, c.created_at);
      }

      if (tableExists(liveDb, 'mcp_oauth_tokens')) {
        const tokens = minCreated !== null
          ? liveDb
              .prepare(
                "SELECT token_hash, kind, client_id, scopes, resource, expires_at, created_at FROM mcp_oauth_tokens WHERE expires_at > ? AND CAST(strftime('%s', created_at) AS INTEGER) >= ?"
              )
              .all(nowSec, minCreated)
          : liveDb
              .prepare(
                'SELECT token_hash, kind, client_id, scopes, resource, expires_at, created_at FROM mcp_oauth_tokens WHERE expires_at > ?'
              )
              .all(nowSec);
        const insTok = stagingDb.prepare(
          'INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, scopes, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        for (const t of tokens) {
          insTok.run(t.token_hash, t.kind, t.client_id, t.scopes, t.resource, t.expires_at, t.created_at);
        }
      }
    })();

    const accountsCount = stagingDb.prepare('SELECT COUNT(*) FROM accounts').pluck().get();
    const transactionsCount = stagingDb.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
    const connectionsCount = stagingDb.prepare('SELECT COUNT(*) FROM connections').pluck().get();
    const prodCountsByClient = stagingDb
      .prepare(
        `SELECT plaid_client, COUNT(*) AS cnt
           FROM connections
          WHERE provider = 'plaid' AND environment = 'production' AND plaid_client IS NOT NULL
          GROUP BY plaid_client`
      )
      .all();

    stagingDb.pragma('wal_checkpoint(TRUNCATE)');
    return {
      accountsCount,
      transactionsCount,
      connectionsCount,
      preservedConnectionsCount,
      prodCountsByClient,
    };
  } finally {
    try {
      stagingDb.close();
    } catch {
      // Ignore.
    }
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.rmSync(stagingPath + suffix, { force: true });
      } catch {
        // Ignore.
      }
    }
  }
}

/** Validates a local backup filename inside `data/backups/` (strict basename, `.db` only). */
export function resolveLocalBackupPath(databasePath, filename) {
  if (typeof filename !== 'string' || !filename.trim()) {
    throw new BackupError('INVALID_FILENAME', 400, 'Choose a backup file to restore.');
  }
  const clean = filename.trim();
  if (
    clean !== path.basename(clean) ||
    clean.includes('/') ||
    clean.includes('\\') ||
    clean.includes('..') ||
    clean.startsWith('.') ||
    !clean.endsWith('.db')
  ) {
    throw new BackupError('INVALID_FILENAME', 400, 'Invalid backup filename.');
  }
  const base = path.basename(databasePath, path.extname(databasePath));
  if (!clean.startsWith(`${base}-`)) {
    throw new BackupError('BACKUP_NOT_FOUND', 404, 'That backup copy was not found.');
  }
  const dir = path.join(path.dirname(databasePath), 'backups');
  const full = path.join(dir, clean);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    throw new BackupError('BACKUP_NOT_FOUND', 404, 'That backup copy was not found.');
  }
  return full;
}

/** Lists local backup `.db` files in `data/backups/` for the active database (newest first). */
export function listLocalBackups(databasePath) {
  if (!databasePath || databasePath === ':memory:') return [];
  const dir = path.join(path.dirname(databasePath), 'backups');
  if (!fs.existsSync(dir)) return [];
  const base = path.basename(databasePath, path.extname(databasePath));
  const prefix = `${base}-`;
  const manualPrefix = `${base}-manual-`;

  const items = [];
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith('.') || !name.startsWith(prefix) || !name.endsWith('.db')) continue;
    const full = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const isManual = name.startsWith(manualPrefix);
    items.push({
      filename: name,
      kind: isManual ? 'manual' : 'automatic',
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
    });
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.filename < b.filename ? 1 : -1));
  return items.map(({ mtimeMs, ...rest }) => rest);
}

/**
 * Secret-free backups service wired by `src/runtime.js`.
 */
export function createBackupsService({
  getActiveDbInfo,
  getCurrentVersion,
  executeRestore,
  getMoveSetup = null,
  planSetup = () => null,
  waitForIdle,
  isRemoteRequest,
  isRecentSignIn,
  now = () => Date.now(),
}) {
  function requireStepUpIfRemote(req) {
    if (isRemoteRequest?.(req) && !isRecentSignIn?.(req)) {
      throw new BackupError('REAUTH_REQUIRED', 403, 'Please enter your password again to continue.');
    }
  }

  function decodeIncomingSource(body = {}, databasePath) {
    if (typeof body?.localFilename === 'string' && body.localFilename.trim()) {
      const fullPath = resolveLocalBackupPath(databasePath, body.localFilename);
      const stat = fs.statSync(fullPath);
      if (stat.size > MAX_BACKUP_BYTES) {
        throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to restore here.');
      }
      return {
        rawBuf: fs.readFileSync(fullPath),
        fallbackCreatedAt: stat.mtime.toISOString(),
      };
    }
    if (typeof body?.dataBase64 === 'string' && body.dataBase64.trim()) {
      const clean = body.dataBase64.trim();
      // Reject oversized base64 before decoding.
      if (clean.length > Math.ceil((MAX_BACKUP_BYTES * 4) / 3) + 16) {
        throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to restore here.');
      }
      const rawBuf = Buffer.from(clean, 'base64');
      return { rawBuf, fallbackCreatedAt: null };
    }
    throw new BackupError('NO_BACKUP_PROVIDED', 400, 'Choose a backup file to inspect or restore.');
  }

  function list() {
    const info = getActiveDbInfo();
    return {
      ok: true,
      mode: info.mode,
      canBackup: Boolean(info.databasePath && info.databasePath !== ':memory:'),
      portableOnly: false,
      supportsPortable: true,
      canMove: typeof getMoveSetup === 'function',
      backups: listLocalBackups(info.databasePath),
    };
  }

  async function download(req, body = {}) {
    requireStepUpIfRemote(req);
    await waitForIdle?.();
    const info = getActiveDbInfo();
    if (!info.db || !info.databasePath || info.databasePath === ':memory:') {
      throw new BackupError('IN_MEMORY_DB', 400, 'Cannot download a backup of an in-memory database.');
    }
    const moving = body?.includeSetup === true && typeof getMoveSetup === 'function';
    const wantPortable = moving || body?.format === 'portable';
    const wantUnencrypted = body?.unencrypted === true;
    if (wantPortable && wantUnencrypted) {
      throw new BackupError(
        'PORTABLE_MUST_BE_ENCRYPTED',
        400,
        'Portable backups must be encrypted with a passphrase of at least 12 characters.'
      );
    }
    if (wantUnencrypted && body?.acknowledgedWarning !== true) {
      throw new BackupError(
        'WARNING_NOT_ACKNOWLEDGED',
        400,
        'Confirm that you understand an unencrypted backup holds your bank access tokens before downloading.'
      );
    }
    if (!wantUnencrypted) {
      const cleanPass = typeof body?.passphrase === 'string' ? body.passphrase.trim() : '';
      if (cleanPass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
        throw new BackupError(
          'INVALID_PASSPHRASE',
          400,
          `Choose a passphrase of at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
        );
      }
    }

    const createdAt = new Date(now()).toISOString();
    const dateStamp = createdAt.slice(0, 10);
    const namePrefix = info.mode === 'sandbox' ? 'finance-practice-backup' : 'finance-backup';

    if (wantPortable) {
      const version = getCurrentVersion();
      const snapshot = exportPortableSnapshot(info.db, {
        appVersion: version,
        mode: info.mode,
        createdAt,
      });
      if (moving) snapshot.setup = await getMoveSetup();
      const encryptedBytes = await encryptPortableSnapshot(snapshot, body.passphrase, {
        appVersion: version,
        createdAt,
        mode: info.mode,
      });
      return {
        bytes: encryptedBytes,
        filename: moving ? `finance-move-${dateStamp}.pfdbak` : `${namePrefix}-portable-${dateStamp}.pfdbak`,
        encrypted: true,
        format: 'portable',
      };
    }

    const tempDir = path.join(path.dirname(info.databasePath), 'backups');
    const sqliteBytes = createCleanSnapshotBytes(info.db, tempDir);

    if (wantUnencrypted) {
      return {
        bytes: sqliteBytes,
        filename: `${namePrefix}-${dateStamp}.db`,
        encrypted: false,
      };
    }

    const encryptedBytes = await encryptBackupBuffer(sqliteBytes, body.passphrase, {
      appVersion: getCurrentVersion(),
      createdAt,
      mode: info.mode,
    });
    return {
      bytes: encryptedBytes,
      filename: `${namePrefix}-${dateStamp}.pfdbak`,
      encrypted: true,
    };
  }

  async function readLiveConnectionsSafe() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await waitForIdle?.();
      const live = getActiveDbInfo();
      if (!live.db) return { mode: live.mode, connections: [] };
      try {
        const connections = tableExists(live.db, 'connections')
          ? live.db.prepare('SELECT provider, environment, provider_item_id, institution_name FROM connections').all()
          : [];
        return { mode: live.mode, connections };
      } catch (err) {
        if (attempt < 2 && /not open/i.test(String(err?.message || ''))) {
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        throw err;
      }
    }
    return { mode: getActiveDbInfo().mode, connections: [] };
  }

  function materializePortableToSqliteBytes(snapshot, tempDir) {
    ensurePrivateDir(tempDir);
    const tmpPath = path.join(tempDir, `.portable.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      const tmpDb = new Database(tmpPath);
      try {
        tmpDb.pragma('foreign_keys = ON');
        migrate(tmpDb, { backupOf: null });
        restorePortableSnapshot(tmpDb, snapshot, { nowMs: now(), preserveLiveConnections: false });
        tmpDb.pragma('journal_mode = DELETE');
        tmpDb.exec('VACUUM');
      } finally {
        tmpDb.close();
      }
      if (process.platform !== 'win32') fs.chmodSync(tmpPath, 0o600);
      return fs.readFileSync(tmpPath);
    } finally {
      removeFileQuiet(tmpPath);
    }
  }

  async function inspect(req, body = {}) {
    const info = getActiveDbInfo();
    if (!info.db || !info.databasePath || info.databasePath === ':memory:') {
      throw new BackupError('IN_MEMORY_DB', 400, 'Cannot inspect a backup for an in-memory database.');
    }
    const { rawBuf, fallbackCreatedAt } = decodeIncomingSource(body, info.databasePath);
    const dec = await decryptBackupEnvelope(rawBuf, body?.passphrase);

    if (dec.kind === 'portable') {
      const { mode: liveMode, connections: liveConnections } = await readLiveConnectionsSafe();
      const preview = inspectPortableSnapshot(dec.snapshot, {
        currentVersion: getCurrentVersion(),
        currentMode: liveMode,
        knownMigrations: knownMigrationNames(),
        liveConnections,
        encrypted: dec.encrypted,
        header: dec.header,
        fallbackCreatedAt,
      });
      preview.setup = planSetup(readMoveSetup(dec.snapshot.setup));
      return { ok: true, preview };
    }

    const tempDir = path.join(path.dirname(info.databasePath), 'backups');
    ensurePrivateDir(tempDir);
    const tmpFile = path.join(tempDir, `.inspect.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmpFile, dec.sqliteBytes, { mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(tmpFile, 0o600);
      // Read the currently active open DB *after* awaiting decryption so a concurrent restore never causes a closed-DB 500.
      const { mode: liveMode, connections: liveConnections } = await readLiveConnectionsSafe();
      const preview = inspectSqliteBackupFile(tmpFile, {
        currentVersion: getCurrentVersion(),
        currentMode: liveMode,
        liveConnections,
        encrypted: dec.encrypted,
        header: dec.header,
        fallbackCreatedAt,
      });
      return { ok: true, preview };
    } finally {
      removeFileQuiet(tmpFile);
    }
  }

  async function restore(req, body = {}) {
    requireStepUpIfRemote(req);
    if (body?.confirm !== true) {
      throw new BackupError('CONFIRM_REQUIRED', 400, 'Confirm the restore before replacing your data.');
    }
    const info = getActiveDbInfo();
    if (!info.db || !info.databasePath || info.databasePath === ':memory:') {
      throw new BackupError('IN_MEMORY_DB', 400, 'Cannot restore into an in-memory database.');
    }
    const { rawBuf, fallbackCreatedAt } = decodeIncomingSource(body, info.databasePath);
    const dec = await decryptBackupEnvelope(rawBuf, body?.passphrase);

    const tempDir = path.join(path.dirname(info.databasePath), 'backups');
    const setup = dec.kind === 'portable' ? readMoveSetup(dec.snapshot.setup) : null;
    let preview;
    let sqliteBytes;

    if (dec.kind === 'portable') {
      const liveNow = getActiveDbInfo();
      preview = inspectPortableSnapshot(dec.snapshot, {
        currentVersion: getCurrentVersion(),
        currentMode: liveNow.mode,
        knownMigrations: knownMigrationNames(),
        liveConnections: [],
        encrypted: dec.encrypted,
        header: dec.header,
        fallbackCreatedAt,
      });
    } else {
      sqliteBytes = dec.sqliteBytes;
      // Validate read-only (integrity + version + mode check) BEFORE entering the serialized runtime lock.
      ensurePrivateDir(tempDir);
      const checkFile = path.join(tempDir, `.check.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      try {
        fs.writeFileSync(checkFile, sqliteBytes, { mode: 0o600 });
        if (process.platform !== 'win32') fs.chmodSync(checkFile, 0o600);
        const liveNow = getActiveDbInfo();
        preview = inspectSqliteBackupFile(checkFile, {
          currentVersion: getCurrentVersion(),
          currentMode: liveNow.mode,
          liveConnections: [],
          encrypted: dec.encrypted,
          header: dec.header,
          fallbackCreatedAt,
        });
      } finally {
        removeFileQuiet(checkFile);
      }
    }

    if (preview.modeMismatch && body?.confirmModeMismatch !== true) {
      const fromLabel = preview.backupMode === 'sandbox' ? 'practice mode (Sandbox)' : 'real-bank mode';
      const toLabel = preview.currentMode === 'sandbox' ? 'practice mode (Sandbox)' : 'real-bank mode';
      throw new BackupError(
        'MODE_MISMATCH',
        409,
        `This backup was taken in ${fromLabel}, but you are currently in ${toLabel}. Confirm that you want to replace this mode's data.`
      );
    }

    if (dec.kind === 'portable') {
      sqliteBytes = materializePortableToSqliteBytes(dec.snapshot, tempDir);
    }

    const result = await executeRestore({ sqliteBytes, setup });
    return {
      ok: true,
      mode: result.mode,
      safetyBackupFilename: result.safetyBackupFilename ?? null,
      restored: result.restored ?? null,
      setup: result.setup ?? null,
    };
  }

  return { list, download, inspect, restore };
}

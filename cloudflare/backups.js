/**
 * Cloudflare Workers (`FinanceDashboardDO`) portable encrypted backup service.
 *
 * Runtime boundary: zero `better-sqlite3` and zero `node:fs` imports.
 * Security boundary (D1/D5/D6/D9):
 * - Exports and restores `pfd-backup-json-v2` only (refuses unencrypted downloads
 *   and refuses raw/v1 SQLite file uploads with a plain-English migration hint).
 * - Preserves live `web_sessions`, `mcp_oauth_*`, `mcp_api_token_usage`,
 *   `schema_migrations`, `_cf_settings`, and any live bank connections added
 *   after the backup was taken.
 * - Guards download/restore with D9 step-up re-auth and checks
 *   `checkReloadAllowedForLinkSessions` before restoring.
 */
import {
  BackupError,
  MAX_BACKUP_BYTES,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  decryptBackupEnvelope,
  encryptPortableSnapshot,
  exportPortableSnapshot,
  inspectPortableSnapshot,
  restorePortableSnapshot,
} from '../src/services/backupPortable.js';
import { checkReloadAllowedForLinkSessions } from '../src/services/linkSessions.js';

const SQLITE_FORMAT_ERROR =
  'This backup uses the local SQLite file format. Re-download it from your computer with the Cloudflare/cross-platform portable format option checked, or run `npm run backup:portable`.';

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function readLiveConnections(db) {
  if (!tableExists(db, 'connections')) return [];
  return db
    .prepare('SELECT provider, environment, provider_item_id, institution_name FROM connections')
    .all();
}

function decodeBase64Source(body = {}) {
  if (typeof body?.localFilename === 'string' && body.localFilename.trim()) {
    throw new BackupError(
      'LOCAL_BACKUPS_UNAVAILABLE',
      400,
      'Local server backup copies are not available on Cloudflare Workers. Upload a portable encrypted .pfdbak file instead.'
    );
  }
  if (typeof body?.dataBase64 === 'string' && body.dataBase64.trim()) {
    const clean = body.dataBase64.trim();
    if (clean.length > Math.ceil((MAX_BACKUP_BYTES * 4) / 3) + 16) {
      throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to restore here.');
    }
    return Buffer.from(clean, 'base64');
  }
  throw new BackupError('NO_BACKUP_PROVIDED', 400, 'Choose a backup file to inspect or restore.');
}

export function createCfBackupsService({
  db,
  getMode,
  getCurrentVersion,
  knownMigrations,
  getLinkGuardConfig,
  afterRestore,
  isRemoteRequest,
  isRecentSignIn,
  now = () => Date.now(),
}) {
  function requireStepUpIfRemote(req) {
    if (isRemoteRequest?.(req) && !isRecentSignIn?.(req)) {
      throw new BackupError('REAUTH_REQUIRED', 403, 'Please enter your password again to continue.');
    }
  }

  function assertLinkIdle() {
    if (typeof getLinkGuardConfig !== 'function') return;
    const cfg = getLinkGuardConfig();
    if (!cfg) return;
    checkReloadAllowedForLinkSessions(db, cfg, cfg, { restoringBackup: true });
  }

  function list() {
    return {
      ok: true,
      mode: getMode(),
      canBackup: true,
      portableOnly: true,
      supportsPortable: true,
      backups: [],
    };
  }

  async function download(req, body = {}) {
    requireStepUpIfRemote(req);
    if (body?.unencrypted === true) {
      throw new BackupError(
        'PORTABLE_MUST_BE_ENCRYPTED',
        400,
        'Portable backups must be encrypted with a passphrase of at least 12 characters.'
      );
    }
    const cleanPass = typeof body?.passphrase === 'string' ? body.passphrase.trim() : '';
    if (cleanPass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
      throw new BackupError(
        'INVALID_PASSPHRASE',
        400,
        `Choose a passphrase of at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
      );
    }

    const mode = getMode();
    const version = getCurrentVersion();
    const createdAt = new Date(now()).toISOString();
    const dateStamp = createdAt.slice(0, 10);
    const namePrefix = mode === 'sandbox' ? 'finance-practice-backup' : 'finance-backup';

    const snapshot = exportPortableSnapshot(db, {
      appVersion: version,
      mode,
      createdAt,
    });
    const bytes = await encryptPortableSnapshot(snapshot, cleanPass, {
      appVersion: version,
      createdAt,
      mode,
    });
    return {
      bytes,
      filename: `${namePrefix}-${dateStamp}.pfdbak`,
      encrypted: true,
      format: 'portable',
    };
  }

  async function inspect(req, body = {}) {
    const rawBuf = decodeBase64Source(body);
    const dec = await decryptBackupEnvelope(rawBuf, body?.passphrase);
    if (dec.kind !== 'portable') {
      throw new BackupError('PORTABLE_FORMAT_REQUIRED', 400, SQLITE_FORMAT_ERROR);
    }
    const preview = inspectPortableSnapshot(dec.snapshot, {
      currentVersion: getCurrentVersion(),
      currentMode: getMode(),
      knownMigrations,
      liveConnections: readLiveConnections(db),
      encrypted: dec.encrypted,
      header: dec.header,
    });
    return { ok: true, preview };
  }

  async function restore(req, body = {}) {
    requireStepUpIfRemote(req);
    if (body?.confirm !== true) {
      throw new BackupError('CONFIRM_REQUIRED', 400, 'Confirm the restore before replacing your data.');
    }
    assertLinkIdle();

    const rawBuf = decodeBase64Source(body);
    const dec = await decryptBackupEnvelope(rawBuf, body?.passphrase);
    if (dec.kind !== 'portable') {
      throw new BackupError('PORTABLE_FORMAT_REQUIRED', 400, SQLITE_FORMAT_ERROR);
    }

    const currentMode = getMode();
    const preview = inspectPortableSnapshot(dec.snapshot, {
      currentVersion: getCurrentVersion(),
      currentMode,
      knownMigrations,
      liveConnections: readLiveConnections(db),
      encrypted: dec.encrypted,
      header: dec.header,
    });

    if (preview.modeMismatch && body?.confirmModeMismatch !== true) {
      const fromLabel = preview.backupMode === 'sandbox' ? 'practice mode (Sandbox)' : 'real-bank mode';
      const toLabel = preview.currentMode === 'sandbox' ? 'practice mode (Sandbox)' : 'real-bank mode';
      throw new BackupError(
        'MODE_MISMATCH',
        409,
        `This backup was taken in ${fromLabel}, but you are currently in ${toLabel}. Confirm that you want to replace this mode's data.`
      );
    }

    // Re-check link guard right before mutating storage (after async scrypt decrypt).
    assertLinkIdle();

    const result = restorePortableSnapshot(db, dec.snapshot, {
      nowMs: now(),
      preserveLiveConnections: true,
    });
    await afterRestore?.(result);

    return {
      ok: true,
      mode: getMode(),
      safetyBackupFilename: null,
      restored: {
        accountsCount: result.accountsCount,
        transactionsCount: result.transactionsCount,
        connectionsCount: result.connectionsCount,
        preservedConnectionsCount: result.preservedConnectionsCount,
      },
    };
  }

  return { list, download, inspect, restore };
}

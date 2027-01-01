/**
 * Cloudflare Workers (`FinanceDashboardDO`) portable encrypted backup service.
 *
 * Runtime boundary: zero `better-sqlite3` and zero `node:fs` imports.
 * Security boundary (D1/D5/D6/D9):
 * - Exports and restores `pfd-backup-json-v2` only (refuses unencrypted downloads
 *   and refuses raw/v1 SQLite file uploads with a plain-English migration hint).
 * - Preserves live `web_sessions`, `mcp_oauth_*`, `mcp_api_token_usage`,
 *   `schema_migrations`, `cf_settings`, and any live bank connections added
 *   after the backup was taken.
 * - Guards download/restore with D9 step-up re-auth and checks
 *   `checkReloadAllowedForLinkSessions` before restoring.
 */
import {
  BackupError,
  MAX_BACKUP_BYTES,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  decodePortablePayload,
  decryptBackupEnvelope,
  encodePortablePayload,
  encryptPortableSnapshot,
  exportPortableSnapshot,
  inspectPortableSnapshot,
  restorePortableSnapshot,
} from '../src/services/backupPortable.js';
import { readMoveSetup } from '../src/services/moveSetup.js';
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

function decodeBase64Checked(clean, emptyCode = 'NO_BACKUP_PROVIDED') {
  if (typeof clean !== 'string' || !clean.trim()) {
    throw new BackupError(emptyCode, 400, 'Choose a backup file to inspect or restore.');
  }
  const trimmed = clean.trim();
  if (trimmed.length > Math.ceil((MAX_BACKUP_BYTES * 4) / 3) + 16) {
    throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to restore here.');
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.byteLength > MAX_BACKUP_BYTES) {
    throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to restore here.');
  }
  return buf;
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
    return decodeBase64Checked(body.dataBase64);
  }
  throw new BackupError('NO_BACKUP_PROVIDED', 400, 'Choose a backup file to inspect or restore.');
}

async function resolveIncomingPortable(body = {}) {
  if (typeof body?.portableGzipBase64 === 'string' && body.portableGzipBase64.trim()) {
    const gzipBuf = decodeBase64Checked(body.portableGzipBase64);
    const snapshot = await decodePortablePayload(gzipBuf);
    return {
      snapshot,
      encrypted: body?.encrypted !== false,
      header: {
        appVersion: snapshot.appVersion || null,
        createdAt: snapshot.createdAt || null,
        mode: snapshot.mode === 'real' || snapshot.mode === 'sandbox' ? snapshot.mode : null,
      },
    };
  }
  const rawBuf = decodeBase64Source(body);
  const dec = await decryptBackupEnvelope(rawBuf, body?.passphrase);
  if (dec.kind !== 'portable') {
    throw new BackupError('PORTABLE_FORMAT_REQUIRED', 400, SQLITE_FORMAT_ERROR);
  }
  return {
    snapshot: dec.snapshot,
    encrypted: dec.encrypted,
    header: dec.header,
  };
}

export function createCfBackupsService({
  db,
  getMode,
  getCurrentVersion,
  knownMigrations,
  getLinkGuardConfig,
  afterRestore,
  getMoveSetup = null,
  planSetup = () => null,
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
      canMove: typeof getMoveSetup === 'function',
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

    const mode = getMode();
    const version = getCurrentVersion();
    const createdAt = new Date(now()).toISOString();
    const dateStamp = createdAt.slice(0, 10);
    const moving = body?.includeSetup === true && typeof getMoveSetup === 'function';
    const namePrefix = moving ? 'finance-move' : mode === 'sandbox' ? 'finance-practice-backup' : 'finance-backup';

    // Free-plan fast path: return gzipped portable payload for browser-side WebCrypto PBKDF2-SHA256 + AES-GCM.
    if (body?.clientEncrypt === true) {
      const snapshot = exportPortableSnapshot(db, {
        appVersion: version,
        mode,
        createdAt,
      });
      if (moving) snapshot.setup = getMoveSetup();
      const bytes = await encodePortablePayload(snapshot);
      return {
        bytes,
        filename: `${namePrefix}-${dateStamp}.pfdbak`,
        clientEncrypt: true,
        encrypted: false,
        format: 'portable',
        appVersion: version,
        createdAt,
        mode,
      };
    }

    const cleanPass = typeof body?.passphrase === 'string' ? body.passphrase.trim() : '';
    if (cleanPass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
      throw new BackupError(
        'INVALID_PASSPHRASE',
        400,
        `Choose a passphrase of at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
      );
    }

    const snapshot = exportPortableSnapshot(db, {
      appVersion: version,
      mode,
      createdAt,
    });
    if (moving) snapshot.setup = getMoveSetup();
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
    const { snapshot, encrypted, header } = await resolveIncomingPortable(body);
    const preview = inspectPortableSnapshot(snapshot, {
      currentVersion: getCurrentVersion(),
      currentMode: getMode(),
      knownMigrations,
      liveConnections: readLiveConnections(db),
      encrypted,
      header,
    });
    preview.setup = planSetup(readMoveSetup(snapshot.setup));
    return { ok: true, preview };
  }

  async function restore(req, body = {}) {
    requireStepUpIfRemote(req);
    if (body?.confirm !== true) {
      throw new BackupError('CONFIRM_REQUIRED', 400, 'Confirm the restore before replacing your data.');
    }
    assertLinkIdle();

    const { snapshot, encrypted, header } = await resolveIncomingPortable(body);

    const setup = readMoveSetup(snapshot.setup);

    const currentMode = getMode();
    const preview = inspectPortableSnapshot(snapshot, {
      currentVersion: getCurrentVersion(),
      currentMode,
      knownMigrations,
      liveConnections: readLiveConnections(db),
      encrypted,
      header,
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

    // Re-check link guard right before mutating storage (after async decrypt/decompress).
    assertLinkIdle();

    const setupPlan = planSetup(setup);
    const result = restorePortableSnapshot(db, snapshot, {
      nowMs: now(),
      preserveLiveConnections: true,
    });
    await afterRestore?.(result, setup);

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
      setup: setupPlan,
    };
  }

  return { list, download, inspect, restore };
}

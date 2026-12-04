/**
 * Diagnostics summary and plain-text support bundle (Issue #6, PR-11; D6, D12).
 *
 * Security rule: built strictly from an allow-list of safe fields.
 * Never includes secrets, passwords, access/public/link tokens, hosted Link
 * URLs, free-text bank error messages, bank or account names, amounts,
 * file paths under the user's name, or addresses of the user's devices.
 *
 * Import boundary (D6 rule 1 / Invariant I3): this module never reads the
 * app settings file or imports anything under `src/settings/`. The runtime
 * hands in only narrow, secret-free metadata and the database handle.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,40}$/;
const SAFE_NODE_VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z._-]{1,32})?$/;
const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const VALID_MODES = new Set(['real', 'sandbox']);
const VALID_ENVS = new Set(['production', 'sandbox']);
const VALID_SOURCES = new Set(['environment', 'app']);
const VALID_LINK_MODES = new Set(['auto', 'hosted', 'embedded']);
const VALID_PLANS = new Set(['trial', 'paid']);
const VALID_CLOUD_HOSTS = new Set(['Render', 'Railway', 'Fly.io']);
const VALID_SYNC_RESULTS = new Set(['ok', 'error', 'running', 'never']);

const PLATFORM_LABELS = Object.freeze({
  darwin: 'macOS',
  win32: 'Windows',
  linux: 'Linux',
});

const LOCATION_LABELS = Object.freeze({
  in_memory: 'In-memory (temporary, not saved to disk)',
  cloud_synced_folder: 'Cloud-synced folder',
  shared_folder: 'Shared or system folder (outside personal user folder)',
  temp_folder: 'Temporary folder',
  app_data_folder: 'Default app data folder',
  home_folder: 'Personal user folder (custom location)',
  custom_folder: 'Custom folder (outside app folder)',
});

const CLOUD_SYNC_PROVIDERS = new Set(['OneDrive', 'iCloud Drive', 'Dropbox', 'Google Drive']);

function pickEnum(value, allowed, fallback) {
  return typeof value === 'string' && allowed.has(value) ? value : fallback;
}

function sanitizeVersion(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return SAFE_VERSION_RE.test(s) ? s : 'unknown';
}

function sanitizeNodeVersion(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return SAFE_NODE_VERSION_RE.test(s) ? s : 'unknown';
}

/**
 * Accepts only structured uppercase error codes (e.g. ITEM_LOGIN_REQUIRED).
 * Free-text bank messages, sentences, paths, URLs, and amounts are dropped.
 */
export function sanitizeErrorCode(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : null;
}

function normalizeTimestamp(value) {
  if (value == null) return null;
  let ms = NaN;
  if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const iso = trimmed.includes('T') ? trimmed : `${trimmed.replace(' ', 'T')}Z`;
    ms = Date.parse(iso);
  }
  if (!Number.isFinite(ms)) return null;
  const formatted = new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return SAFE_ISO_UTC_RE.test(formatted) ? formatted : null;
}

function normalizePathForCheck(p, isWin) {
  const s = String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return isWin ? s.toLowerCase() : s;
}

function isInsideDir(target, dir) {
  if (!target || !dir) return false;
  return target === dir || target.startsWith(`${dir}/`);
}

function detectCloudSyncProvider(targetPath, { isWin, env = {} }) {
  const norm = normalizePathForCheck(targetPath, isWin);
  const rawNorm = String(targetPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const allSegments = rawNorm.split('/').filter(Boolean);

  // Skip the OS username segment so a user account named after a sync service
  // does not trigger a false positive.
  let segments = allSegments;
  if (isWin && allSegments.length >= 3 && /^[a-z]:$/i.test(allSegments[0]) && /^users$/i.test(allSegments[1])) {
    segments = allSegments.slice(3);
  } else if (!isWin && allSegments.length >= 2 && /^(?:Users|home)$/i.test(allSegments[0])) {
    segments = allSegments.slice(2);
  }

  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const val = env[key];
    if (val && isInsideDir(norm, normalizePathForCheck(val, isWin))) {
      return 'OneDrive';
    }
  }
  if (segments.some((seg) => /^onedrive(?:\s*-\s*.+)?$/i.test(seg))) {
    return 'OneDrive';
  }
  if (
    /\/library\/mobile documents(?:\/|$)/i.test(rawNorm) ||
    segments.some((seg) => /^(?:com~apple~clouddocs|icloud\s*drive)$/i.test(seg))
  ) {
    return 'iCloud Drive';
  }
  if (segments.some((seg) => /^dropbox(?:\s*\(.*\))?$/i.test(seg))) {
    return 'Dropbox';
  }
  if (
    /\/cloudstorage\/googledrive-/i.test(rawNorm) ||
    segments.some((seg) => /^(?:google\s*drive|my\s*drive|googledrive-.+)$/i.test(seg))
  ) {
    return 'Google Drive';
  }
  return null;
}

/**
 * Classifies where the SQLite database lives into a generic, path-free kind
 * and plain-language label. Never returns any part of the file path or user name.
 */
export function classifyDatabaseLocation(
  databasePath,
  {
    rootDir = process.cwd(),
    platform = process.platform,
    env = process.env,
    homeDir = os.homedir(),
    tmpDir = os.tmpdir(),
    hasCustomDatabasePath = false,
  } = {}
) {
  const customPath = Boolean(hasCustomDatabasePath);
  if (!databasePath || databasePath === ':memory:') {
    return {
      locationKind: 'in_memory',
      locationLabel: LOCATION_LABELS.in_memory,
      customPath,
    };
  }

  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const rawStr = String(databasePath);
  const targetDir = pathMod.dirname(rawStr);
  const normDir = normalizePathForCheck(targetDir, isWin);
  const normHome = homeDir ? normalizePathForCheck(homeDir, isWin) : '';
  const normTmp = tmpDir ? normalizePathForCheck(tmpDir, isWin) : '';
  const defaultDataDir = rootDir ? normalizePathForCheck(pathMod.join(rootDir, 'data'), isWin) : '';

  const cloudProvider = detectCloudSyncProvider(targetDir, { isWin, env });
  if (cloudProvider && CLOUD_SYNC_PROVIDERS.has(cloudProvider)) {
    return {
      locationKind: 'cloud_synced_folder',
      locationLabel: `${LOCATION_LABELS.cloud_synced_folder} (${cloudProvider})`,
      customPath,
    };
  }

  const isTemp =
    (normTmp && isInsideDir(normDir, normTmp)) ||
    (!isWin && (normDir === '/tmp' || normDir.startsWith('/tmp/') || normDir.startsWith('/private/tmp/'))) ||
    (isWin && /^[a-z]:\/(?:windows\/)?temp(?:\/|$)/.test(normDir));
  if (isTemp) {
    return {
      locationKind: 'temp_folder',
      locationLabel: LOCATION_LABELS.temp_folder,
      customPath,
    };
  }

  if (isWin) {
    const isUncShare = /^\\\\[^\\]+\\[^\\]+/.test(rawStr) || /^\/\/[^/]+\/[^/]+/.test(rawStr);
    const isKnownShared =
      isUncShare ||
      /^[a-z]:\/[^/]*$/.test(normDir) ||
      /^[a-z]:\/users\/public(?:\/|$)/.test(normDir) ||
      /^[a-z]:\/programdata(?:\/|$)/.test(normDir);
    const outsideHome = Boolean(normHome && /^[a-z]:\//.test(normDir) && !isInsideDir(normDir, normHome));
    if (isKnownShared || (outsideHome && !isInsideDir(normDir, defaultDataDir))) {
      return {
        locationKind: 'shared_folder',
        locationLabel: LOCATION_LABELS.shared_folder,
        customPath,
      };
    }
  } else if (/^\/Users\/Shared(?:\/|$)/i.test(rawStr.replace(/\\/g, '/'))) {
    return {
      locationKind: 'shared_folder',
      locationLabel: LOCATION_LABELS.shared_folder,
      customPath,
    };
  }

  if (defaultDataDir && isInsideDir(normDir, defaultDataDir)) {
    return {
      locationKind: 'app_data_folder',
      locationLabel: LOCATION_LABELS.app_data_folder,
      customPath,
    };
  }

  if (normHome && isInsideDir(normDir, normHome)) {
    return {
      locationKind: 'home_folder',
      locationLabel: LOCATION_LABELS.home_folder,
      customPath,
    };
  }

  return {
    locationKind: 'custom_folder',
    locationLabel: LOCATION_LABELS.custom_folder,
    customPath,
  };
}

/** Detects whether the process appears to be running inside a Docker container. */
export function detectInDocker({ env = process.env, existsSync = fs.existsSync } = {}) {
  if (/^(1|true|yes)$/i.test(String(env.DOCKER || '').trim())) return true;
  if (String(env.CONTAINER || '').trim().toLowerCase() === 'docker') return true;
  try {
    return Boolean(existsSync('/.dockerenv'));
  } catch {
    return false;
  }
}

function tableExists(db, name) {
  if (!db) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

/**
 * Reads ONLY aggregate connection counts and sanitized sync metadata from SQLite.
 * Never reads access tokens, bank/account names, amounts, or free-text errors.
 */
export function readDatabaseDiagnostics(db, environment) {
  const envName = pickEnum(environment, VALID_ENVS, 'production');
  const connections = { total: 0, active: 0, needsReauth: 0, error: 0 };
  const sync = { lastSyncAt: null, lastSyncResult: 'never', lastErrorCode: null };

  if (!db || !tableExists(db, 'connections')) {
    return { connections, sync };
  }

  const statusRows = db
    .prepare('SELECT status, COUNT(*) AS count FROM connections WHERE environment = ? GROUP BY status')
    .all(envName);

  for (const row of statusRows) {
    const count = Number.isInteger(row.count) && row.count >= 0 ? row.count : 0;
    connections.total += count;
    if (row.status === 'active') connections.active += count;
    else if (row.status === 'needs_reauth') connections.needsReauth += count;
    else if (row.status === 'error') connections.error += count;
  }

  if (tableExists(db, 'sync_runs')) {
    const latestRun = db
      .prepare(
        `SELECT sr.status, sr.started_at, sr.finished_at, sr.error_code
         FROM sync_runs sr
         JOIN connections c ON c.id = sr.connection_id
         WHERE c.environment = ?
         ORDER BY sr.id DESC
         LIMIT 1`
      )
      .get(envName);

    if (latestRun) {
      sync.lastSyncAt = normalizeTimestamp(latestRun.finished_at || latestRun.started_at);
      sync.lastSyncResult = pickEnum(latestRun.status, VALID_SYNC_RESULTS, 'error');
      sync.lastErrorCode = sanitizeErrorCode(latestRun.error_code);
    }

    if (!sync.lastErrorCode) {
      const latestErr = db
        .prepare(
          `SELECT sr.error_code
           FROM sync_runs sr
           JOIN connections c ON c.id = sr.connection_id
           WHERE c.environment = ?
             AND sr.error_code IS NOT NULL
             AND sr.error_code != ''
           ORDER BY sr.id DESC
           LIMIT 1`
        )
        .get(envName);
      if (latestErr) {
        sync.lastErrorCode = sanitizeErrorCode(latestErr.error_code);
      }
    }
  }

  if (!sync.lastErrorCode) {
    const connErr = db
      .prepare(
        `SELECT last_error_code
         FROM connections
         WHERE environment = ?
           AND last_error_code IS NOT NULL
           AND last_error_code != ''
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(envName);
    if (connErr) {
      sync.lastErrorCode = sanitizeErrorCode(connErr.last_error_code);
    }
  }

  if (!sync.lastSyncAt) {
    const lastConnSync = db
      .prepare(
        `SELECT last_synced_at
         FROM connections
         WHERE environment = ?
           AND last_synced_at IS NOT NULL
           AND last_synced_at != ''
         ORDER BY last_synced_at DESC
         LIMIT 1`
      )
      .get(envName);
    if (lastConnSync) {
      sync.lastSyncAt = normalizeTimestamp(lastConnSync.last_synced_at);
    }
  }

  return { connections, sync };
}

/**
 * Formats an allow-listed diagnostics snapshot as human-readable plain text
 * suitable for copying or downloading before sharing for support.
 */
export function formatSupportBundle(diag) {
  const yesNo = (v) => (v ? 'yes' : 'no');
  const sourceLabel = (v) => (v === 'environment' ? 'environment' : 'app');
  const runDetail = diag.runtime.cloudHost
    ? `${diag.runtime.cloudHost}${diag.runtime.inDocker ? ' (Docker)' : ''}`
    : diag.runtime.inDocker
      ? 'Docker'
      : 'Node';

  const lines = [
    'Personal Finance Dashboard — Support Bundle',
    'Safe to share: excludes secrets, passwords, tokens, bank/account names, amounts, paths, and device addresses.',
    '',
    `Generated: ${diag.generatedAt}`,
    `Version: ${diag.version}`,
    '',
    'Runtime',
    `  How it is run: ${runDetail}`,
    `  Platform: ${diag.runtime.platform}`,
    `  Node: ${diag.runtime.nodeVersion}`,
    '',
    'Database',
    `  Location kind: ${diag.database.locationLabel} (${diag.database.locationKind})`,
    `  Custom database path set: ${yesNo(diag.database.customPath)}`,
    '',
    'Mode & Plaid',
    `  Mode: ${diag.mode}`,
    `  Plaid environment: ${diag.environment}`,
    `  Plaid active: ${yesNo(diag.plaidEnabled)}`,
    `  Link mode: ${diag.linkMode}`,
    `  Plan: ${diag.plan ?? 'not set'}`,
    '',
    'Settings sources',
    `  Plaid: ${sourceLabel(diag.sources.plaid)}`,
    `  Password: ${sourceLabel(diag.sources.password)}`,
    `  Public web address: ${sourceLabel(diag.sources.publicUrl)}`,
    `  OAuth redirect address: ${sourceLabel(diag.sources.redirectUri)}`,
    `  How Plaid opens: ${sourceLabel(diag.sources.linkMode)}`,
    '',
    'Saved keys & access (yes/no only)',
    `  Plaid client ID saved: ${yesNo(diag.keys.clientIdSaved)}`,
    `  Plaid Sandbox key saved: ${yesNo(diag.keys.sandboxSaved)}`,
    `  Plaid Sandbox key verified: ${yesNo(diag.keys.sandboxVerified)}`,
    `  Plaid Production key saved: ${yesNo(diag.keys.productionSaved)}`,
    `  Plaid Production key verified: ${yesNo(diag.keys.productionVerified)}`,
    `  Real banks turned on: ${yesNo(diag.keys.realBanksActive)}`,
    `  Password set: ${yesNo(diag.passwordSet)}`,
    `  Remote access configured: ${yesNo(diag.remoteAccessConfigured)}`,
    `  OAuth redirect configured: ${yesNo(diag.redirectUriConfigured)}`,
    `  AI (MCP) enabled: ${yesNo(diag.mcpEnabled)}`,
    '',
    'Connections (counts only)',
    `  Total: ${diag.connections.total}`,
    `  Active: ${diag.connections.active}`,
    `  Needs login: ${diag.connections.needsReauth}`,
    `  Error: ${diag.connections.error}`,
    '',
    'Last sync',
    `  Time (UTC): ${diag.sync.lastSyncAt ?? 'never'}`,
    `  Result: ${diag.sync.lastSyncResult}`,
    `  Last error code: ${diag.sync.lastErrorCode ?? 'none'}`,
    '',
  ];
  return lines.join('\n');
}

/**
 * Builds the strictly allow-listed diagnostics payload and matching plain-text
 * support bundle. Any extra or unexpected input fields are ignored.
 */
export function buildDiagnostics({
  version,
  nodeVersion = process.version,
  platform = process.platform,
  cloudHost = null,
  inDocker = false,
  database = {},
  mode = 'real',
  environment = 'production',
  plaidEnabled = false,
  linkMode = 'auto',
  plan = null,
  sources = {},
  keys = {},
  passwordSet = false,
  remoteAccessConfigured = false,
  redirectUriConfigured = false,
  mcpEnabled = false,
  db = null,
  now = () => Date.now(),
} = {}) {
  const safeCloudHost = pickEnum(cloudHost, VALID_CLOUD_HOSTS, null);
  const safeInDocker = Boolean(inDocker);
  const host = safeCloudHost ?? (safeInDocker ? 'Docker' : 'Node');

  const safeLocationKind = pickEnum(
    database.locationKind,
    new Set(Object.keys(LOCATION_LABELS)),
    'custom_folder'
  );
  // Only permit the fixed label for the kind, or the fixed cloud-synced provider suffix.
  let safeLocationLabel = LOCATION_LABELS[safeLocationKind];
  if (safeLocationKind === 'cloud_synced_folder' && typeof database.locationLabel === 'string') {
    for (const provider of CLOUD_SYNC_PROVIDERS) {
      if (database.locationLabel === `${LOCATION_LABELS.cloud_synced_folder} (${provider})`) {
        safeLocationLabel = database.locationLabel;
        break;
      }
    }
  }

  const safeEnvironment = pickEnum(environment, VALID_ENVS, 'production');
  const { connections, sync } = readDatabaseDiagnostics(db, safeEnvironment);

  const summary = {
    generatedAt: normalizeTimestamp(now()) ?? '1970-01-01T00:00:00Z',
    version: sanitizeVersion(version),
    runtime: {
      host,
      cloudHost: safeCloudHost,
      inDocker: safeInDocker,
      nodeVersion: sanitizeNodeVersion(nodeVersion),
      platform: PLATFORM_LABELS[platform] ?? 'other',
    },
    database: {
      locationKind: safeLocationKind,
      locationLabel: safeLocationLabel,
      customPath: Boolean(database.customPath),
    },
    mode: pickEnum(mode, VALID_MODES, 'real'),
    environment: safeEnvironment,
    plaidEnabled: Boolean(plaidEnabled),
    linkMode: pickEnum(linkMode, VALID_LINK_MODES, 'auto'),
    plan: pickEnum(plan, VALID_PLANS, null),
    sources: {
      plaid: pickEnum(sources.plaid, VALID_SOURCES, 'app'),
      password: pickEnum(sources.password, VALID_SOURCES, 'app'),
      publicUrl: pickEnum(sources.publicUrl, VALID_SOURCES, 'app'),
      redirectUri: pickEnum(sources.redirectUri, VALID_SOURCES, 'app'),
      linkMode: pickEnum(sources.linkMode, VALID_SOURCES, 'app'),
    },
    keys: {
      clientIdSaved: Boolean(keys.clientIdSaved),
      sandboxSaved: Boolean(keys.sandboxSaved),
      sandboxVerified: Boolean(keys.sandboxVerified),
      productionSaved: Boolean(keys.productionSaved),
      productionVerified: Boolean(keys.productionVerified),
      realBanksActive: Boolean(keys.realBanksActive),
    },
    passwordSet: Boolean(passwordSet),
    remoteAccessConfigured: Boolean(remoteAccessConfigured),
    redirectUriConfigured: Boolean(redirectUriConfigured),
    mcpEnabled: Boolean(mcpEnabled),
    connections,
    sync,
  };

  return {
    ...summary,
    bundleText: formatSupportBundle(summary),
  };
}

/**
 * Creates a narrow, secret-free diagnostics service from sanitized metadata
 * prepared by the runtime.
 */
export function createDiagnosticsService(getInput) {
  if (typeof getInput !== 'function') {
    throw new TypeError('createDiagnosticsService requires a function returning diagnostics metadata.');
  }
  return {
    getDiagnostics() {
      return buildDiagnostics(getInput());
    },
  };
}

/**
 * Registers the optional diagnostics route group (architecture D12: `app.get`
 * only, never mounted on a prefix Router; D6 rule 6: `Cache-Control: no-store`).
 */
export function createDiagnosticsRoutes({ diagnosticsService }) {
  return function registerDiagnosticsRoutes(app) {
    app.get('/api/diagnostics', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(diagnosticsService.getDiagnostics());
    });

    app.get('/api/diagnostics/bundle.txt', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="finance-dashboard-diagnostics.txt"');
      res.send(diagnosticsService.getDiagnostics().bundleText);
    });
  };
}

/**
 * Node.js diagnostics entry point (re-exports pure-JS core from `./core.js`
 * and adds filesystem/OS helpers for local database path classification and
 * Docker detection).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLOUD_SYNC_PROVIDERS, LOCATION_LABELS } from './core.js';

export {
  KNOWN_ERROR_CODES,
  LOCATION_LABELS,
  PLATFORM_LABELS,
  CLOUD_SYNC_PROVIDERS,
  sanitizeErrorCode,
  readDatabaseDiagnostics,
  formatSupportBundle,
  buildDiagnostics,
  createDiagnosticsService,
  createDiagnosticsRoutes,
} from './core.js';

function stripWindowsExtendedPrefix(p) {
  const s = String(p || '');
  if (/^\\\\\?\\UNC\\/i.test(s)) return `\\\\${s.slice(8)}`;
  if (/^\\\\\?\\[a-z]:/i.test(s)) return s.slice(4);
  if (/^\/\/\?\/UNC\//i.test(s)) return `//${s.slice(8)}`;
  if (/^\/\/\?\/[a-z]:/i.test(s)) return s.slice(4);
  return s;
}

function normalizePathForCheck(p, isWin) {
  const stripped = isWin ? stripWindowsExtendedPrefix(p) : String(p || '');
  const s = stripped.replace(/\\/g, '/').replace(/\/+$/, '');
  return isWin ? s.toLowerCase() : s;
}

function isInsideDir(target, dir) {
  if (!target || !dir) return false;
  return target === dir || target.startsWith(`${dir}/`);
}

function detectCloudSyncProvider(targetPath, { isWin, env = {}, normHome = '' }) {
  const norm = normalizePathForCheck(targetPath, isWin);
  const rawStripped = isWin ? stripWindowsExtendedPrefix(targetPath) : String(targetPath || '');
  const rawNorm = rawStripped.replace(/\\/g, '/').replace(/\/+$/, '');

  // Check OneDrive environment variables first.
  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const val = env[key];
    if (val && isInsideDir(norm, normalizePathForCheck(val, isWin))) {
      return 'OneDrive';
    }
  }

  // Strip the user's home-directory prefix (or standard /Users/<name>,
  // /home/<name>, C:/Users/<name> prefix) so a user account named after a sync
  // service (e.g. /srv/dropbox/app/data) never triggers a false positive.
  let segments;
  if (normHome && isInsideDir(norm, normHome)) {
    const rel = rawNorm.slice(normHome.length).replace(/^\/+/, '');
    segments = rel ? rel.split('/').filter(Boolean) : [];
  } else {
    const allSegments = rawNorm.split('/').filter(Boolean);
    if (isWin && allSegments.length >= 3 && /^[a-z]:$/i.test(allSegments[0]) && /^users$/i.test(allSegments[1])) {
      segments = allSegments.slice(3);
    } else if (!isWin && allSegments.length >= 2 && /^(?:Users|home)$/i.test(allSegments[0])) {
      segments = allSegments.slice(2);
    } else {
      segments = allSegments;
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
    segments.some((seg) => /^(?:google\s*drive|googledrive-.+)$/i.test(seg))
  ) {
    return 'Google Drive';
  }
  // Only treat "My Drive" as Google Drive when paired with a Google Drive parent
  // or a Windows Google Drive mount root (e.g. G:\My Drive).
  if (
    isWin &&
    /^[a-z]:\/my drive(?:\/|$)/i.test(rawNorm) &&
    !/^c:\//i.test(rawNorm)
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
    realpathSync = fs.realpathSync,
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
  const rawStr = isWin ? stripWindowsExtendedPrefix(String(databasePath)) : String(databasePath);
  const tryRealpath = (p) => {
    if (!p || platform !== process.platform || typeof realpathSync !== 'function') return p;
    try {
      return realpathSync(p) || p;
    } catch {
      return p;
    }
  };

  // Follow symlinks consistently across targetDir, homeDir, tmpDir, and defaultDataDir
  // (e.g. macOS /var -> /private/var, or a symlink pointing into a cloud-synced folder).
  const targetDir = tryRealpath(pathMod.dirname(rawStr));
  const resolvedHome = homeDir ? tryRealpath(homeDir) : '';
  const resolvedTmp = tmpDir ? tryRealpath(tmpDir) : '';
  const resolvedDefaultData = rootDir ? tryRealpath(pathMod.join(rootDir, 'data')) : '';

  const normDir = normalizePathForCheck(targetDir, isWin);
  const normHome = resolvedHome ? normalizePathForCheck(resolvedHome, isWin) : '';
  const normTmp = resolvedTmp ? normalizePathForCheck(resolvedTmp, isWin) : '';
  const defaultDataDir = resolvedDefaultData ? normalizePathForCheck(resolvedDefaultData, isWin) : '';

  const cloudProvider = detectCloudSyncProvider(targetDir, { isWin, env, normHome });
  if (cloudProvider && CLOUD_SYNC_PROVIDERS.has(cloudProvider)) {
    return {
      locationKind: 'cloud_synced_folder',
      locationLabel: `${LOCATION_LABELS.cloud_synced_folder} (${cloudProvider})`,
      customPath,
    };
  }

  const isTemp =
    (normTmp && normTmp !== normHome && isInsideDir(normDir, normTmp)) ||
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
  // Our image sets PFD_DOCKER; cloud hosts and Podman run it without /.dockerenv.
  if ([env.PFD_DOCKER, env.DOCKER].some((v) => /^(1|true|yes)$/i.test(String(v || '').trim()))) return true;
  if (String(env.CONTAINER || '').trim().toLowerCase() === 'docker') return true;
  try {
    return Boolean(existsSync('/.dockerenv'));
  } catch {
    return false;
  }
}

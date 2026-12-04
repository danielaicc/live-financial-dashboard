// Plain-Node launcher for Personal Finance Dashboard. Works on macOS, Linux
// and Windows without any third-party packages installed yet: checks
// prerequisites, warns about cloud-synced or shared folders, installs
// dependencies on first run, opens a real database to verify SQLite works,
// starts the server under a start lock, waits for /healthz, records the
// process id and per-start instance id in the data folder, and opens the
// browser.
//
// Usage:
//   node src/cli/launch.js                   Start the dashboard (or open it if already running)
//   node src/cli/launch.js --status          Show whether the dashboard is running
//   node src/cli/launch.js --stop            Stop the running dashboard
//   node src/cli/launch.js --autostart-on    Turn on start-at-login (Windows / macOS)
//   node src/cli/launch.js --autostart-off   Turn off start-at-login (Windows / macOS)
//   node src/cli/launch.js --autostart-status Show whether start-at-login is on
//   node src/cli/launch.js --run-service     Run in the foreground for launchd (macOS)
//   node src/cli/launch.js --check-docker    Check whether Docker is installed and running
//   node src/cli/launch.js --no-open         Start without opening a browser tab
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { disableAutostart, enableAutostart, getAutostartStatus, unloadMacService } from './autostart.js';

export const APP_ID = 'personal-finance-dashboard';
export const MIN_NODE_MAJOR = 22;
export const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
const NPM_INSTALL_TIMEOUT_MS = 180_000;
const LOCK_STALE_MS = 15 * 60_000;
const EMPTY_LOCK_STALE_MS = 10_000;
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Random non-secret per-start id returned by /healthz so --stop proves ownership on every OS. */
export function generateInstanceId() {
  return crypto.randomBytes(12).toString('hex');
}

/** Structured failure with one plain-language problem, one concrete action, and optional help pointer. */
export class LaunchError extends Error {
  constructor(code, problem, action, help = null) {
    super(formatFailure(problem, action, help));
    this.name = 'LaunchError';
    this.code = code;
    this.problem = problem;
    this.action = action;
    this.help = help;
  }
}

export function formatFailure(problem, action, help = null) {
  return help ? `Problem: ${problem}\nWhat to do: ${action}\nIf that does not help, ${help}` : `Problem: ${problem}\nWhat to do: ${action}`;
}

/**
 * Reads KEY=VALUE pairs from a `.env` file the way dotenv does: supports an
 * optional `export ` prefix, strips inline `# ...` comments from unquoted
 * values, and preserves `#` inside quotes.
 */
export function parseDotenvFile(envPath, fsImpl = fs) {
  if (!fsImpl.existsSync(envPath)) return {};
  const out = {};
  const text = fsImpl.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/.test(line)) line = line.replace(/^export\s+/, '');
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      const end = value.indexOf(quote, 1);
      value = end !== -1 ? value.slice(1, end) : value.slice(1);
    } else {
      const hash = value.indexOf('#');
      if (hash !== -1) value = value.slice(0, hash);
      value = value.trim();
    }
    out[key] = value;
  }
  return out;
}

/** Resolves port, host, URLs and data folder from env + optional .env. */
export function resolveLaunchPaths({ rootDir = ROOT_DIR, env = process.env, fsImpl = fs, readDotenv = true } = {}) {
  const fromDotenv = readDotenv ? parseDotenvFile(path.join(rootDir, '.env'), fsImpl) : {};
  const merged = { ...fromDotenv, ...env };
  const portFromEnv = env.PORT !== undefined && env.PORT !== '';

  const rawPort = merged.PORT === undefined || merged.PORT === '' ? '3000' : String(merged.PORT).trim();
  const portFixAction = portFromEnv
    ? 'Unset the PORT environment variable (or set it to a number between 1 and 65535) and run Start Dashboard again.'
    : 'Change PORT in your .env file to a number between 1 and 65535 (or remove the PORT line) and run Start Dashboard again.';

  if (!/^\d+$/.test(rawPort)) {
    throw new LaunchError('INVALID_PORT', `The PORT setting ("${rawPort}") is not a valid port number.`, portFixAction);
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LaunchError('INVALID_PORT', `The PORT setting ("${rawPort}") must be a number between 1 and 65535.`, portFixAction);
  }

  const host = (merged.HOST || '127.0.0.1').trim() || '127.0.0.1';
  const probeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const dataDir = merged.DATABASE_PATH
    ? path.dirname(path.resolve(rootDir, merged.DATABASE_PATH))
    : path.join(rootDir, 'data');

  return {
    rootDir,
    port,
    host,
    probeHost,
    browserUrl: `http://localhost:${port}`,
    healthUrl: `http://${probeHost}:${port}/healthz`,
    dataDir,
    pidFile: path.join(dataDir, 'launcher.pid'),
    lockFile: path.join(dataDir, 'launcher.lock'),
    logFile: path.join(dataDir, 'dashboard.log'),
  };
}

/** Checks that Node.js is installed and at least version 22. */
export function checkNodeVersion(version = process.versions.node) {
  if (!version || typeof version !== 'string') {
    throw new LaunchError(
      'NODE_MISSING',
      'Node.js is not installed on this computer.',
      'Download and install Node.js 22 or newer from https://nodejs.org, then run Start Dashboard again.'
    );
  }
  const major = Number.parseInt(version.replace(/^v/i, '').split('.')[0], 10);
  if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
    throw new LaunchError(
      'NODE_TOO_OLD',
      `This computer has Node.js ${version}, but the dashboard needs Node.js ${MIN_NODE_MAJOR} or newer.`,
      `Download and install Node.js ${MIN_NODE_MAJOR} or newer from https://nodejs.org, then run Start Dashboard again.`
    );
  }
  return { version, major };
}

/** Checks whether Docker is installed and its daemon is running. */
export function checkDocker({ run = spawnSync } = {}) {
  const versionRes = run('docker', ['--version'], { stdio: 'pipe', encoding: 'utf8' });
  if (versionRes.error || versionRes.status !== 0) {
    return { installed: false, running: false };
  }
  const infoRes = run('docker', ['info'], { stdio: 'pipe', encoding: 'utf8' });
  if (infoRes.error || infoRes.status !== 0) {
    throw new LaunchError(
      'DOCKER_NOT_RUNNING',
      'Docker is installed, but Docker Desktop is not running.',
      'Open Docker Desktop, wait until it says it is running, and try again.'
    );
  }
  return { installed: true, running: true };
}

/** Confirms the data folder exists (or can be created) and can be written to. */
export function checkDataDirWritable(dataDir, fsImpl = fs) {
  const probe = path.join(dataDir, `.write-check-${process.pid}-${Date.now()}`);
  try {
    fsImpl.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(probe, 'ok', { mode: 0o600 });
    fsImpl.rmSync(probe, { force: true });
  } catch {
    throw new LaunchError(
      'DATA_DIR_NOT_WRITABLE',
      `The dashboard cannot save data in "${dataDir}" because this folder is not writable.`,
      'Move the dashboard folder directly inside your Home folder and run Start Dashboard again.'
    );
  }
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

function detectCloudSyncProvider(targetDir, { isWin, env = {} }) {
  const norm = normalizePathForCheck(targetDir, isWin);
  const rawNorm = String(targetDir || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  const allSegments = rawNorm.split('/').filter(Boolean);
  // Skip the username segment itself (e.g. C:/Users/<name> or /Users/<name> or /home/<name>)
  // so a user account named "Dropbox" or "OneDrive" does not false-positive.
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
 * Checks whether the dashboard folder lives inside a cloud-synced folder
 * (OneDrive, iCloud Drive, Dropbox, Google Drive) or a shared folder such as
 * `C:\`, `C:\Users\Public`, a UNC network share (`\\server\share`), or
 * `/Users/Shared` (architecture D11). Returns non-fatal plain-language
 * warnings explaining the risk and how to move the folder.
 */
export function checkFolderLocationWarnings(
  targetDir,
  { platform = process.platform, env = process.env, homeDir = os.homedir() } = {}
) {
  if (!targetDir) return [];
  const isWin = platform === 'win32';
  const warnings = [];
  const moveHow = isWin
    ? 'Stop the dashboard (Stop Dashboard.bat), open File Explorer, type %USERPROFILE% in the address bar and press Enter, then move this folder directly inside your Home folder (outside OneDrive, Documents, Desktop and Downloads) and run Start Dashboard.bat again.'
    : 'Stop the dashboard (Stop Dashboard.command), open Finder and press Shift + Command + H to open your Home folder, then move this folder directly inside your Home folder (outside iCloud Drive, Documents, Desktop and Downloads) and run Start Dashboard.command again.';

  const cloudProvider = detectCloudSyncProvider(targetDir, { isWin, env });
  if (cloudProvider) {
    warnings.push({
      code: 'CLOUD_SYNCED_FOLDER',
      provider: cloudProvider,
      message:
        `Warning: This folder ("${targetDir}") is inside ${cloudProvider}. ` +
        `Your private financial database would be uploaded to ${cloudProvider} and syncing a live database can corrupt it.\n` +
        `How to move it: ${moveHow}`,
    });
  }

  if (isWin) {
    const rawStr = String(targetDir);
    const normTarget = normalizePathForCheck(targetDir, true);
    const normHome = homeDir ? normalizePathForCheck(homeDir, true) : '';
    const isUncShare = /^\\\\[^\\]+\\[^\\]+/.test(rawStr) || /^\/\/[^/]+\/[^/]+/.test(rawStr);
    const isKnownShared =
      isUncShare ||
      /^[a-z]:\/[^/]*$/.test(normTarget) ||
      /^[a-z]:\/users\/public(?:\/|$)/.test(normTarget) ||
      /^[a-z]:\/programdata(?:\/|$)/.test(normTarget) ||
      /^[a-z]:\/(?:windows\/)?temp(?:\/|$)/.test(normTarget);
    const outsideHome = Boolean(normHome && /^[a-z]:\//.test(normTarget) && !isInsideDir(normTarget, normHome));

    if (isKnownShared || outsideHome) {
      warnings.push({
        code: 'SHARED_FOLDER',
        message:
          `Warning: This folder ("${targetDir}") is in a shared location outside your personal Windows user folder. ` +
          'On Windows, your database and settings inherit this folder\'s permissions, so other accounts on this computer may be able to read them.\n' +
          `How to move it: ${moveHow}`,
      });
    }
  } else if (/^\/Users\/Shared(?:\/|$)/i.test(String(targetDir).replace(/\\/g, '/'))) {
    warnings.push({
      code: 'SHARED_FOLDER',
      message:
        `Warning: This folder ("${targetDir}") is inside /Users/Shared, where other accounts on this Mac can see it.\n` +
        `How to move it: ${moveHow}`,
    });
  }

  return warnings;
}

/** Fetches /healthz and returns the parsed payload if it belongs to this app. */
export async function probeHealthz(healthUrl, { fetchImpl = globalThis.fetch, timeoutMs = 2000 } = {}) {
  try {
    const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = await res.json();
    if (body && body.ok === true && body.app === APP_ID) return body;
    return null;
  } catch {
    return null;
  }
}

/** Tests whether a TCP port can be bound on the given host. */
export function canBindPort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

/** Best-effort lookup of the program listening on `port` (macOS and Linux). */
export function findPortOwner(port, { platform = process.platform, run = spawnSync } = {}) {
  if (platform !== 'darwin' && platform !== 'linux') return null;
  const res = run('lsof', ['+c', '0', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'c'], {
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 3000,
  });
  if (res.error || res.status !== 0) return null;
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    if (line.startsWith('c') && line.length > 1) {
      const name = line.slice(1).replace(/[^\w. -]/g, '').trim();
      if (name) return name;
    }
  }
  return null;
}

/**
 * Checks whether the port is already serving this dashboard, free to use, or
 * occupied by another program.
 */
export async function checkPort({
  port,
  host = '127.0.0.1',
  healthUrl,
  fetchImpl = globalThis.fetch,
  probePort = canBindPort,
  lookupPortOwner = findPortOwner,
}) {
  const health = await probeHealthz(healthUrl, { fetchImpl });
  if (health) return { state: 'ours', health };

  const free = await probePort(port, host);
  if (free) return { state: 'free', health: null };

  const owner = lookupPortOwner(port);
  if (owner) {
    throw new LaunchError(
      'PORT_IN_USE',
      `Port ${port} is already being used by ${owner}.`,
      `Close ${owner} and run Start Dashboard again.`,
      'see Troubleshooting in docs/HOSTING.md.'
    );
  }
  throw new LaunchError(
    'PORT_IN_USE',
    `Port ${port} is already being used by another program on this computer.`,
    'Restart your computer and run Start Dashboard again.',
    'see Troubleshooting in docs/HOSTING.md.'
  );
}

/**
 * Verifies that better-sqlite3's compiled binary actually loads by opening and
 * closing an in-memory SQLite database (importing the package alone does not
 * load the native binding).
 */
export function verifySqliteWorks(rootDir = ROOT_DIR, nodePath = process.execPath) {
  const script =
    "import('better-sqlite3').then(({ default: Database }) => { const db = new Database(':memory:'); db.prepare('SELECT 1').get(); db.close(); process.exit(0); }).catch(() => process.exit(1))";
  const res = spawnSync(nodePath, ['-e', script], {
    cwd: rootDir,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 15_000,
  });
  return !res.error && res.status === 0;
}

function appendToLog(logFile, text, fsImpl = fs) {
  if (!logFile || !text) return;
  try {
    fsImpl.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fsImpl.appendFileSync(logFile, `${text}\n`, { mode: 0o600 });
  } catch {
    // Ignore logging failures.
  }
}

function defaultRunNpmCi(rootDir, { logFile, platform = process.platform, fsImpl = fs } = {}) {
  const npmCmd = platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['ci', '--omit=dev', '--ignore-scripts'], {
    cwd: rootDir,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: NPM_INSTALL_TIMEOUT_MS,
    shell: platform === 'win32',
  });
  const output = `${res.stdout || ''}\n${res.stderr || ''}\n${res.error?.message || ''}`.trim();
  appendToLog(logFile, `[launcher] npm ci --omit=dev --ignore-scripts\n${output}`, fsImpl);
  return {
    ok: !res.error && res.status === 0,
    output,
  };
}

/**
 * Ensures dependencies are installed and the native SQLite library can open a
 * database. Installs with `npm ci --omit=dev --ignore-scripts` if needed.
 */
export function ensureDependencies({
  rootDir = ROOT_DIR,
  logFile,
  fsImpl = fs,
  runNpmCi = () => defaultRunNpmCi(rootDir, { logFile, fsImpl }),
  verifySqlite = () => verifySqliteWorks(rootDir),
  log = console.log,
} = {}) {
  const hasModules =
    fsImpl.existsSync(path.join(rootDir, 'node_modules', 'express')) &&
    fsImpl.existsSync(path.join(rootDir, 'node_modules', 'better-sqlite3'));

  if (hasModules && verifySqlite()) {
    return { installedNow: false };
  }

  const logPath = logFile || path.join(rootDir, 'data', 'dashboard.log');
  log('Installing required files (first run only; this usually takes under a minute)...');
  const install = runNpmCi();
  if (!install.ok) {
    const mentionsSqlite = /better-sqlite3|node-gyp|prebuild-install|sqlite/i.test(install.output || '');
    if (mentionsSqlite) {
      throw new LaunchError(
        'SQLITE_INSTALL_FAILED',
        'The database library (better-sqlite3) failed to install on this computer.',
        `Run Start Dashboard again; if it fails again, share "${logPath}" when asking for help.`,
        'see Troubleshooting in docs/HOSTING.md.'
      );
    }
    throw new LaunchError(
      'DEPENDENCIES_INSTALL_FAILED',
      'The dashboard could not finish installing its required files.',
      'Check your internet connection and run Start Dashboard again.'
    );
  }

  if (!verifySqlite()) {
    throw new LaunchError(
      'SQLITE_INSTALL_FAILED',
      'The database library (better-sqlite3) failed to install on this computer.',
      `Run Start Dashboard again; if it fails again, share "${logPath}" when asking for help.`,
      'see Troubleshooting in docs/HOSTING.md.'
    );
  }

  return { installedNow: true };
}

/** Polls /healthz until the app answers or the timeout elapses. */
export async function waitForHealthz({
  healthUrl,
  logFile,
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  intervalMs = 400,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  isAlive = () => true,
}) {
  const deadline = now() + timeoutMs;
  while (true) {
    const health = await probeHealthz(healthUrl, { fetchImpl, timeoutMs: Math.min(2000, intervalMs * 4) });
    if (health) return health;
    if (!isAlive()) {
      throw new LaunchError(
        'APP_EXITED_EARLY',
        'The dashboard stopped while starting up.',
        `Run Start Dashboard again; if it stops again, share "${logFile}" when asking for help.`,
        'see Troubleshooting in docs/HOSTING.md.'
      );
    }
    if (now() >= deadline) {
      throw new LaunchError(
        'HEALTH_TIMEOUT',
        `The dashboard did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
        `Run Start Dashboard again; if it still does not open, share "${logFile}" when asking for help.`,
        'see Troubleshooting in docs/HOSTING.md.'
      );
    }
    await sleep(intervalMs);
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * One cross-platform proof rule for `--status` and `--stop`: asks `/healthz`
 * on the recorded port and considers the recorded PID proved ONLY when the
 * process is alive and `/healthz` answers with the exact per-start `instance`
 * id recorded in `data/launcher.pid`. Works identically on Windows, macOS,
 * and Linux without OS-specific process inspection tools.
 */
export async function verifyInstanceRecord({
  record,
  paths,
  fetchImpl = globalThis.fetch,
  isAlive = isProcessAlive,
}) {
  const probePort = record?.port ?? paths.port;
  const health = await probeHealthz(`http://${paths.probeHost}:${probePort}/healthz`, { fetchImpl });
  const alive = Boolean(record && isAlive(record.pid));
  const hasInstance = Boolean(record && typeof record.instance === 'string' && record.instance.length > 0);
  const proved = Boolean(alive && hasInstance && health && health.instance === record.instance);
  return { record, alive, probePort, health, proved };
}

export function readPidRecord(pidFile, fsImpl = fs) {
  if (!fsImpl.existsSync(pidFile)) return null;
  try {
    const data = JSON.parse(fsImpl.readFileSync(pidFile, 'utf8'));
    if (data && Number.isInteger(data.pid) && data.pid > 0) return data;
    return null;
  } catch {
    return null;
  }
}

export function writePidRecord(pidFile, record, fsImpl = fs) {
  fsImpl.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  fsImpl.writeFileSync(pidFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

export function removePidRecord(pidFile, fsImpl = fs) {
  try {
    fsImpl.rmSync(pidFile, { force: true });
  } catch {
    // Ignore if already gone.
  }
}

/**
 * Acquires an exclusive start lock in the data folder so two simultaneous
 * double-clicks serialize cleanly instead of racing on `npm ci` or starting two
 * servers. Clears dead-holder locks, locks older (or future-dated) by more
 * than 15 minutes (e.g. reused PID after a reboot or clock rollback), and old
 * empty/unreadable locks atomically.
 */
async function acquireStartLock(
  lockFile,
  {
    fsImpl = fs,
    isAlive = isProcessAlive,
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    log = console.log,
    timeoutMs = 120_000,
  } = {}
) {
  fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = now() + timeoutMs;
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let announcedWait = false;

  while (true) {
    try {
      const fd = fsImpl.openSync(lockFile, 'wx', 0o600);
      fsImpl.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: now() }), 'utf8');
      fsImpl.closeSync(fd);
      return () => {
        try {
          const current = JSON.parse(fsImpl.readFileSync(lockFile, 'utf8'));
          if (current?.token === token) {
            fsImpl.rmSync(lockFile, { force: true });
          }
        } catch {
          // Ignore unlock errors.
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      // Check if the lock holder is dead, the lock is > 15 minutes old (or
      // future-dated after a clock rollback), or an empty/unreadable lock is
      // more than a few seconds old.
      let rawText = null;
      let stale = false;
      try {
        rawText = fsImpl.readFileSync(lockFile, 'utf8');
        const info = JSON.parse(rawText);
        if (Number.isInteger(info?.pid) && typeof info?.startedAt === 'number') {
          stale = !isAlive(info.pid) || Math.abs(now() - info.startedAt) >= LOCK_STALE_MS;
        } else {
          const st = fsImpl.statSync(lockFile);
          stale = Math.abs(now() - st.mtimeMs) >= EMPTY_LOCK_STALE_MS;
        }
      } catch {
        try {
          const st = fsImpl.statSync(lockFile);
          stale = Math.abs(now() - st.mtimeMs) >= EMPTY_LOCK_STALE_MS;
        } catch {
          // Lock vanished while inspecting; retry immediately.
          continue;
        }
      }

      if (stale) {
        const claimed = `${lockFile}.stale.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        let wonTakeover = false;
        try {
          fsImpl.renameSync(lockFile, claimed);
          wonTakeover = true;
        } catch {
          // Another starter already renamed the stale lock away.
        }
        if (wonTakeover) {
          // Confirm the renamed file is the exact stale lock we read (not a fresh live lock).
          let claimedRaw = null;
          try {
            claimedRaw = fsImpl.readFileSync(claimed, 'utf8');
          } catch {
            // Ignore read failure on claimed copy.
          }
          if (claimedRaw !== null && rawText !== null && claimedRaw !== rawText) {
            try {
              if (typeof fsImpl.linkSync === 'function') fsImpl.linkSync(claimed, lockFile);
            } catch {
              // Another lock was already placed.
            }
            try {
              fsImpl.rmSync(claimed, { force: true });
            } catch {
              // Ignore cleanup error.
            }
            await sleep(50);
            continue;
          }
          try {
            fsImpl.rmSync(claimed, { force: true });
          } catch {
            // Ignore cleanup error.
          }
          continue;
        }
        await sleep(50);
        continue;
      }

      if (now() >= deadline) {
        throw new LaunchError(
          'START_LOCK_TIMEOUT',
          'Another Start Dashboard window is still starting up.',
          'Wait for the other window to finish and try again.'
        );
      }
      if (!announcedWait) {
        log('Another Start Dashboard window is starting the dashboard; waiting for it...');
        announcedWait = true;
      }
      await sleep(250);
    }
  }
}

/** Opens a URL in the user's default browser. Never throws on headless machines. */
export function openBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  try {
    let cmd;
    let args;
    if (platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else if (platform === 'win32') {
      cmd = 'cmd';
      args = ['/c', 'start', '', url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawnImpl(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function buildChildEnv(env, instanceId) {
  const base =
    env === process.env
      ? { ...process.env }
      : {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          USERPROFILE: process.env.USERPROFILE,
          APPDATA: process.env.APPDATA,
          LOCALAPPDATA: process.env.LOCALAPPDATA,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          PATHEXT: process.env.PATHEXT,
          COMSPEC: process.env.COMSPEC,
          ...env,
        };
  if (instanceId) base.DASHBOARD_INSTANCE_ID = instanceId;
  return Object.fromEntries(Object.entries(base).filter(([, value]) => value !== undefined));
}

function defaultSpawnServer({ rootDir, logFile, env, instanceId }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logFile, 'a', 0o600);
  const child = spawn(process.execPath, [path.join(rootDir, 'src', 'server.js')], {
    cwd: rootDir,
    env: buildChildEnv(env, instanceId),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  child.unref();
  return child.pid;
}

function collectFolderWarnings(paths, { platform, env, homeDir }) {
  const seen = new Set();
  const out = [];
  for (const dir of [paths.rootDir, paths.dataDir]) {
    for (const w of checkFolderLocationWarnings(dir, { platform, env, homeDir })) {
      if (!seen.has(w.code)) {
        seen.add(w.code);
        out.push(w);
      }
    }
  }
  return out;
}

/** Starts the dashboard (or opens the browser if already running). */
export async function launch({
  rootDir = ROOT_DIR,
  env = process.env,
  readDotenv = env === process.env,
  open = true,
  nodeVersion = process.versions.node,
  platform = process.platform,
  homeDir = os.homedir(),
  fsImpl = fs,
  fetchImpl = globalThis.fetch,
  probePort = canBindPort,
  runNpmCi,
  verifySqlite,
  createInstanceId = generateInstanceId,
  spawnServer = defaultSpawnServer,
  openUrl = openBrowser,
  isAlive = isProcessAlive,
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  intervalMs = 400,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.log,
} = {}) {
  checkNodeVersion(nodeVersion);
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl, readDotenv });

  const warnings = collectFolderWarnings(paths, { platform, env, homeDir });
  for (const w of warnings) log(`\n${w.message}\n`);

  // Fast path: already running before acquiring the start lock.
  const existingHealth = await probeHealthz(paths.healthUrl, { fetchImpl });
  if (existingHealth) {
    log(`Personal Finance Dashboard is already running at ${paths.browserUrl}.`);
    if (open) openUrl(paths.browserUrl);
    return { status: 'already_running', url: paths.browserUrl, health: existingHealth, warnings };
  }

  checkDataDirWritable(paths.dataDir, fsImpl);
  const releaseLock = await acquireStartLock(paths.lockFile, { fsImpl, isAlive, now, sleep, log });
  try {
    // Re-check inside the lock: if a concurrent start just finished, open the browser.
    const portState = await checkPort({
      port: paths.port,
      host: paths.probeHost,
      healthUrl: paths.healthUrl,
      fetchImpl,
      probePort,
    });
    if (portState.state === 'ours') {
      log(`Personal Finance Dashboard is already running at ${paths.browserUrl}.`);
      if (open) openUrl(paths.browserUrl);
      return { status: 'already_running', url: paths.browserUrl, health: portState.health, warnings };
    }

    ensureDependencies({
      rootDir: paths.rootDir,
      logFile: paths.logFile,
      fsImpl,
      runNpmCi: runNpmCi || (() => defaultRunNpmCi(paths.rootDir, { logFile: paths.logFile, fsImpl })),
      verifySqlite: verifySqlite || (() => verifySqliteWorks(paths.rootDir)),
      log,
    });

    log('Starting Personal Finance Dashboard...');
    const instanceId = createInstanceId();
    const pid = spawnServer({ rootDir: paths.rootDir, logFile: paths.logFile, env, instanceId });
    writePidRecord(
      paths.pidFile,
      { pid, port: paths.port, host: paths.host, instance: instanceId, startedAt: new Date(now()).toISOString() },
      fsImpl
    );

    let health;
    try {
      health = await waitForHealthz({
        healthUrl: paths.healthUrl,
        logFile: paths.logFile,
        timeoutMs,
        intervalMs,
        fetchImpl,
        now,
        sleep,
        isAlive: () => isAlive(pid),
      });
    } catch (err) {
      if (!isAlive(pid)) {
        removePidRecord(paths.pidFile, fsImpl);
        if (err instanceof LaunchError && err.code === 'APP_EXITED_EARLY') {
          const live = await probeHealthz(paths.healthUrl, { fetchImpl });
          if (live) {
            log(`Personal Finance Dashboard is already running at ${paths.browserUrl}.`);
            if (open) openUrl(paths.browserUrl);
            return { status: 'already_running', url: paths.browserUrl, health: live, warnings };
          }
        }
      }
      throw err;
    }

    log(`Personal Finance Dashboard ${health.version ?? ''} is running at ${paths.browserUrl}`.replace(/\s+/g, ' '));
    if (open) openUrl(paths.browserUrl);
    return { status: 'started', pid, instance: instanceId, url: paths.browserUrl, health, warnings };
  } finally {
    releaseLock();
  }
}

/** Reports whether the dashboard is currently running. */
export async function status({
  rootDir = ROOT_DIR,
  env = process.env,
  readDotenv = env === process.env,
  fsImpl = fs,
  fetchImpl = globalThis.fetch,
  isAlive = isProcessAlive,
  log = console.log,
} = {}) {
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl, readDotenv });
  const record = readPidRecord(paths.pidFile, fsImpl);
  const { alive, probePort, health, proved } = await verifyInstanceRecord({ record, paths, fetchImpl, isAlive });

  if (record && !alive) {
    removePidRecord(paths.pidFile, fsImpl);
  }

  if (proved) {
    const verPart = health.version ? ` v${health.version}` : '';
    log(`Personal Finance Dashboard${verPart} is running at http://localhost:${probePort} (pid ${record.pid}).`);
    return { running: true, pid: record.pid, port: probePort, health };
  }

  if (health) {
    const verPart = health.version ? ` v${health.version}` : '';
    log(`Personal Finance Dashboard${verPart} is running at http://localhost:${probePort}.`);
    return { running: true, pid: null, port: probePort, health };
  }

  log('Personal Finance Dashboard is not running.');
  return { running: false, pid: null, port: paths.port, health: null };
}

/**
 * Stops the dashboard process recorded in the data folder. Signals a process
 * ONLY when `/healthz` on the recorded port returns the exact per-start
 * `instance` id saved beside its PID. Any other answer (or none): stops
 * nothing, clears the record only if the process is gone, and says what was
 * found.
 */
export async function stop({
  rootDir = ROOT_DIR,
  env = process.env,
  readDotenv = env === process.env,
  platform = process.platform,
  fsImpl = fs,
  fetchImpl = globalThis.fetch,
  isAlive = isProcessAlive,
  killProcess = (pid, sig) => process.kill(pid, sig),
  unloadService = () => unloadMacService(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  timeoutMs = 5000,
  log = console.log,
} = {}) {
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl, readDotenv });
  const record = readPidRecord(paths.pidFile, fsImpl);
  const { alive, probePort, health, proved } = await verifyInstanceRecord({ record, paths, fetchImpl, isAlive });

  if (!record || !alive) {
    if (record) removePidRecord(paths.pidFile, fsImpl);
    if (health?.instance) {
      log(
        `Another copy of Personal Finance Dashboard is running on port ${probePort}, not the one started from this folder. Nothing was stopped. Run Stop Dashboard from that folder.`
      );
      return { stopped: false, reason: 'different_instance' };
    }
    if (health) {
      log(
        `A dashboard is running on port ${probePort}, but it was not started by Start Dashboard. Nothing was stopped. Close the window it was started from, or restart the computer.`
      );
      return { stopped: false, reason: 'not_managed' };
    }
    log('Personal Finance Dashboard is not running.');
    return { stopped: false, reason: 'not_running' };
  }

  if (!proved) {
    if (health?.instance) {
      log(
        `Another copy of Personal Finance Dashboard is running on port ${probePort}, not the one started from this folder. Nothing was stopped. Run Stop Dashboard from that folder.`
      );
      return { stopped: false, reason: 'different_instance' };
    }
    if (health) {
      log(
        `A dashboard is running on port ${probePort}, but it was not started by Start Dashboard. Nothing was stopped. Close the window it was started from, or restart the computer.`
      );
      return { stopped: false, reason: 'not_managed' };
    }
    log(
      `Process ${record.pid} is running, but Personal Finance Dashboard is not answering on port ${probePort} (that process number may now belong to another program). Nothing was stopped. There is nothing to do here; Start Dashboard will work.`
    );
    return { stopped: false, reason: 'unverified' };
  }

  // If this dashboard was started by macOS launchd, boot it out first so
  // launchd stops it cleanly and will not restart it.
  if (record.managedBy === 'launchd' && platform === 'darwin') {
    try {
      unloadService();
    } catch {
      // Fall through to direct signaling if bootout was not needed or already done.
    }
  }

  if (isAlive(record.pid)) {
    try {
      killProcess(record.pid, 'SIGTERM');
    } catch (err) {
      if (err?.code === 'ESRCH') {
        removePidRecord(paths.pidFile, fsImpl);
        log('Personal Finance Dashboard stopped.');
        return { stopped: true, pid: record.pid };
      }
      throw new LaunchError(
        'STOP_FAILED',
        `Could not stop the dashboard process (pid ${record.pid}).`,
        'Close the dashboard from Activity Monitor or Task Manager, then try again.'
      );
    }
  }

  const deadline = now() + timeoutMs;
  while (isAlive(record.pid) && now() < deadline) {
    await sleep(100);
  }
  if (isAlive(record.pid)) {
    try {
      killProcess(record.pid, 'SIGKILL');
    } catch {
      // Ignore if it exited just in time.
    }
    const killDeadline = now() + 2000;
    while (isAlive(record.pid) && now() < killDeadline) {
      await sleep(50);
    }
  }

  if (isAlive(record.pid)) {
    throw new LaunchError(
      'STOP_FAILED',
      `The dashboard process (pid ${record.pid}) did not stop.`,
      'Close the dashboard from Activity Monitor or Task Manager, or restart your computer.'
    );
  }

  removePidRecord(paths.pidFile, fsImpl);
  log('Personal Finance Dashboard stopped.');
  return { stopped: true, pid: record.pid };
}

/**
 * Foreground runner used by the macOS LaunchAgent (`--run-service`). Works
 * without `.env`, shares `data/launcher.pid` with the launcher (marking
 * `managedBy: 'launchd'`), forwards SIGTERM/SIGINT cleanly, and exits `0` on
 * clean stop so `KeepAlive: { SuccessfulExit: false }` restarts only after a
 * crash.
 */
export async function runService({
  rootDir = ROOT_DIR,
  env = process.env,
  readDotenv = env === process.env,
  nodeVersion = process.versions.node,
  nodePath = process.execPath,
  fsImpl = fs,
  fetchImpl = globalThis.fetch,
  runNpmCi,
  verifySqlite,
  createInstanceId = generateInstanceId,
  spawnImpl = spawn,
  now = () => Date.now(),
  log = console.log,
} = {}) {
  checkNodeVersion(nodeVersion);
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl, readDotenv });

  const existing = await probeHealthz(paths.healthUrl, { fetchImpl });
  if (existing) {
    log(`Personal Finance Dashboard is already running at ${paths.browserUrl}.`);
    return { status: 'already_running', exitCode: 0 };
  }

  checkDataDirWritable(paths.dataDir, fsImpl);
  ensureDependencies({
    rootDir: paths.rootDir,
    logFile: paths.logFile,
    fsImpl,
    runNpmCi: runNpmCi || (() => defaultRunNpmCi(paths.rootDir, { logFile: paths.logFile, fsImpl })),
    verifySqlite: verifySqlite || (() => verifySqliteWorks(paths.rootDir)),
    log,
  });

  const instanceId = createInstanceId();
  fsImpl.mkdirSync(path.dirname(paths.logFile), { recursive: true, mode: 0o700 });
  const logFd = fsImpl.openSync(paths.logFile, 'a', 0o600);
  const child = spawnImpl(nodePath, [path.join(paths.rootDir, 'src', 'server.js')], {
    cwd: paths.rootDir,
    env: buildChildEnv(env, instanceId),
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
  });
  fsImpl.closeSync(logFd);

  writePidRecord(
    paths.pidFile,
    {
      pid: child.pid,
      port: paths.port,
      host: paths.host,
      instance: instanceId,
      managedBy: 'launchd',
      servicePid: process.pid,
      startedAt: new Date(now()).toISOString(),
    },
    fsImpl
  );

  let stopping = false;
  const onSignal = () => {
    stopping = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore if child already exited.
    }
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const outcome = await new Promise((resolve) => {
    child.once('error', (err) => resolve({ code: 1, signal: null, error: err }));
    child.once('exit', (code, signal) => resolve({ code, signal, error: null }));
  });

  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);

  const current = readPidRecord(paths.pidFile, fsImpl);
  if (current?.instance === instanceId) {
    removePidRecord(paths.pidFile, fsImpl);
  }

  const cleanStop = stopping || outcome.code === 0 || outcome.signal === 'SIGTERM' || outcome.signal === 'SIGINT';
  return {
    status: cleanStop ? 'stopped' : 'crashed',
    exitCode: cleanStop ? 0 : outcome.code || 1,
    signal: outcome.signal,
    instance: instanceId,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  try {
    if (args.has('--stop')) {
      await stop();
    } else if (args.has('--status')) {
      await status();
    } else if (args.has('--run-service')) {
      const res = await runService();
      process.exitCode = res.exitCode;
    } else if (args.has('--autostart-on')) {
      const paths = resolveLaunchPaths();
      await enableAutostart({
        rootDir: paths.rootDir,
        logFile: paths.logFile,
        stopExisting: async () => {
          await stop({ log: () => {} });
        },
      });
    } else if (args.has('--autostart-off')) {
      disableAutostart();
    } else if (args.has('--autostart-status')) {
      const st = getAutostartStatus();
      if (!st.supported) {
        console.log('Start-at-login through the launcher is available on Windows and macOS. On Linux, see docs/HOSTING.md.');
      } else if (st.enabled) {
        const extra = st.platform === 'darwin' ? (st.loaded ? ' (running in launchd)' : ' (installed, currently stopped)') : '';
        console.log(`Start-at-login is on${extra}.`);
      } else {
        console.log('Start-at-login is off.');
      }
    } else if (args.has('--check-docker')) {
      const res = checkDocker();
      console.log(res.running ? 'Docker is running.' : 'Docker is not installed.');
    } else {
      await launch({ open: !args.has('--no-open') });
    }
  } catch (err) {
    if (err instanceof LaunchError || err?.code === 'AUTOSTART_UNSUPPORTED' || err?.code === 'AUTOSTART_FAILED') {
      console.error(`\n${err.message}\n`);
    } else {
      const fallbackDir = process.env.DATABASE_PATH
        ? path.dirname(path.resolve(ROOT_DIR, process.env.DATABASE_PATH))
        : path.join(ROOT_DIR, 'data');
      const fallbackLog = path.join(fallbackDir, 'dashboard.log');
      appendToLog(fallbackLog, `[launcher] unexpected error: ${err instanceof Error ? err.stack || err.message : String(err)}`);
      console.error(
        `\n${formatFailure(
          'The dashboard could not start because of an unexpected error.',
          `Run Start Dashboard again; if this keeps happening, share "${fallbackLog}" when asking for help.`
        )}\n`
      );
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

// Plain-Node launcher for Personal Finance Dashboard. Works on macOS, Linux
// and Windows without any third-party packages installed yet: checks
// prerequisites, installs dependencies on first run, starts the server, waits
// for /healthz, records the process id in the data folder, and opens the
// browser.
//
// Usage:
//   node src/cli/launch.js           Start the dashboard (or open it if already running)
//   node src/cli/launch.js --status  Show whether the dashboard is running
//   node src/cli/launch.js --stop    Stop the running dashboard
//   node src/cli/launch.js --no-open Start without opening a browser tab
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const APP_ID = 'personal-finance-dashboard';
export const MIN_NODE_MAJOR = 22;
export const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Structured failure with one plain-language problem and one concrete action. */
export class LaunchError extends Error {
  constructor(code, problem, action) {
    super(formatFailure(problem, action));
    this.name = 'LaunchError';
    this.code = code;
    this.problem = problem;
    this.action = action;
  }
}

export function formatFailure(problem, action) {
  return `Problem: ${problem}\nWhat to do: ${action}`;
}

/** Reads simple KEY=VALUE pairs from a .env file without requiring dotenv. */
export function parseDotenvFile(envPath, fsImpl = fs) {
  if (!fsImpl.existsSync(envPath)) return {};
  const out = {};
  const text = fsImpl.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** Resolves port, host, URLs and data folder from env + optional .env. */
export function resolveLaunchPaths({ rootDir = ROOT_DIR, env = process.env, fsImpl = fs } = {}) {
  const merged = { ...parseDotenvFile(path.join(rootDir, '.env'), fsImpl), ...env };
  const port = Number(merged.PORT || 3000);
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
      'Move the dashboard folder inside your personal Home or Documents folder and run Start Dashboard again.'
    );
  }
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

/**
 * Checks whether the port is already serving this dashboard, free to use, or
 * occupied by another program.
 */
export async function checkPort({ port, host = '127.0.0.1', healthUrl, fetchImpl = globalThis.fetch, probePort = canBindPort }) {
  const health = await probeHealthz(healthUrl, { fetchImpl });
  if (health) return { state: 'ours', health };

  const free = await probePort(port, host);
  if (free) return { state: 'free', health: null };

  throw new LaunchError(
    'PORT_IN_USE',
    `Port ${port} is already being used by another program on this computer.`,
    `Close the other program using port ${port}, or set PORT=${port + 1} in a .env file in this folder and try again.`
  );
}

function defaultVerifySqlite(rootDir, nodePath = process.execPath) {
  const res = spawnSync(nodePath, ['-e', "import('better-sqlite3').then(() => process.exit(0)).catch(() => process.exit(1))"], {
    cwd: rootDir,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  return !res.error && res.status === 0;
}

function defaultRunNpmCi(rootDir, platform = process.platform) {
  const npmCmd = platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, ['ci', '--omit=dev'], {
    cwd: rootDir,
    stdio: 'pipe',
    encoding: 'utf8',
    shell: platform === 'win32',
  });
  return {
    ok: !res.error && res.status === 0,
    output: `${res.stdout || ''}\n${res.stderr || ''}\n${res.error?.message || ''}`,
  };
}

/**
 * Ensures dependencies are installed and the native SQLite library loads.
 * Installs with `npm ci --omit=dev` if node_modules is missing or incomplete.
 */
export function ensureDependencies({
  rootDir = ROOT_DIR,
  fsImpl = fs,
  runNpmCi = () => defaultRunNpmCi(rootDir),
  verifySqlite = () => defaultVerifySqlite(rootDir),
  log = console.log,
} = {}) {
  const hasModules =
    fsImpl.existsSync(path.join(rootDir, 'node_modules', 'express')) &&
    fsImpl.existsSync(path.join(rootDir, 'node_modules', 'better-sqlite3'));

  if (hasModules && verifySqlite()) {
    return { installedNow: false };
  }

  log('Installing required files (first run only; this usually takes under a minute)...');
  const install = runNpmCi();
  if (!install.ok) {
    const mentionsSqlite = /better-sqlite3|node-gyp|prebuild-install|sqlite/i.test(install.output || '');
    if (mentionsSqlite) {
      throw new LaunchError(
        'SQLITE_INSTALL_FAILED',
        'The database library (better-sqlite3) failed to install on this computer.',
        'Install the official Node.js 22 LTS installer from https://nodejs.org, check your internet connection, and run Start Dashboard again.'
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
      'Install the official Node.js 22 LTS installer from https://nodejs.org, delete the node_modules folder, and run Start Dashboard again.'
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
        `Open "${logFile}" to see what went wrong, fix the issue, and run Start Dashboard again.`
      );
    }
    if (now() >= deadline) {
      throw new LaunchError(
        'HEALTH_TIMEOUT',
        `The dashboard did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
        `Open "${logFile}" to see what held it up, then run Start Dashboard again.`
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
    const child = spawnImpl(cmd, args, { stdio: 'ignore', detached: true });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function defaultSpawnServer({ rootDir, logFile, env }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const logFd = fs.openSync(logFile, 'a', 0o600);
  const child = spawn(process.execPath, [path.join(rootDir, 'src', 'server.js')], {
    cwd: rootDir,
    env: env === process.env ? process.env : { ...process.env, ...env },
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  child.unref();
  return child.pid;
}

/** Starts the dashboard (or opens the browser if already running). */
export async function launch({
  rootDir = ROOT_DIR,
  env = process.env,
  open = true,
  nodeVersion = process.versions.node,
  fsImpl = fs,
  fetchImpl = globalThis.fetch,
  probePort = canBindPort,
  runNpmCi,
  verifySqlite,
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
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl });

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
    return { status: 'already_running', url: paths.browserUrl, health: portState.health };
  }

  checkDataDirWritable(paths.dataDir, fsImpl);
  ensureDependencies({
    rootDir: paths.rootDir,
    fsImpl,
    runNpmCi: runNpmCi || (() => defaultRunNpmCi(paths.rootDir)),
    verifySqlite: verifySqlite || (() => defaultVerifySqlite(paths.rootDir)),
    log,
  });

  log('Starting Personal Finance Dashboard...');
  const pid = spawnServer({ rootDir: paths.rootDir, logFile: paths.logFile, env });
  writePidRecord(
    paths.pidFile,
    { pid, port: paths.port, host: paths.host, startedAt: new Date(now()).toISOString() },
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
    if (!isAlive(pid)) removePidRecord(paths.pidFile, fsImpl);
    throw err;
  }

  log(`Personal Finance Dashboard ${health.version ?? ''} is running at ${paths.browserUrl}`.replace(/\s+/g, ' '));
  if (open) openUrl(paths.browserUrl);
  return { status: 'started', pid, url: paths.browserUrl, health };
}

/** Reports whether the dashboard is currently running. */
export async function status({
  rootDir = ROOT_DIR,
  env = process.env,
  fsImpl = fs,
  fetchImpl = globalThis.fetch,
  isAlive = isProcessAlive,
  log = console.log,
} = {}) {
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl });
  const record = readPidRecord(paths.pidFile, fsImpl);
  const pidAlive = record ? isAlive(record.pid) : false;
  if (record && !pidAlive) removePidRecord(paths.pidFile, fsImpl);

  const probePort = record?.port ?? paths.port;
  const healthUrl = `http://${paths.probeHost}:${probePort}/healthz`;
  const health = await probeHealthz(healthUrl, { fetchImpl });

  if (health) {
    const pidPart = pidAlive ? ` (pid ${record.pid})` : '';
    const verPart = health.version ? ` v${health.version}` : '';
    log(`Personal Finance Dashboard${verPart} is running at http://localhost:${probePort}${pidPart}.`);
    return { running: true, pid: pidAlive ? record.pid : null, port: probePort, health };
  }

  if (pidAlive) {
    log(`Personal Finance Dashboard process ${record.pid} is running, but not answering on port ${probePort} yet.`);
    return { running: true, pid: record.pid, port: probePort, health: null };
  }

  log('Personal Finance Dashboard is not running.');
  return { running: false, pid: null, port: paths.port, health: null };
}

/** Stops the dashboard process recorded in the data folder. */
export async function stop({
  rootDir = ROOT_DIR,
  env = process.env,
  fsImpl = fs,
  isAlive = isProcessAlive,
  killProcess = (pid, sig) => process.kill(pid, sig),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  timeoutMs = 5000,
  log = console.log,
} = {}) {
  const paths = resolveLaunchPaths({ rootDir, env, fsImpl });
  const record = readPidRecord(paths.pidFile, fsImpl);
  if (!record || !isAlive(record.pid)) {
    removePidRecord(paths.pidFile, fsImpl);
    log('Personal Finance Dashboard is not running.');
    return { stopped: false, reason: 'not_running' };
  }

  try {
    killProcess(record.pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') {
      removePidRecord(paths.pidFile, fsImpl);
      log('Personal Finance Dashboard is not running.');
      return { stopped: false, reason: 'not_running' };
    }
    throw new LaunchError(
      'STOP_FAILED',
      `Could not stop the dashboard process (pid ${record.pid}).`,
      'Close the dashboard from Activity Monitor / Task Manager, then try again.'
    );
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
  }

  removePidRecord(paths.pidFile, fsImpl);
  log('Personal Finance Dashboard stopped.');
  return { stopped: true, pid: record.pid };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  try {
    if (args.has('--stop')) {
      await stop();
    } else if (args.has('--status')) {
      await status();
    } else {
      await launch({ open: !args.has('--no-open') });
    }
  } catch (err) {
    if (err instanceof LaunchError) {
      console.error(`\n${err.message}\n`);
    } else {
      console.error(
        `\n${formatFailure(
          err instanceof Error ? err.message : String(err),
          'Try running Start Dashboard again, or check data/dashboard.log for details.'
        )}\n`
      );
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

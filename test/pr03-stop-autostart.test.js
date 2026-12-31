import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { createFakePlaid } from './fake-plaid.js';
import {
  APP_ID,
  checkFolderLocationWarnings,
  isProcessAlive,
  launch,
  probeHealthz,
  readPidRecord,
  runService,
  stop,
  writePidRecord,
} from '../src/cli/launch.js';
import {
  MAC_SERVICE_LABEL,
  WINDOWS_SHORTCUT_NAME,
  buildMacPlist,
  disableAutostart,
  enableAutostart,
  getAutostartStatus,
  getMacPlistPath,
  getWindowsShortcutPath,
} from '../src/cli/autostart.js';

// Test files run side by side, and most of them let the system pick a port
// (`listen(0)`). A port the system picked for us could be handed to another
// file's dashboard while our server is stopped or still starting, and we would
// then talk to the wrong one. So pick from below the range systems hand out
// (Linux starts at 32768, macOS and Windows at 49152).
const triedPorts = new Set();
async function getFreePort() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    if (triedPorts.has(port)) continue;
    triedPorts.add(port);
    const srv = net.createServer();
    const free = await new Promise((resolve) => {
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error('Could not find a free port.');
}

async function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

async function waitUntilHealthy(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await probeHealthz(url);
    if (health) return health;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test('GET /healthz omits instance without instanceId and returns instance when provided', async () => {
  const db = openDatabase(':memory:');
  const appWithout = createApp({ db, plaid: createFakePlaid({ env: 'sandbox' }), version: '1.2.3' });
  const appWith = createApp({ db, plaid: createFakePlaid({ env: 'sandbox' }), version: '1.2.3', instanceId: 'abc123def456' });

  const s1 = await new Promise((r) => {
    const s = appWithout.listen(0, '127.0.0.1', () => r(s));
  });
  const s2 = await new Promise((r) => {
    const s = appWith.listen(0, '127.0.0.1', () => r(s));
  });
  try {
    const b1 = await (await fetch(`http://127.0.0.1:${s1.address().port}/healthz`)).json();
    assert.deepEqual(b1, { ok: true, app: APP_ID, version: '1.2.3' });
    assert.equal('instance' in b1, false);

    const b2 = await (await fetch(`http://127.0.0.1:${s2.address().port}/healthz`)).json();
    assert.deepEqual(b2, { ok: true, app: APP_ID, version: '1.2.3', instance: 'abc123def456' });
  } finally {
    s1.close();
    s2.close();
    db.close();
  }
});

test('real server: --stop leaves alone a server started without DASHBOARD_INSTANCE_ID or with a different instance id', async () => {
  const port = await getFreePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-real-stop-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const pidFile = path.join(dir, 'launcher.pid');
  const env = { PORT: String(port), HOST: '127.0.0.1', DATABASE_PATH: dbPath, UPDATE_CHECK: 'false' };

  // 1. Server started manually (like `npm start`, no DASHBOARD_INSTANCE_ID).
  const manual = spawn(process.execPath, ['src/server.js'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot,
      ...env,
    },
    stdio: 'ignore',
  });
  try {
    const health = await waitUntilHealthy(`http://127.0.0.1:${port}/healthz`);
    assert.equal('instance' in health, false, 'manual server must omit instance from /healthz');

    // Point launcher.pid at manual's PID with a fake instance id: --stop must refuse.
    writePidRecord(pidFile, { pid: manual.pid, port, host: '127.0.0.1', instance: 'other-folder-id', startedAt: new Date().toISOString() });
    const logs = [];
    const res = await stop({ env, readDotenv: false, log: (l) => logs.push(l) });
    assert.equal(res.stopped, false);
    assert.equal(res.reason, 'not_managed');
    assert.equal(isProcessAlive(manual.pid), true, '--stop must not touch a dashboard started another way');
    assert.match(logs.join('\n'), /not started by Start Dashboard/i);
  } finally {
    try {
      manual.kill('SIGTERM');
    } catch {
      // Ignore.
    }
    await waitForExit(manual);
  }

  // 2. Server started as "another copy" with a different DASHBOARD_INSTANCE_ID.
  const otherCopy = spawn(process.execPath, ['src/server.js'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot,
      ...env,
      DASHBOARD_INSTANCE_ID: 'copy-b-instance-id',
    },
    stdio: 'ignore',
  });
  try {
    const health = await waitUntilHealthy(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.instance, 'copy-b-instance-id');

    writePidRecord(pidFile, { pid: otherCopy.pid, port, host: '127.0.0.1', instance: 'copy-a-instance-id', startedAt: new Date().toISOString() });
    const logs = [];
    const res = await stop({ env, readDotenv: false, log: (l) => logs.push(l) });
    assert.equal(res.stopped, false);
    assert.equal(res.reason, 'different_instance');
    assert.equal(isProcessAlive(otherCopy.pid), true, '--stop must not stop a different copy of the dashboard');
    assert.match(logs.join('\n'), /Another copy/i);
  } finally {
    try {
      otherCopy.kill('SIGTERM');
    } catch {
      // Ignore.
    }
    await waitForExit(otherCopy);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite survives abrupt termination (SIGKILL) in the middle of a CSV import and passes integrity_check', { timeout: 25_000 }, async () => {
  const port = await getFreePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-sqlite-crash-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const base = `http://127.0.0.1:${port}`;

  const server = spawn(process.execPath, ['src/server.js'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_PATH: dbPath,
      UPDATE_CHECK: 'false',
      DASHBOARD_INSTANCE_ID: 'crash-test-instance',
    },
    stdio: 'ignore',
  });

  try {
    await waitUntilHealthy(`${base}/healthz`);

    // Create a file account.
    const accRes = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Crash Test Checking', kind: 'checking' }),
    });
    assert.equal(accRes.status, 201);
    const { id: accountId } = await accRes.json();

    // Build several large CSV batches (600 rows each) so writes are actively in progress when we SIGKILL.
    const makeBatch = (batchIdx) => {
      const lines = ['Date,Description,Amount'];
      for (let i = 0; i < 600; i += 1) {
        const day = String((i % 28) + 1).padStart(2, '0');
        const month = String(((batchIdx + Math.floor(i / 28)) % 12) + 1).padStart(2, '0');
        lines.push(`2025-${month}-${day},Batch ${batchIdx} Merchant ${i},-${(10 + (i % 90)).toFixed(2)}`);
      }
      return lines.join('\n');
    };

    // Commit one batch cleanly first so the DB has real data and WAL activity, then launch
    // concurrent batches and abruptly kill the server mid-flight (just like Windows TerminateProcess).
    const first = await fetch(`${base}/api/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'batch0.csv', content: makeBatch(0), accountId }),
    });
    assert.equal(first.status, 200);

    const inflight = [1, 2, 3].map((b) =>
      fetch(`${base}/api/import/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: `batch${b}.csv`, content: makeBatch(b), accountId }),
      }).catch(() => null)
    );

    // Give the server a brief moment to start processing the import, then kill abruptly with no cleanup.
    await new Promise((r) => setTimeout(r, 15));
    server.kill('SIGKILL');
    await waitForExit(server);
    await Promise.allSettled(inflight);

    // Re-open the database directly and run SQLite's full integrity check.
    const db = openDatabase(dbPath);
    try {
      const check = db.pragma('integrity_check');
      assert.deepEqual(check, [{ integrity_check: 'ok' }]);
      const count = db.prepare('SELECT COUNT(*) AS n FROM transactions').get().n;
      assert.ok(count >= 600, `expected at least the first committed batch (600 rows), got ${count}`);
    } finally {
      db.close();
    }
  } finally {
    try {
      server.kill('SIGKILL');
    } catch {
      // Ignore.
    }
    await waitForExit(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkFolderLocationWarnings warns on cloud-synced folders (OneDrive, iCloud, Dropbox, Google Drive) and shared Windows folders (D11)', () => {
  // 1. OneDrive via path segment (Windows).
  const oneDrivePath = checkFolderLocationWarnings('C:\\Users\\Alice\\OneDrive\\live-financial-dashboard', {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: {},
  });
  assert.equal(oneDrivePath.length, 1);
  assert.equal(oneDrivePath[0].code, 'CLOUD_SYNCED_FOLDER');
  assert.equal(oneDrivePath[0].provider, 'OneDrive');
  assert.match(oneDrivePath[0].message, /uploaded/i);
  assert.match(oneDrivePath[0].message, /%USERPROFILE%/);

  // 2. OneDrive via env var even if folder name does not say OneDrive.
  const oneDriveEnv = checkFolderLocationWarnings('C:\\Users\\Alice\\WorkSync\\dashboard', {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: { OneDriveCommercial: 'C:\\Users\\Alice\\WorkSync' },
  });
  assert.equal(oneDriveEnv[0]?.code, 'CLOUD_SYNCED_FOLDER');
  assert.equal(oneDriveEnv[0]?.provider, 'OneDrive');

  // 3. macOS iCloud Drive.
  const icloud = checkFolderLocationWarnings('/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/dashboard', {
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {},
  });
  assert.equal(icloud.length, 1);
  assert.equal(icloud[0].code, 'CLOUD_SYNCED_FOLDER');
  assert.equal(icloud[0].provider, 'iCloud Drive');
  assert.match(icloud[0].message, /uploaded/i);
  assert.match(icloud[0].message, /Shift \+ Command \+ H/);

  // 4. Dropbox (macOS and Windows).
  const dropbox = checkFolderLocationWarnings('/Users/alice/Dropbox (Personal)/dashboard', {
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {},
  });
  assert.equal(dropbox[0]?.provider, 'Dropbox');

  // 5. Google Drive (macOS CloudStorage and Windows My Drive).
  const gdriveMac = checkFolderLocationWarnings('/Users/alice/Library/CloudStorage/GoogleDrive-alice@example.com/My Drive/dashboard', {
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {},
  });
  assert.equal(gdriveMac[0]?.provider, 'Google Drive');

  const gdriveWin = checkFolderLocationWarnings('C:\\Users\\Alice\\Google Drive\\dashboard', {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: {},
  });
  assert.equal(gdriveWin[0]?.provider, 'Google Drive');

  // 6. Shared Windows folders (D11): C:\ root, C:\Users\Public, C:\ProgramData.
  for (const shared of [
    'C:\\live-financial-dashboard',
    'C:\\Users\\Public\\live-financial-dashboard',
    'C:\\ProgramData\\live-financial-dashboard',
  ]) {
    const warns = checkFolderLocationWarnings(shared, {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      env: {},
    });
    assert.ok(
      warns.some((w) => w.code === 'SHARED_FOLDER' && /permissions/i.test(w.message) && /%USERPROFILE%/.test(w.message)),
      `expected SHARED_FOLDER warning for ${shared}`
    );
  }

  // 7. UNC network shares (Windows) and /Users/Shared (macOS) warn as shared folders.
  const unc = checkFolderLocationWarnings('\\\\fileserver\\shared\\live-financial-dashboard', {
    platform: 'win32',
    homeDir: 'C:\\Users\\Alice',
    env: {},
  });
  assert.ok(unc.some((w) => w.code === 'SHARED_FOLDER'));

  const macShared = checkFolderLocationWarnings('/Users/Shared/live-financial-dashboard', {
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: {},
  });
  assert.ok(macShared.some((w) => w.code === 'SHARED_FOLDER'));

  // 8. Safe personal home folders emit zero warnings, even if the username itself is Dropbox or OneDrive.
  assert.deepEqual(
    checkFolderLocationWarnings('C:\\Users\\Alice\\live-financial-dashboard', {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice',
      env: {},
    }),
    []
  );
  assert.deepEqual(
    checkFolderLocationWarnings('C:\\Users\\OneDrive\\live-financial-dashboard', {
      platform: 'win32',
      homeDir: 'C:\\Users\\OneDrive',
      env: {},
    }),
    []
  );
  assert.deepEqual(
    checkFolderLocationWarnings('/Users/Dropbox/live-financial-dashboard', {
      platform: 'darwin',
      homeDir: '/Users/Dropbox',
      env: {},
    }),
    []
  );
  assert.deepEqual(
    checkFolderLocationWarnings('/Users/alice/live-financial-dashboard', {
      platform: 'darwin',
      homeDir: '/Users/alice',
      env: {},
    }),
    []
  );
});

test('launch logs folder-location warnings without blocking startup', async () => {
  const logs = [];
  const res = await launch({
    rootDir: '/Users/alice/Dropbox/live-financial-dashboard',
    platform: 'darwin',
    homeDir: '/Users/alice',
    env: { PORT: '3499' },
    readDotenv: false,
    open: false,
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) }),
    log: (l) => logs.push(l),
  });
  assert.equal(res.status, 'already_running');
  assert.equal(res.warnings.length, 1);
  assert.equal(res.warnings[0].code, 'CLOUD_SYNCED_FOLDER');
  assert.match(logs.join('\n'), /Dropbox/);
  assert.match(logs.join('\n'), /uploaded/i);
});

test('Windows start-at-login creates and removes a per-user Startup shortcut without admin rights', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-win-autostart-'));
  try {
    const calls = [];
    const env = { APPDATA: dir };
    const shortcutPath = getWindowsShortcutPath({ env, homeDir: dir });
    assert.ok(shortcutPath.endsWith(WINDOWS_SHORTCUT_NAME));

    const before = getAutostartStatus({ platform: 'win32', env, homeDir: dir });
    assert.equal(before.supported, true);
    assert.equal(before.enabled, false);

    const enabled = await enableAutostart({
      rootDir: 'C:\\Users\\Alice\\live-financial-dashboard',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      env,
      homeDir: dir,
      log: () => {},
      run: (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env });
        fs.writeFileSync(opts.env.DASHBOARD_SHORTCUT_PATH, 'fake-lnk');
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(enabled.enabled, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'powershell.exe');
    assert.equal(calls[0].env.DASHBOARD_TARGET_PATH, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(calls[0].env.DASHBOARD_SHORTCUT_ARGS, '"C:\\Users\\Alice\\live-financial-dashboard\\src\\cli\\launch.js" --no-open');
    assert.equal(calls[0].env.DASHBOARD_WORKDIR, 'C:\\Users\\Alice\\live-financial-dashboard');

    const active = getAutostartStatus({ platform: 'win32', env, homeDir: dir });
    assert.equal(active.enabled, true);

    const disabled = disableAutostart({ platform: 'win32', env, homeDir: dir, log: () => {} });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(shortcutPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS start-at-login works with no .env, uses crash-only KeepAlive, runs --run-service, and Stop unloads launchd', async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-mac-autostart-'));
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-mac-root-'));
  try {
    // 1. Plist XML checks: no .env required, runs launch.js --run-service, KeepAlive SuccessfulExit=false.
    const logFile = path.join(fakeRoot, 'data', 'dashboard.log');
    const plist = buildMacPlist({ rootDir: fakeRoot, nodePath: '/opt/homebrew/bin/node', logFile });
    assert.match(plist, new RegExp(`<string>${MAC_SERVICE_LABEL}</string>`));
    assert.match(plist, /<string>--run-service<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
    assert.match(plist, /<key>SuccessfulExit<\/key><false\/>/);
    assert.doesNotMatch(plist, /<key>KeepAlive<\/key><true\/>/, 'KeepAlive must NOT be unconditional true');

    // 2. Enable with NO .env present in fakeRoot.
    assert.equal(fs.existsSync(path.join(fakeRoot, '.env')), false);
    const launchctlCalls = [];
    let loaded = false;
    let stoppedExisting = false;
    const mockRun = (cmd, args) => {
      launchctlCalls.push([cmd, ...args]);
      if (args[0] === 'print') return { status: loaded ? 0 : 1, stdout: '', stderr: '' };
      if (args[0] === 'bootstrap') {
        loaded = true;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'bootout') {
        loaded = false;
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    await enableAutostart({
      rootDir: fakeRoot,
      nodePath: '/opt/homebrew/bin/node',
      logFile,
      platform: 'darwin',
      homeDir: fakeHome,
      uid: 501,
      run: mockRun,
      stopExisting: async () => {
        stoppedExisting = true;
      },
      log: () => {},
    });
    assert.equal(stoppedExisting, true);
    assert.equal(fs.existsSync(getMacPlistPath(fakeHome)), true);
    assert.ok(launchctlCalls.some((c) => c[0] === 'launchctl' && c[1] === 'bootstrap' && c[2] === 'gui/501'));

    const st = getAutostartStatus({ platform: 'darwin', homeDir: fakeHome, uid: 501, run: mockRun });
    assert.equal(st.enabled, true);
    assert.equal(st.loaded, true);

    // 3. stop() on a launchd-managed record calls unloadService() before signaling so launchd does not restart it.
    const pidFile = path.join(fakeRoot, 'data', 'launcher.pid');
    writePidRecord(pidFile, {
      pid: 7777,
      port: 3498,
      host: '127.0.0.1',
      instance: 'launchd-inst-1',
      managedBy: 'launchd',
      startedAt: new Date().toISOString(),
    });
    let unloadedByStop = false;
    let alive = true;
    const stopRes = await stop({
      rootDir: fakeRoot,
      env: { PORT: '3498', DATABASE_PATH: path.join(fakeRoot, 'data', 'finance-production.db') },
      readDotenv: false,
      platform: 'darwin',
      isAlive: () => alive,
      fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0', instance: 'launchd-inst-1' }) }),
      unloadService: () => {
        unloadedByStop = true;
        alive = false;
      },
      killProcess: () => {
        alive = false;
      },
      log: () => {},
    });
    assert.equal(stopRes.stopped, true);
    assert.equal(unloadedByStop, true, 'stop() must unload launchd service when managedBy is launchd');
    assert.equal(fs.existsSync(pidFile), false);

    // 4. Disable removes plist and unloads via launchctl bootout if loaded.
    loaded = true;
    const bootoutsBefore = launchctlCalls.filter((c) => c[0] === 'launchctl' && c[1] === 'bootout').length;
    const dis = disableAutostart({ platform: 'darwin', homeDir: fakeHome, uid: 501, run: mockRun, log: () => {} });
    assert.equal(dis.enabled, false);
    assert.equal(dis.unloaded, true);
    assert.equal(dis.removed, true);
    assert.equal(loaded, false, 'disableAutostart must unload the launchd service');
    assert.equal(
      launchctlCalls.filter((c) => c[0] === 'launchctl' && c[1] === 'bootout').length,
      bootoutsBefore + 1,
      'disableAutostart must call launchctl bootout'
    );
    assert.equal(fs.existsSync(getMacPlistPath(fakeHome)), false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test('runService (--run-service) works without .env, records launchd launcher.pid, and exits 0 when stopped by --stop', { timeout: 20_000 }, async () => {
  const port = await getFreePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-run-service-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const pidFile = path.join(dir, 'launcher.pid');
  const env = { PORT: String(port), HOST: '127.0.0.1', DATABASE_PATH: dbPath, UPDATE_CHECK: 'false' };

  const servicePromise = runService({
    env,
    readDotenv: false,
    log: () => {},
  });

  let recordedPid = null;
  try {
    const health = await waitUntilHealthy(`http://127.0.0.1:${port}/healthz`);
    assert.ok(typeof health.instance === 'string' && health.instance.length >= 16);

    const rec = readPidRecord(pidFile);
    recordedPid = rec?.pid ?? null;
    assert.equal(rec.managedBy, 'launchd');
    assert.equal(rec.instance, health.instance);

    // Stop using the launcher's single stop() path (with unloadService stubbed so this runs on every OS).
    const stopped = await stop({
      env,
      readDotenv: false,
      unloadService: () => {},
      log: () => {},
    });
    assert.equal(stopped.stopped, true);

    const outcome = await servicePromise;
    if (process.platform !== 'win32') {
      assert.equal(outcome.status, 'stopped');
      assert.equal(outcome.exitCode, 0, 'clean stop must exit 0 so launchd KeepAlive(SuccessfulExit=false) does not restart');
    }
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    const rec = readPidRecord(pidFile);
    const pidToKill = rec?.pid ?? recordedPid;
    await stop({ env, readDotenv: false, unloadService: () => {}, log: () => {} }).catch(() => {});
    if (pidToKill && isProcessAlive(pidToKill)) {
      try {
        process.kill(pidToKill, 'SIGKILL');
      } catch {
        // Ignore if already gone.
      }
    }
    await Promise.race([servicePromise, new Promise((r) => setTimeout(r, 3000))]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() falls back to SIGKILL if a proved process ignores SIGTERM, and throws STOP_FAILED if it still lives', { timeout: 15_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-sigkill-fallback-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const pidFile = path.join(dir, 'launcher.pid');
  const env = { PORT: '3497', DATABASE_PATH: dbPath };
  const healthFetch = async () => ({
    ok: true,
    json: async () => ({ ok: true, app: APP_ID, version: '1.1.0', instance: 'inst-stubborn-1' }),
  });

  try {
    // 1. Process ignores SIGTERM, dies only on SIGKILL.
    writePidRecord(pidFile, { pid: 8888, port: 3497, host: '127.0.0.1', instance: 'inst-stubborn-1', startedAt: new Date().toISOString() });
    let alive = true;
    let fakeNow = 1000;
    const signals = [];
    const logs = [];
    const res = await stop({
      env,
      readDotenv: false,
      isAlive: () => alive,
      fetchImpl: healthFetch,
      killProcess: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === 'SIGKILL') alive = false;
      },
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
      timeoutMs: 300,
      log: (l) => logs.push(l),
    });
    assert.equal(res.stopped, true);
    assert.deepEqual(signals, [
      [8888, 'SIGTERM'],
      [8888, 'SIGKILL'],
    ]);
    assert.equal(fs.existsSync(pidFile), false);

    // 2. Process stays alive even after SIGKILL -> must throw STOP_FAILED, never print "stopped".
    writePidRecord(pidFile, { pid: 8889, port: 3497, host: '127.0.0.1', instance: 'inst-stubborn-1', startedAt: new Date().toISOString() });
    fakeNow = 1000;
    const logs2 = [];
    await assert.rejects(
      () =>
        stop({
          env,
          readDotenv: false,
          isAlive: () => true,
          fetchImpl: healthFetch,
          killProcess: () => {},
          now: () => fakeNow,
          sleep: async (ms) => {
            fakeNow += ms;
          },
          timeoutMs: 300,
          log: (l) => logs2.push(l),
        }),
      (err) => err.code === 'STOP_FAILED'
    );
    assert.doesNotMatch(logs2.join('\n'), /stopped/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime keeps DASHBOARD_INSTANCE_ID on /healthz after a settings reload', { timeout: 15_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-reload-id-'));
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      DASHBOARD_INSTANCE_ID: 'reload-persisted-id-999',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const before = await (await fetch(`${base}/healthz`)).json();
    assert.equal(before.instance, 'reload-persisted-id-999');

    await runtime.reload({ force: true });
    const after = await (await fetch(`${base}/healthz`)).json();
    assert.equal(after.instance, 'reload-persisted-id-999', '/healthz must still report the instance id after settings reload');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('starter files: Stop Dashboard.command, Start/Stop Dashboard.bat, and setup.ps1 are well-formed', () => {
  const startBat = fs.readFileSync('Start Dashboard.bat', 'utf8');
  const stopBat = fs.readFileSync('Stop Dashboard.bat', 'utf8');
  const setupPs1 = fs.readFileSync('setup.ps1', 'utf8');
  const stopCmd = fs.readFileSync('Stop Dashboard.command', 'utf8');

  assert.match(startBat, /if not exist "%~dp0setup\.ps1"/i);
  assert.match(startBat, /Unzip the folder first: right-click the ZIP file, choose Extract All/i);
  assert.match(stopBat, /if not exist "%~dp0setup\.ps1"/i);
  assert.match(startBat, /powershell\.exe.*-ExecutionPolicy Bypass.*setup\.ps1/i);
  assert.match(stopBat, /powershell\.exe.*-ExecutionPolicy Bypass.*setup\.ps1.*--stop/i);
  assert.match(setupPs1, /https:\/\/nodejs\.org/);
  assert.match(setupPs1, /src\\cli\\launch\.js/);
  assert.match(stopCmd, /Start Dashboard\.command"\s+--stop/);

  if (process.platform !== 'win32') {
    const mode = fs.statSync('Stop Dashboard.command').mode & 0o777;
    assert.equal(mode & 0o111, 0o111, 'Stop Dashboard.command must be executable');
    const syntax = spawnSync('bash', ['-n', 'Start Dashboard.command', 'Stop Dashboard.command'], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);

    // Running Stop Dashboard.command when nothing is running must NOT say "stays running in the background".
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-stop-cmd-'));
    try {
      const res = spawnSync('bash', ['Stop Dashboard.command'], {
        env: {
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: dir,
          PORT: '59991',
          DATABASE_PATH: path.join(dir, 'finance-production.db'),
          START_DASHBOARD_NODE_PATHS: process.execPath,
          START_DASHBOARD_NO_OPEN: '1',
        },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /You can close this window\./);
      assert.doesNotMatch(res.stdout, /stays running in the background/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('setup.ps1 reports missing and old Node cleanly on Windows using deterministic overrides', (t) => {
  if (process.platform !== 'win32') {
    t.skip('setup.ps1 runs on Windows');
    return;
  }

  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-ps1-'));
  try {
    // 1. Missing Node.
    const missing = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('setup.ps1'), '--no-open'],
      {
        env: {
          ...process.env,
          START_DASHBOARD_NO_NODE: '1',
          START_DASHBOARD_NO_OPEN: '1',
          START_DASHBOARD_NO_PAUSE: '1',
        },
        encoding: 'utf8',
      }
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /Problem: Node\.js is not installed on this computer\./);
    assert.match(missing.stdout, /What to do: Download and install Node\.js 22 or newer/);

    // 2. Old Node (18.19.0) via a tiny .cmd shim.
    const fakeNodeCmd = path.join(fakeDir, 'node-old.cmd');
    fs.writeFileSync(fakeNodeCmd, '@echo off\r\necho 18.19.0\r\n');
    const oldRes = spawnSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve('setup.ps1'), '--no-open'],
      {
        env: {
          ...process.env,
          START_DASHBOARD_NODE_PATHS: fakeNodeCmd,
          START_DASHBOARD_NO_OPEN: '1',
          START_DASHBOARD_NO_PAUSE: '1',
        },
        encoding: 'utf8',
      }
    );
    assert.equal(oldRes.status, 1);
    assert.match(oldRes.stdout, /Problem: This computer has Node\.js 18\.19\.0/);
    assert.match(oldRes.stdout, /What to do: Download and install Node\.js 22 or newer/);
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
  }
});

test('Windows end-to-end: Start/Stop Dashboard.bat work from a folder with spaces and &, ZIP check warns when setup.ps1 is missing, and real enableAutostart creates/removes .lnk', { timeout: 45_000 }, async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows starter and shortcut creation run on Windows');
    return;
  }

  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr03-win-e2e-'));
  const appDir = path.join(baseTmp, 'My Finance & Taxes');
  const zipOnlyDir = path.join(baseTmp, 'Unzipped Missing');
  const fakeAppData = path.join(baseTmp, 'AppData');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(zipOnlyDir, { recursive: true });
  fs.mkdirSync(fakeAppData, { recursive: true });

  const port = await getFreePort();
  const dbPath = path.join(appDir, 'data', 'finance-production.db');
  const pidFile = path.join(appDir, 'data', 'launcher.pid');
  let startedPid = null;

  try {
    // 1. Missing setup.ps1 (simulated double-click from inside a ZIP) prints Extract All message and exits 1.
    fs.copyFileSync(path.resolve('Start Dashboard.bat'), path.join(zipOnlyDir, 'Start Dashboard.bat'));
    const zipRes = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${path.join(zipOnlyDir, 'Start Dashboard.bat')}""`], {
      env: { ...process.env, START_DASHBOARD_NO_PAUSE: '1' },
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 10_000,
    });
    assert.equal(zipRes.status, 1);
    assert.match(zipRes.stdout, /Unzip the folder first: right-click the ZIP file, choose Extract All/i);

    // 2. Copy the app into a folder whose name contains both a space and an '&', junction node_modules.
    for (const file of ['Start Dashboard.bat', 'Stop Dashboard.bat', 'setup.ps1', 'package.json', 'package-lock.json']) {
      fs.copyFileSync(path.resolve(file), path.join(appDir, file));
    }
    fs.cpSync(path.resolve('src'), path.join(appDir, 'src'), { recursive: true });
    fs.cpSync(path.resolve('public'), path.join(appDir, 'public'), { recursive: true });
    fs.symlinkSync(path.resolve('node_modules'), path.join(appDir, 'node_modules'), 'junction');

    const runEnv = {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATABASE_PATH: dbPath,
      UPDATE_CHECK: 'false',
      START_DASHBOARD_NO_OPEN: '1',
      START_DASHBOARD_NO_PAUSE: '1',
    };

    const startRes = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${path.join(appDir, 'Start Dashboard.bat')}" --no-open"`], {
      cwd: appDir,
      env: runEnv,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 25_000,
    });
    assert.equal(startRes.status, 0, `Start Dashboard.bat failed:\n${startRes.stdout}\n${startRes.stderr}`);

    const health = await waitUntilHealthy(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.ok, true);
    assert.ok(typeof health.instance === 'string' && health.instance.length >= 16);

    const rec = readPidRecord(pidFile);
    startedPid = rec?.pid ?? null;
    assert.ok(startedPid && isProcessAlive(startedPid));

    const stopRes = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${path.join(appDir, 'Stop Dashboard.bat')}""`], {
      cwd: appDir,
      env: runEnv,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      timeout: 15_000,
    });
    assert.equal(stopRes.status, 0, `Stop Dashboard.bat failed:\n${stopRes.stdout}\n${stopRes.stderr}`);
    assert.equal(fs.existsSync(pidFile), false, 'Stop Dashboard.bat must remove launcher.pid');
    assert.equal(isProcessAlive(startedPid), false, 'Stop Dashboard.bat must stop the server process');
    assert.equal(await probeHealthz(`http://127.0.0.1:${port}/healthz`), null, '/healthz must no longer answer after Stop Dashboard.bat');

    // 3. Real Windows enableAutostart -> .lnk exists on disk -> disableAutostart removes it.
    const winEnv = { ...process.env, APPDATA: fakeAppData };
    const enabled = await enableAutostart({
      rootDir: appDir,
      nodePath: process.execPath,
      platform: 'win32',
      env: winEnv,
      homeDir: baseTmp,
      log: () => {},
    });
    assert.equal(enabled.enabled, true);
    assert.equal(fs.existsSync(enabled.path), true, 'real enableAutostart must create the .lnk file');
    assert.ok(fs.statSync(enabled.path).size > 0, '.lnk shortcut must be non-empty');

    const disabled = disableAutostart({
      platform: 'win32',
      env: winEnv,
      homeDir: baseTmp,
      log: () => {},
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.removed, true);
    assert.equal(fs.existsSync(enabled.path), false, 'disableAutostart must remove the .lnk file');
  } finally {
    const leftover = readPidRecord(pidFile);
    const pid = leftover?.pid ?? startedPid;
    if (pid && isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore.
      }
    }
    try {
      fs.rmSync(path.join(appDir, 'node_modules'), { recursive: true, force: true });
    } catch {
      // Ignore.
    }
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

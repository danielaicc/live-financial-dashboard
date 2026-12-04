import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createWebLogin } from '../src/webAuth.js';
import { createFakePlaid } from './fake-plaid.js';
import {
  APP_ID,
  LaunchError,
  checkDataDirWritable,
  checkDocker,
  checkNodeVersion,
  checkPort,
  ensureDependencies,
  launch,
  readPidRecord,
  status,
  stop,
  waitForHealthz,
} from '../src/cli/launch.js';

function assertOneProblemOneAction(err, expectedCode) {
  assert.ok(err instanceof LaunchError, `expected LaunchError, got ${err}`);
  if (expectedCode) assert.equal(err.code, expectedCode);
  assert.ok(err.problem && err.problem.length > 5, 'problem should be non-empty');
  assert.ok(err.action && err.action.length > 5, 'action should be non-empty');
  assert.match(err.message, /^Problem: .+\nWhat to do: .+$/);
}

test('GET /healthz works signed out and reveals only app id and version', async () => {
  const db = openDatabase(':memory:');
  const webLogin = createWebLogin({ db, password: 'test-password-1234', always: true });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'sandbox' }), webLogin, version: '1.2.3' });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    // Sanity check: /api/status is still blocked without sign-in.
    assert.equal((await fetch(`${base}/api/status`)).status, 401);

    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.deepEqual(body, { ok: true, app: APP_ID, version: '1.2.3' });
    assert.deepEqual(Object.keys(body).sort(), ['app', 'ok', 'version']);
  } finally {
    server.close();
  }
});

test('launcher checks: Node missing and Node too old produce clear one-problem/one-action messages', () => {
  assert.throws(() => checkNodeVersion(null), (err) => {
    assertOneProblemOneAction(err, 'NODE_MISSING');
    assert.match(err.problem, /not installed/i);
    assert.match(err.action, /nodejs\.org/);
    return true;
  });

  assert.throws(() => checkNodeVersion('20.11.0'), (err) => {
    assertOneProblemOneAction(err, 'NODE_TOO_OLD');
    assert.match(err.problem, /20\.11\.0/);
    assert.match(err.action, /22 or newer/);
    return true;
  });

  assert.equal(checkNodeVersion('22.14.0').major, 22);
  assert.equal(checkNodeVersion('24.1.0').major, 24);
});

test('launcher checks: Docker installed but not running produces a clear failure', () => {
  assert.throws(
    () =>
      checkDocker({
        run: (cmd, args) =>
          args[0] === '--version'
            ? { status: 0, stdout: 'Docker version 27.0.0', stderr: '' }
            : { status: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' },
      }),
    (err) => {
      assertOneProblemOneAction(err, 'DOCKER_NOT_RUNNING');
      assert.match(err.problem, /not running/i);
      assert.match(err.action, /Docker Desktop/i);
      return true;
    }
  );

  assert.deepEqual(
    checkDocker({ run: () => ({ status: 1, error: new Error('ENOENT') }) }),
    { installed: false, running: false }
  );
  assert.deepEqual(
    checkDocker({ run: () => ({ status: 0, stdout: 'ok', stderr: '' }) }),
    { installed: true, running: true }
  );
});

test('launcher checks: port in use by another program vs already ours vs free', async () => {
  // Occupy a port with a non-dashboard server.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  try {
    await assert.rejects(
      () =>
        checkPort({
          port: busyPort,
          host: '127.0.0.1',
          healthUrl: `http://127.0.0.1:${busyPort}/healthz`,
          fetchImpl: async () => {
            throw new Error('not HTTP');
          },
        }),
      (err) => {
        assertOneProblemOneAction(err, 'PORT_IN_USE');
        assert.match(err.problem, new RegExp(String(busyPort)));
        return true;
      }
    );
  } finally {
    blocker.close();
  }

  // Already ours via /healthz.
  const ours = await checkPort({
    port: 3000,
    host: '127.0.0.1',
    healthUrl: 'http://127.0.0.1:3000/healthz',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }),
    }),
  });
  assert.equal(ours.state, 'ours');
  assert.equal(ours.health.version, '1.1.0');

  // Free port.
  const free = await checkPort({
    port: 0,
    host: '127.0.0.1',
    healthUrl: 'http://127.0.0.1:1/healthz',
    fetchImpl: async () => {
      throw new Error('refused');
    },
  });
  assert.equal(free.state, 'free');
});

test('launcher checks: unwritable data folder produces a clear failure', () => {
  const failingFs = {
    mkdirSync() {
      const err = new Error('EACCES');
      err.code = 'EACCES';
      throw err;
    },
    writeFileSync() {},
    rmSync() {},
  };
  assert.throws(() => checkDataDirWritable('/readonly/data', failingFs), (err) => {
    assertOneProblemOneAction(err, 'DATA_DIR_NOT_WRITABLE');
    assert.match(err.problem, /not writable/i);
    assert.match(err.action, /Home or Documents/i);
    return true;
  });
});

test('launcher checks: database library install failure produces a specific failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-deps-'));
  try {
    assert.throws(
      () =>
        ensureDependencies({
          rootDir: dir,
          runNpmCi: () => ({ ok: false, output: 'gyp ERR! build error better-sqlite3' }),
          verifySqlite: () => false,
          log: () => {},
        }),
      (err) => {
        assertOneProblemOneAction(err, 'SQLITE_INSTALL_FAILED');
        assert.match(err.problem, /better-sqlite3/i);
        return true;
      }
    );

    // Also when npm ci succeeds but better-sqlite3 fails to load afterwards.
    assert.throws(
      () =>
        ensureDependencies({
          rootDir: dir,
          runNpmCi: () => ({ ok: true, output: '' }),
          verifySqlite: () => false,
          log: () => {},
        }),
      (err) => {
        assertOneProblemOneAction(err, 'SQLITE_INSTALL_FAILED');
        return true;
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launcher checks: app not answering within 60 seconds produces a clear timeout failure', async () => {
  let t = 0;
  await assert.rejects(
    () =>
      waitForHealthz({
        healthUrl: 'http://127.0.0.1:3000/healthz',
        logFile: '/tmp/data/dashboard.log',
        timeoutMs: 60_000,
        intervalMs: 10_000,
        fetchImpl: async () => {
          throw new Error('ECONNREFUSED');
        },
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
        isAlive: () => true,
      }),
    (err) => {
      assertOneProblemOneAction(err, 'HEALTH_TIMEOUT');
      assert.match(err.problem, /60 seconds/);
      assert.match(err.action, /dashboard\.log/);
      return true;
    }
  );
});

test('launch opens the browser without spawning when dashboard is already running', async () => {
  const opened = [];
  let spawned = false;
  const res = await launch({
    env: { PORT: '3456' },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }),
    }),
    spawnServer: () => {
      spawned = true;
      return 99999;
    },
    openUrl: (u) => opened.push(u),
    log: () => {},
  });
  assert.equal(res.status, 'already_running');
  assert.equal(spawned, false);
  assert.deepEqual(opened, ['http://localhost:3456']);
});

test('launch starts the real server with no .env, records PID, reports --status, and stops with --stop', async () => {
  // Pick a free port.
  const tmpSrv = net.createServer();
  await new Promise((resolve) => tmpSrv.listen(0, '127.0.0.1', resolve));
  const port = tmpSrv.address().port;
  tmpSrv.close();

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-e2e-'));
  const dbPath = path.join(tempDataDir, 'finance-production.db');
  const opened = [];
  const logs = [];
  const env = { PORT: String(port), DATABASE_PATH: dbPath, UPDATE_CHECK: 'false' };

  try {
    const started = await launch({
      env,
      open: true,
      openUrl: (u) => opened.push(u),
      log: (m) => logs.push(m),
      timeoutMs: 15_000,
      intervalMs: 150,
    });
    assert.equal(started.status, 'started');
    assert.ok(Number.isInteger(started.pid) && started.pid > 0);
    assert.equal(started.health.ok, true);
    assert.equal(started.health.app, APP_ID);
    assert.deepEqual(opened, [`http://localhost:${port}`]);

    const pidFile = path.join(tempDataDir, 'launcher.pid');
    const rec = readPidRecord(pidFile);
    assert.equal(rec.pid, started.pid);
    assert.equal(rec.port, port);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(pidFile).mode & 0o777, 0o600);
    }

    const st = await status({ env, log: () => {} });
    assert.equal(st.running, true);
    assert.equal(st.pid, started.pid);
    assert.equal(st.health.ok, true);

    const stopped = await stop({ env, log: () => {} });
    assert.equal(stopped.stopped, true);
    assert.equal(fs.existsSync(pidFile), false);

    const afterStop = await status({ env, log: () => {} });
    assert.equal(afterStop.running, false);
  } finally {
    // Ensure nothing lingers if an assertion failed mid-test.
    await stop({ env, log: () => {} }).catch(() => {});
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});

test('Start Dashboard.command reports missing and old Node cleanly', () => {
  if (process.platform === 'win32') return;
  const hasSystemNode = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/opt/local/bin/node', '/home/linuxbrew/.linuxbrew/bin/node']
    .some((p) => fs.existsSync(p));
  if (hasSystemNode) return;

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'start-cmd-'));
  try {
    // 1. Node missing completely.
    const missingRes = spawnSync('bash', ['Start Dashboard.command', '--no-open'], {
      env: { PATH: '/usr/bin:/bin', HOME: fakeHome },
      encoding: 'utf8',
    });
    assert.equal(missingRes.status, 1);
    assert.match(missingRes.stdout, /Problem: Node\.js is not installed on this computer\./);
    assert.match(missingRes.stdout, /What to do: Download and install Node\.js 22 or newer/);

    // 2. Node installed, but older than 22.
    const binDir = path.join(fakeHome, 'bin');
    fs.mkdirSync(binDir);
    const fakeNode = path.join(binDir, 'node');
    fs.writeFileSync(
      fakeNode,
      '#!/usr/bin/env sh\ncase "$2" in *split*) echo 18 ;; *) echo 18.19.0 ;; esac\n',
      { mode: 0o755 }
    );
    const oldRes = spawnSync('bash', ['Start Dashboard.command', '--no-open'], {
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: fakeHome },
      encoding: 'utf8',
    });
    assert.equal(oldRes.status, 1);
    assert.match(oldRes.stdout, /Problem: This computer has Node\.js 18\.19\.0/);
    assert.match(oldRes.stdout, /What to do: Download and install Node\.js 22 or newer/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

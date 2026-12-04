import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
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
  findPortOwner,
  isDashboardProcess,
  isProcessAlive,
  launch,
  parseDotenvFile,
  readPidRecord,
  resolveLaunchPaths,
  status,
  stop,
  verifySqliteWorks,
  waitForHealthz,
  writePidRecord,
} from '../src/cli/launch.js';

function assertOneProblemOneAction(err, expectedCode) {
  assert.ok(err instanceof LaunchError, `expected LaunchError, got ${err}`);
  if (expectedCode) assert.equal(err.code, expectedCode);
  assert.ok(err.problem && err.problem.length > 5, 'problem should be non-empty');
  assert.ok(err.action && err.action.length > 5, 'action should be non-empty');
  assert.match(err.message, /^Problem: .+\nWhat to do: .+/);
  assert.doesNotMatch(err.action, /fix the issue/i);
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

test('launcher checks: Docker installed but not running produces a clear failure (and works via --check-docker CLI)', () => {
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

  // Exercise the real --check-docker CLI flag with a stub docker binary that fails `docker info`.
  if (process.platform !== 'win32') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-docker-cli-'));
    try {
      const stub = path.join(dir, 'docker');
      fs.writeFileSync(stub, '#!/usr/bin/env sh\nif [ "$1" = "--version" ]; then echo "Docker 27"; exit 0; fi\nexit 1\n', { mode: 0o755 });
      const res = spawnSync(process.execPath, ['src/cli/launch.js', '--check-docker'], {
        env: { PATH: `${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Problem: Docker is installed, but Docker Desktop is not running\./);
      assert.match(res.stderr, /What to do: Open Docker Desktop/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('launcher .env parsing strips inline comments and rejects non-numeric PORT cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-dotenv-'));
  try {
    const envPath = path.join(dir, '.env');
    fs.writeFileSync(
      envPath,
      [
        '# comment line',
        'HOST=127.0.0.1 # only this computer',
        'PORT=3001   # custom port note',
        'QUOTED="hello # keep hash" # trailing',
      ].join('\n')
    );

    fs.writeFileSync(envPath, 'export PORT=3005 # exported\nHOST=127.0.0.1 # note\nQUOTED="hello # keep hash"\n');
    const parsedExport = parseDotenvFile(envPath);
    assert.equal(parsedExport.PORT, '3005');
    assert.equal(parsedExport.HOST, '127.0.0.1');
    assert.equal(parsedExport.QUOTED, 'hello # keep hash');

    const paths = resolveLaunchPaths({ rootDir: dir, env: {}, readDotenv: true });
    assert.equal(paths.host, '127.0.0.1');
    assert.equal(paths.port, 3005);

    fs.writeFileSync(envPath, 'PORT=not-a-port # bad\n');
    assert.throws(
      () => resolveLaunchPaths({ rootDir: dir, env: {}, readDotenv: true }),
      (err) => {
        assertOneProblemOneAction(err, 'INVALID_PORT');
        assert.match(err.problem, /not-a-port/);
        assert.match(err.action, /\.env/);
        return true;
      }
    );

    // Bad PORT from environment must not blame .env.
    assert.throws(
      () => resolveLaunchPaths({ rootDir: dir, env: { PORT: 'abc' }, readDotenv: false }),
      (err) => {
        assertOneProblemOneAction(err, 'INVALID_PORT');
        assert.doesNotMatch(err.action, /\.env/);
        return true;
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launcher checks: port in use names the owning program when known or suggests restarting computer', async () => {
  // findPortOwner parses lsof -F c output cleanly.
  assert.equal(
    findPortOwner(3000, { platform: 'darwin', run: () => ({ status: 0, stdout: 'p1234\ncPython\n' }) }),
    'Python'
  );
  assert.equal(findPortOwner(3000, { platform: 'win32' }), null);

  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  try {
    // Named owner.
    await assert.rejects(
      () =>
        checkPort({
          port: busyPort,
          host: '127.0.0.1',
          healthUrl: `http://127.0.0.1:${busyPort}/healthz`,
          fetchImpl: async () => {
            throw new Error('not HTTP');
          },
          lookupPortOwner: () => 'Python',
        }),
      (err) => {
        assertOneProblemOneAction(err, 'PORT_IN_USE');
        assert.match(err.problem, new RegExp(String(busyPort)));
        assert.match(err.problem, /Python/);
        assert.match(err.action, /Close Python/);
        assert.doesNotMatch(err.action, /\.env/, 'action must not tell user to edit .env');
        return true;
      }
    );

    // Unknown owner -> restart computer fallback.
    await assert.rejects(
      () =>
        checkPort({
          port: busyPort,
          host: '127.0.0.1',
          healthUrl: `http://127.0.0.1:${busyPort}/healthz`,
          fetchImpl: async () => {
            throw new Error('not HTTP');
          },
          lookupPortOwner: () => null,
        }),
      (err) => {
        assertOneProblemOneAction(err, 'PORT_IN_USE');
        assert.match(err.action, /Restart your computer/);
        return true;
      }
    );
  } finally {
    blocker.close();
  }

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

test('launcher checks: unwritable data folder suggests Home folder (not Documents)', () => {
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
    assert.match(err.action, /Home folder/i);
    assert.doesNotMatch(err.action, /Documents/i);
    return true;
  });
});

test('launcher checks: real verifySqliteWorks opens a database and fails when the native binding fails', () => {
  // Real repo has a working better-sqlite3 prebuild.
  assert.equal(verifySqliteWorks(), true);

  // A stub package that imports cleanly but throws when opening a database MUST fail verifySqliteWorks.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-sqlite-real-'));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules', 'better-sqlite3'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'express'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'better-sqlite3', 'package.json'),
      JSON.stringify({ name: 'better-sqlite3', type: 'module', main: 'index.js' })
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'better-sqlite3', 'index.js'),
      'export default class BrokenDatabase { constructor() { throw new Error("native binding missing"); } }\n'
    );

    assert.equal(verifySqliteWorks(dir), false, 'real check must fail when opening :memory: throws');

    assert.throws(
      () =>
        ensureDependencies({
          rootDir: dir,
          logFile: path.join(dir, 'data', 'dashboard.log'),
          runNpmCi: () => ({ ok: true, output: '' }),
          log: () => {},
        }),
      (err) => {
        assertOneProblemOneAction(err, 'SQLITE_INSTALL_FAILED');
        assert.match(err.problem, /better-sqlite3/i);
        assert.match(err.action, /dashboard\.log/);
        assert.doesNotMatch(err.action, /Install Node\.js 22/i, 'must not tell a Node 22+ user to install Node 22');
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

test('launch serializes concurrent starts with a lock so only one server is spawned', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-lock-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const opened = [];
  let spawns = 0;
  let healthy = false;

  const logs = [];
  const opts = {
    env: { PORT: '3457', DATABASE_PATH: dbPath },
    readDotenv: false,
    open: true,
    openUrl: (u) => opened.push(u),
    log: (line) => logs.push(line),
    probePort: async () => !healthy,
    fetchImpl: async () => {
      if (!healthy) throw new Error('ECONNREFUSED');
      return { ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) };
    },
    runNpmCi: () => ({ ok: true, output: '' }),
    verifySqlite: () => true,
    spawnServer: () => {
      spawns += 1;
      setTimeout(() => {
        healthy = true;
      }, 150);
      return process.pid;
    },
    isAlive: () => true,
    intervalMs: 50,
    timeoutMs: 5000,
  };

  try {
    const [a, b] = await Promise.all([launch(opts), launch(opts)]);
    assert.equal(spawns, 1, 'concurrent starts must spawn the server exactly once');
    assert.deepEqual([a.status, b.status].sort(), ['already_running', 'started']);
    assert.deepEqual(opened, ['http://localhost:3457', 'http://localhost:3457']);
    assert.ok(
      logs.some((l) => /waiting for it/i.test(l)),
      'second start waiting on an active lock must print a waiting message'
    );
    assert.equal(fs.existsSync(path.join(dir, 'launcher.lock')), false, 'lock file must be released');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launch recovers from an old empty or unreadable launcher.lock instead of blocking forever', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-empty-lock-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const lockFile = path.join(dir, 'launcher.lock');
  fs.writeFileSync(lockFile, '', { mode: 0o600 });
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(lockFile, twoDaysAgo, twoDaysAgo);

  let healthy = false;
  try {
    const res = await launch({
      env: { PORT: '3460', DATABASE_PATH: dbPath },
      readDotenv: false,
      open: false,
      log: () => {},
      probePort: async () => !healthy,
      fetchImpl: async () => {
        if (!healthy) throw new Error('ECONNREFUSED');
        return { ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) };
      },
      runNpmCi: () => ({ ok: true, output: '' }),
      verifySqlite: () => true,
      spawnServer: () => {
        healthy = true;
        return process.pid;
      },
      isAlive: () => true,
      intervalMs: 20,
      timeoutMs: 2000,
    });
    assert.equal(res.status, 'started');
    assert.equal(fs.existsSync(lockFile), false, 'empty stale lock must be cleared');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launch takes over a 2-day-old lock naming a live unrelated PID, but waits for a 30-second-old live lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-lock-age-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const lockFile = path.join(dir, 'launcher.lock');
  const nowMs = Date.now();

  try {
    // 1. Two-day-old well-formed lock naming a live unrelated process (process.pid): taken over immediately.
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, token: 'old-token', startedAt: nowMs - 48 * 60 * 60 * 1000 }),
      { mode: 0o600 }
    );
    let healthy1 = false;
    const res1 = await launch({
      env: { PORT: '3461', DATABASE_PATH: dbPath },
      readDotenv: false,
      open: false,
      log: () => {},
      now: () => nowMs,
      probePort: async () => !healthy1,
      fetchImpl: async () => {
        if (!healthy1) throw new Error('ECONNREFUSED');
        return { ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) };
      },
      runNpmCi: () => ({ ok: true, output: '' }),
      verifySqlite: () => true,
      spawnServer: () => {
        healthy1 = true;
        return process.pid;
      },
      isAlive: () => true,
      intervalMs: 20,
      timeoutMs: 2000,
    });
    assert.equal(res1.status, 'started', '2-day-old lock naming a live reused PID must be taken over');

    // 2. 30-second-old lock naming a live holder: waited for until the holder releases it.
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: process.pid, token: 'recent-token', startedAt: nowMs - 30_000 }),
      { mode: 0o600 }
    );
    const waitLogs = [];
    let sleeps = 0;
    let healthy2 = false;
    const res2 = await launch({
      env: { PORT: '3461', DATABASE_PATH: dbPath },
      readDotenv: false,
      open: false,
      log: (l) => waitLogs.push(l),
      now: () => nowMs,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 2) {
          // Holder finishes and removes its lock; server is now healthy.
          fs.rmSync(lockFile, { force: true });
          healthy2 = true;
        }
      },
      probePort: async () => !healthy2,
      fetchImpl: async () => {
        if (!healthy2) throw new Error('ECONNREFUSED');
        return { ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) };
      },
      runNpmCi: () => ({ ok: true, output: '' }),
      verifySqlite: () => true,
      spawnServer: () => {
        throw new Error('must not steal a 30-second-old live lock');
      },
      isAlive: () => true,
      intervalMs: 20,
      timeoutMs: 2000,
    });
    assert.equal(res2.status, 'already_running');
    assert.ok(sleeps >= 2, 'must wait for a 30-second-old live lock instead of taking it over');
    assert.ok(waitLogs.some((l) => /waiting for it/i.test(l)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launch takes over a stale lock atomically via rename so two starters never both enter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-stale-lock-'));
  const dbPath = path.join(dir, 'finance-production.db');
  const lockFile = path.join(dir, 'launcher.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, startedAt: 1 }), { mode: 0o600 });

  let spawns = 0;
  let healthy = false;
  let renames = 0;
  let directLockRmDuringTakeover = 0;
  const wrappedFs = {
    ...fs,
    renameSync(from, to) {
      if (from === lockFile) renames += 1;
      return fs.renameSync(from, to);
    },
    rmSync(target, options) {
      if (target === lockFile && spawns === 0) directLockRmDuringTakeover += 1;
      return fs.rmSync(target, options);
    },
  };

  const opts = {
    env: { PORT: '3459', DATABASE_PATH: dbPath },
    readDotenv: false,
    fsImpl: wrappedFs,
    open: false,
    log: () => {},
    probePort: async () => !healthy,
    fetchImpl: async () => {
      if (!healthy) throw new Error('ECONNREFUSED');
      return { ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) };
    },
    runNpmCi: () => ({ ok: true, output: '' }),
    verifySqlite: () => true,
    spawnServer: () => {
      spawns += 1;
      setTimeout(() => {
        healthy = true;
      }, 120);
      return process.pid;
    },
    isAlive: (pid) => pid === process.pid,
    intervalMs: 40,
    timeoutMs: 5000,
  };

  try {
    const [a, b] = await Promise.all([launch(opts), launch(opts)]);
    assert.equal(spawns, 1, 'at most one starter may take over a stale lock and spawn the server');
    assert.ok(renames >= 1, 'stale lock takeover must rename the old lock away');
    assert.equal(directLockRmDuringTakeover, 0, 'takeover must never delete launcher.lock directly before acquiring');
    assert.deepEqual([a.status, b.status].sort(), ['already_running', 'started']);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.startsWith('launcher.lock')),
      [],
      'no lock or .stale.* files should remain'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isDashboardProcess requires Node + this folder full path (supports spaces in Node path, rejects bare src/server.js, other folders, tail -f, and node -e)', () => {
  const myRoot = '/Users/Jane Doe/live-financial-dashboard';
  const myServer = path.resolve(myRoot, 'src', 'server.js');
  const otherServer = path.resolve('/Users/Jane Doe/other-project', 'src', 'server.js');
  const fnmNode = '/Users/Jane Doe/Library/Application Support/fnm/node-versions/v22.0.0/installation/bin/node';

  const linuxFs = (argv) => ({
    realpathSync: (p) => p,
    readFileSync: () => argv.join('\0'),
  });

  // Linux: node + exact full path matches; relative, other folder, tail -f, or node -e does NOT.
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'linux', fsImpl: linuxFs(['/usr/bin/node', myServer]) }), true);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'linux', fsImpl: linuxFs([fnmNode, myServer]) }), true);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'linux', fsImpl: linuxFs(['/usr/bin/node', 'src/server.js']) }), false);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'linux', fsImpl: linuxFs(['/usr/bin/node', otherServer]) }), false);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'linux', fsImpl: linuxFs(['/usr/bin/tail', '-f', myServer]) }), false);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'linux', fsImpl: linuxFs(['/usr/bin/node', '-e', '1', myServer]) }), false);

  // macOS: node (including fnm path with spaces) + full path matches; relative, other folder, tail -f, or node -e does NOT.
  const darwinRun = (stdout) => () => ({ status: 0, stdout });
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'darwin', fsImpl: { realpathSync: (p) => p }, run: darwinRun(`/usr/local/bin/node ${myServer}\n`) }), true);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'darwin', fsImpl: { realpathSync: (p) => p }, run: darwinRun(`${fnmNode} ${myServer}\n`) }), true);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'darwin', fsImpl: { realpathSync: (p) => p }, run: darwinRun('/usr/local/bin/node src/server.js\n') }), false);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'darwin', fsImpl: { realpathSync: (p) => p }, run: darwinRun(`/usr/local/bin/node ${otherServer}\n`) }), false);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'darwin', fsImpl: { realpathSync: (p) => p }, run: darwinRun(`/usr/bin/tail -f ${myServer}\n`) }), false);
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'darwin', fsImpl: { realpathSync: (p) => p }, run: darwinRun(`/usr/local/bin/node -e 1 ${myServer}\n`) }), false);

  // Windows (until PR-03): returns 'unknown'.
  assert.equal(isDashboardProcess(123, myRoot, { platform: 'win32' }), 'unknown');
});

test('status and stop never act on an unrelated process or another project running src/server.js, and stop refuses without proof', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-stale-pid-'));
  const otherProject = fs.mkdtempSync(path.join(os.tmpdir(), 'other-project-'));
  fs.mkdirSync(path.join(otherProject, 'src'), { recursive: true });
  fs.writeFileSync(path.join(otherProject, 'src', 'server.js'), 'setTimeout(() => {}, 30000);\n');

  const dbPath = path.join(dir, 'finance-production.db');
  const pidFile = path.join(dir, 'launcher.pid');
  const env = { PORT: '3458', DATABASE_PATH: dbPath };

  // Spawn ANOTHER project's `node src/server.js` (relative path in another directory).
  const decoy = spawn(process.execPath, ['src/server.js'], { cwd: otherProject, stdio: 'ignore' });
  try {
    assert.ok(isProcessAlive(decoy.pid));
    writePidRecord(pidFile, { pid: decoy.pid, port: 3458, host: '127.0.0.1', startedAt: new Date().toISOString() });

    // Even when /healthz answers (a dashboard started another way), status does not claim the decoy's PID
    // and deletes the stale record; stop NEVER signals the decoy.
    const healthyFetch = async () => ({ ok: true, json: async () => ({ ok: true, app: APP_ID, version: '1.1.0' }) });
    const st = await status({
      env,
      readDotenv: false,
      fetchImpl: healthyFetch,
      log: () => {},
    });
    assert.equal(st.running, true);
    assert.equal(st.pid, null, 'status must not attribute a running dashboard to an unrelated PID');
    assert.equal(fs.existsSync(pidFile), false, 'stale record pointing at another project must be deleted');
    assert.equal(isProcessAlive(decoy.pid), true, 'status must never affect another project');

    // Re-write the stale record pointing at the other project's `src/server.js` and verify stop() refuses.
    writePidRecord(pidFile, { pid: decoy.pid, port: 3458, host: '127.0.0.1', startedAt: new Date().toISOString() });
    const stopLogs = [];
    const stoppedOther = await stop({
      env,
      readDotenv: false,
      fetchImpl: healthyFetch,
      log: (l) => stopLogs.push(l),
    });
    assert.equal(stoppedOther.stopped, false);
    assert.equal(stoppedOther.reason, 'not_managed');
    assert.match(stopLogs.join('\n'), /not started by Start Dashboard/i);
    assert.equal(fs.existsSync(pidFile), false, 'stale record must be deleted by stop');
    assert.equal(isProcessAlive(decoy.pid), true, 'stop must NEVER signal another project running src/server.js');

    // When nothing answers /healthz either, stop reports not_running.
    writePidRecord(pidFile, { pid: decoy.pid, port: 3458, host: '127.0.0.1', startedAt: new Date().toISOString() });
    const stoppedNone = await stop({
      env,
      readDotenv: false,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      log: () => {},
    });
    assert.equal(stoppedNone.stopped, false);
    assert.equal(stoppedNone.reason, 'not_running');
    assert.equal(isProcessAlive(decoy.pid), true);

    // Where there is no proof (e.g. Windows until PR-03), stop() signals nothing, keeps record, and gives one action.
    writePidRecord(pidFile, { pid: decoy.pid, port: 3458, host: '127.0.0.1', startedAt: new Date().toISOString() });
    let killCalls = 0;
    await assert.rejects(
      () =>
        stop({
          env,
          readDotenv: false,
          verifyOwner: () => 'unknown',
          killProcess: () => {
            killCalls += 1;
          },
          log: () => {},
        }),
      (err) => {
        assertOneProblemOneAction(err, 'STOP_UNSUPPORTED');
        return true;
      }
    );
    assert.equal(killCalls, 0, 'stop must signal nothing when ownership cannot be proved');
    assert.equal(fs.existsSync(pidFile), true, 'unverified record should not be silently deleted');
  } finally {
    try {
      decoy.kill('SIGKILL');
    } catch {
      // Ignore if already gone.
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(otherProject, { recursive: true, force: true });
  }
});

test('src/server.js exits non-zero when its port is already in use', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-busy-port-'));
  try {
    const res = spawnSync(process.execPath, ['src/server.js'], {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PORT: String(busyPort),
        HOST: '127.0.0.1',
        DATABASE_PATH: path.join(dir, 'finance-production.db'),
        UPDATE_CHECK: 'false',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(res.status, 0, 'server must exit non-zero when port is occupied');
    assert.match(res.stderr, /Could not start Personal Finance Dashboard/);
  } finally {
    blocker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launch starts the real server with minimal env and no .env, records PID, reports --status, and stops with --stop', async () => {
  const tmpSrv = net.createServer();
  await new Promise((resolve) => tmpSrv.listen(0, '127.0.0.1', resolve));
  const port = tmpSrv.address().port;
  tmpSrv.close();

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-e2e-'));
  const dbPath = path.join(tempDataDir, 'finance-production.db');
  const opened = [];
  const env = { PORT: String(port), HOST: '127.0.0.1', DATABASE_PATH: dbPath, UPDATE_CHECK: 'false' };

  try {
    const started = await launch({
      env,
      readDotenv: false,
      open: true,
      openUrl: (u) => opened.push(u),
      log: () => {},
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

    const st = await status({ env, readDotenv: false, log: () => {} });
    assert.equal(st.running, true);
    assert.equal(st.pid, started.pid);
    assert.equal(st.health.ok, true);

    const stopped = await stop({ env, readDotenv: false, log: () => {} });
    assert.equal(stopped.stopped, true);
    assert.equal(fs.existsSync(pidFile), false);

    const afterStop = await status({ env, readDotenv: false, log: () => {} });
    assert.equal(afterStop.running, false);
  } finally {
    await stop({ env, readDotenv: false, log: () => {} }).catch(() => {});
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});

test('Start Dashboard.command reports missing and old Node cleanly using deterministic path overrides', (t) => {
  if (process.platform === 'win32') {
    t.skip('Start Dashboard.command is for macOS and Linux');
    return;
  }

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'start-cmd-'));
  try {
    // 1. Node missing completely (deterministic empty override; never touches real Node or data/).
    const missingRes = spawnSync('bash', ['Start Dashboard.command', '--no-open'], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHome,
        START_DASHBOARD_NODE_PATHS: '',
        START_DASHBOARD_NO_OPEN: '1',
      },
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
      env: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHome,
        START_DASHBOARD_NODE_PATHS: fakeNode,
        START_DASHBOARD_NO_OPEN: '1',
      },
      encoding: 'utf8',
    });
    assert.equal(oldRes.status, 1);
    assert.match(oldRes.stdout, /Problem: This computer has Node\.js 18\.19\.0/);
    assert.match(oldRes.stdout, /What to do: Download and install Node\.js 22 or newer/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

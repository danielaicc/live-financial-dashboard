import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { createRuntime } from '../src/runtime.js';
import { requireRecentSignIn } from '../src/webAuth.js';
import { createFakePlaid } from './fake-plaid.js';

function mkTmpDir(prefix = 'pfd-runtime-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function loginOn(base, password) {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(res.status, 200, `expected login to succeed, got ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}

// --- 1. Mode switch, cross-DB session move, step-up clock, ui_settings -------

test('PR-05 (D4, D5, I6): reload switches database, moves all unexpired sessions preserving created_at, copies ui_settings only when empty, and never revives signed-out sessions', async () => {
  const dir = mkTmpDir();
  let clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  const password = 'runtime-test-password-123';

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      WEB_PUBLIC_URL: 'https://dash.example.com',
      APP_PASSWORD: password,
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    createRouteGroups: ({ webLogin }) => ({
      routes: [
        (app) => {
          app.post('/api/test-step-up', requireRecentSignIn(webLogin), (req, res) => {
            res.json({ ok: true });
          });
        },
      ],
      capabilities: { plaidSetup: true },
    }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const localBase = `http://127.0.0.1:${addrs.main.port}`;
    const publicBase = `http://127.0.0.1:${addrs.public.port}`;

    // Verify optional route group & capability from runtime (D12).
    const st0 = await (await fetch(`${localBase}/api/status`)).json();
    assert.equal(st0.capabilities.plaidSetup, true);

    // Seed real-database data and display preferences.
    const accRes = await fetch(`${localBase}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Real Checking', kind: 'checking', institution: 'Real Bank' }),
    });
    assert.equal(accRes.status, 201);
    const uiRes = await fetch(`${localBase}/api/ui-settings/overview-layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { theme: 'real-pref' } }),
    });
    assert.equal(uiRes.status, 200);

    // Two browsers sign in on the public port at T0.
    const cookie1 = await loginOn(publicBase, password);
    const cookie2 = await loginOn(publicBase, password);

    // Advance clock 10 minutes (still within 15-minute step-up window).
    clockMs += 10 * 60 * 1000;

    // Switch settings.json from real -> sandbox and reload.
    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    const rel1 = await runtime.reload();
    assert.equal(rel1.reloaded, true);
    assert.equal(rel1.mode, 'sandbox');
    assert.match(rel1.databasePath, /finance-sandbox\.db$/);

    // Very next request answers from finance-sandbox.db (no Real Checking), and BOTH cookies stay signed in.
    const accAfter1 = await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookie1 } });
    assert.equal(accAfter1.status, 200);
    assert.equal((await accAfter1.json()).accounts.length, 0, 'must now read from sandbox DB');

    const accAfter2 = await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookie2 } });
    assert.equal(accAfter2.status, 200, 'second signed-in browser must remain signed in');

    // Display preference was copied because sandbox DB had none.
    const uiAfter = await (await fetch(`${publicBase}/api/ui-settings/overview-layout`, { headers: { Cookie: cookie1 } })).json();
    assert.deepEqual(uiAfter.value, { theme: 'real-pref' });

    // Step-up check at T0+10m still succeeds; at T0+16m returns 403 REAUTH_REQUIRED (original created_at preserved!).
    const stepOk = await fetch(`${publicBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie1 },
      body: '{}',
    });
    assert.equal(stepOk.status, 200);

    clockMs += 6 * 60 * 1000; // total 16 minutes since sign-in
    const stepExpired = await fetch(`${publicBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie1 },
      body: '{}',
    });
    assert.equal(stepExpired.status, 403);
    assert.equal((await stepExpired.json()).code, 'REAUTH_REQUIRED');

    // Change ui_settings in sandbox to verify switching back does NOT overwrite real's existing ui_settings.
    await fetch(`${localBase}/api/ui-settings/overview-layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { theme: 'sandbox-pref' } }),
    });

    // Browser 1 signs out in sandbox.
    const logoutRes = await fetch(`${publicBase}/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie1 },
      body: '{}',
    });
    assert.equal(logoutRes.status, 200);

    // Switch back to real mode.
    runtime.store.update((s) => {
      s.mode = 'real';
    });
    const rel2 = await runtime.reload();
    assert.equal(rel2.reloaded, true);
    assert.equal(rel2.mode, 'real');

    // Browser 1 MUST stay signed out (moved session was deleted from real DB on the first swap!).
    const b1Back = await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookie1 } });
    assert.equal(b1Back.status, 401, 'signed-out session must NOT become valid again after switching back');

    // Browser 2 MUST still be signed in and see Real Checking again!
    const b2Back = await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookie2 } });
    assert.equal(b2Back.status, 200);
    const b2Body = await b2Back.json();
    assert.equal(b2Body.accounts.length, 1);
    assert.equal(b2Body.accounts[0].name, 'Real Checking');

    // Real DB kept its own ui_settings (not overwritten by sandbox's).
    const uiReal = await (await fetch(`${localBase}/api/ui-settings/overview-layout`)).json();
    assert.deepEqual(uiReal.value, { theme: 'real-pref' });
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 2. Missing web_sessions / ui_settings tables on both sides --------------

test('PR-05 (D5): switching databases succeeds when neither web_sessions nor ui_settings exists yet on either side', async () => {
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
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
    assert.equal((await fetch(`${base}/api/status`)).status, 200);

    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    const res = await runtime.reload();
    assert.equal(res.reloaded, true);
    assert.equal(res.mode, 'sandbox');
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 3. Sign-in rate limiter survives reloads --------------------------------

test('PR-05 (D5): sign-in rate limiter lives in the runtime and survives reloads', async () => {
  const dir = mkTmpDir();
  const password = 'rate-limit-password-123';
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      WEB_PUBLIC_URL: 'https://dash.example.com',
      APP_PASSWORD: password,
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
    const publicBase = `http://127.0.0.1:${addrs.public.port}`;
    const badLogin = () =>
      fetch(`${publicBase}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password-attempt' }),
      });

    // 9 wrong attempts before reload.
    for (let i = 0; i < 9; i++) {
      assert.equal((await badLogin()).status, 401);
    }

    // Reload into sandbox mode.
    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    await runtime.reload();

    // 10th wrong attempt still 401; 11th must be 429 (count was NOT reset by reload!).
    assert.equal((await badLogin()).status, 401);
    assert.equal((await badLogin()).status, 429);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 4. Failing reload leaves old generation untouched (Invariant I12) -------

test('PR-05 (D5, I12): a failing reload (unopenable DB) leaves the old generation serving and does not break later reloads', async () => {
  const dir = mkTmpDir();
  let failSandboxOpen = true;
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    openDb: (dbPath) => {
      if (failSandboxOpen && dbPath.endsWith('finance-sandbox.db')) {
        throw new Error('SQLITE_CANTOPEN: simulated unwritable database');
      }
      return openDatabase(dbPath);
    },
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const gen1 = runtime.current;

    await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Still Here', kind: 'checking', institution: 'Bank' }),
    });

    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    await assert.rejects(() => runtime.reload(), /SQLITE_CANTOPEN/);

    // Old generation must still be active and serving its database.
    assert.equal(runtime.current, gen1);
    assert.equal(gen1.retired, false);
    assert.equal(gen1.closed, false);
    const accs = await (await fetch(`${base}/api/accounts`)).json();
    assert.equal(accs.accounts.length, 1);
    assert.equal(accs.accounts[0].name, 'Still Here');

    // Fixing the failure allows a later reload to succeed cleanly.
    failSandboxOpen = false;
    const ok = await runtime.reload();
    assert.equal(ok.reloaded, true);
    assert.equal(ok.mode, 'sandbox');
    assert.equal((await (await fetch(`${base}/api/accounts`)).json()).accounts.length, 0);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 5. Request in flight during reload completes before old DB closes -------

test('PR-05 (D5): a request in flight during reload finishes on the old generation before its database closes', async () => {
  const dir = mkTmpDir();
  let enteredHandler;
  const handlerEntered = new Promise((resolve) => {
    enteredHandler = resolve;
  });
  let releaseHandler;
  const handlerGate = new Promise((resolve) => {
    releaseHandler = resolve;
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    createRouteGroups: ({ config, db }) => ({
      routes: [
        (app) => {
          app.get('/api/test-slow', async (req, res) => {
            if (config.mode === 'real') {
              enteredHandler();
              await handlerGate;
            }
            // Query DB after waiting — proves old DB stayed open until this request finished!
            const count = db.prepare('SELECT COUNT(*) FROM accounts').pluck().get();
            res.json({ mode: config.mode, count });
          });
        },
      ],
    }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const gen1 = runtime.current;

    // Start slow request on gen1 (real).
    const slowPromise = fetch(`${base}/api/test-slow`).then((r) => r.json());
    await handlerEntered;

    // Reload into sandbox while slow request is in flight.
    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    const rel = await runtime.reload();
    assert.equal(rel.reloaded, true);
    assert.equal(gen1.retired, true);
    assert.equal(gen1.closed, false, 'old DB must stay open while an in-flight request is active');

    // A new request during this time is immediately served by gen2 (sandbox).
    const fastBody = await (await fetch(`${base}/api/test-slow`)).json();
    assert.equal(fastBody.mode, 'sandbox');

    // Release slow request on gen1 -> finishes cleanly and closes gen1.db.
    releaseHandler();
    const slowBody = await slowPromise;
    assert.equal(slowBody.mode, 'real');
    assert.equal(slowBody.count, 0);

    // Wait one tick for res 'finish' event to close gen1.db.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(gen1.closed, true, 'old DB must close once all in-flight requests finish');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 6. Public port opens and closes dynamically with settings ---------------

test('PR-05 (D5): public web port opens and closes dynamically on reload', async () => {
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      APP_PASSWORD: 'dynamic-public-password',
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
    await runtime.start();
    assert.equal(runtime.addresses().public, null, 'public port starts closed when no publicUrl is configured');

    // Turn publicUrl on via settings.json and reload -> public port opens and enforces sign-in.
    runtime.store.update((s) => {
      s.web.publicUrl = 'https://remote.example.com';
    });
    await runtime.reload();
    const pubAddr = runtime.addresses().public;
    assert.ok(pubAddr && pubAddr.port > 0, 'public port should now be listening');
    const unauth = await fetch(`http://127.0.0.1:${pubAddr.port}/api/status`);
    assert.equal(unauth.status, 401);

    // Turn publicUrl off and reload -> public port closes.
    runtime.store.update((s) => {
      s.web.publicUrl = null;
    });
    await runtime.reload();
    assert.equal(runtime.addresses().public, null, 'public port should close when publicUrl is cleared');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 7. Serialized reload, no-op reload, and D5 step 3 linkGuard order -------

test('PR-05 (D5): reload skips no-ops, serializes concurrent callers, and runs linkGuard in exact step-3 order', async () => {
  const dir = mkTmpDir();
  const events = [];
  let blockNext = false;

  const linkGuard = {
    async pauseLinkWork() {
      events.push('pause');
    },
    async waitForInFlightExchange() {
      events.push('wait');
      await new Promise((r) => setTimeout(r, 25));
    },
    async checkReloadAllowed() {
      events.push('check');
      if (blockNext) {
        const err = new Error('A bank link is in progress.');
        err.code = 'LINK_IN_PROGRESS';
        throw err;
      }
    },
    async onEnterGeneration(gen) {
      events.push(`enter:${gen.id}`);
    },
    async resumeLinkWork() {
      events.push('resume');
    },
  };

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    linkGuard,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    await runtime.start();
    assert.deepEqual(events, ['enter:1']);
    events.length = 0;

    // Unchanged settings -> no-op.
    const noop = await runtime.reload();
    assert.equal(noop.reloaded, false);
    assert.equal(noop.reason, 'unchanged');
    assert.deepEqual(events, []);

    // Refused by linkGuard -> pause -> wait -> check -> resume; generation unchanged.
    blockNext = true;
    await assert.rejects(() => runtime.reload({ force: true }), (err) => err.code === 'LINK_IN_PROGRESS');
    assert.deepEqual(events, ['pause', 'wait', 'check', 'resume']);
    assert.equal(runtime.current.id, 1);

    // Two concurrent forced reloads run strictly one after another (never interleaved).
    blockNext = false;
    events.length = 0;
    const [r1, r2] = await Promise.all([runtime.reload({ force: true }), runtime.reload({ force: true })]);
    assert.equal(r1.generation, 2);
    assert.equal(r2.generation, 3);
    assert.deepEqual(events, [
      'pause', 'wait', 'check', 'enter:2', 'resume',
      'pause', 'wait', 'check', 'enter:3', 'resume',
    ]);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 8. Follow-up syncs re-arm on new gen & rejected bg sync never crashes ---

test('PR-05 (D5): follow-up sync due after reload runs on the new DB (never closed old DB), and rejected background sync does not stop process', async () => {
  const dir = mkTmpDir();
  const syncedOnGen = [];
  let genCount = 0;
  let throwOnSync = false;
  const errorLogs = [];

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'env-client',
      PLAID_SECRET: 'CANARY_NEVER_LOG_SECRET',
      PLAID_ENV: 'sandbox',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    followUpDelaysMs: [60],
    createPlaid: (cfg) => {
      const myGen = ++genCount;
      const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
      const origSync = fake.syncTransactions.bind(fake);
      fake.syncTransactions = async (...args) => {
        syncedOnGen.push(myGen);
        if (throwOnSync) throw new Error('Simulated crash with CANARY_NEVER_LOG_SECRET');
        return origSync(...args);
      };
      return fake;
    },
    log: () => {},
    warn: () => {},
    error: (...args) => errorLogs.push(args.join(' ')),
  });

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const gen1 = runtime.current;

    // Link a bank on gen1 -> schedules follow-up sync in 60ms.
    const exch = await fetch(`${base}/api/link/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicToken: 'public-sandbox-token' }),
    });
    assert.equal(exch.status, 200);
    assert.deepEqual(syncedOnGen, [1], 'initial link sync runs on gen 1');

    // Immediately reload (gen1 timers cancelled, gen1.db closed, gen2 re-arms follow-up sync).
    await runtime.reload({ force: true });
    assert.equal(gen1.closed, true, 'gen1.db must be closed immediately');

    // Wait for follow-up sync to fire on gen2.
    await new Promise((r) => setTimeout(r, 140));
    assert.ok(syncedOnGen.includes(2), `expected follow-up sync to run on gen2 (got ${JSON.stringify(syncedOnGen)})`);
    assert.equal(
      syncedOnGen.filter((g) => g === 1).length,
      1,
      'nothing may run on closed gen1 after reload'
    );

    // Rejected background sync promise (runSyncAll itself rejects) must be caught cleanly:
    // no unhandledRejection, process stays alive, and only error type is logged (no secret).
    throwOnSync = true;
    runtime.current.app.locals.runSyncAll = async () => {
      throw new Error('Simulated crash with CANARY_NEVER_LOG_SECRET');
    };
    await runtime.current.runBackgroundSync('follow-up sync');
    assert.equal(unhandled.length, 0, 'rejected background sync must never trigger unhandledRejection');
    assert.deepEqual(errorLogs, ['[follow-up sync] failed: Error']);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 9. Reload waits for a sync in progress and reconciles MCP port ----------

test('PR-05 (D5): reload waits for an in-progress sync to finish before swapping, and opens/closes MCP port dynamically', async () => {
  const dir = mkTmpDir();
  const env = {
    PORT: '0',
    HOST: '127.0.0.1',
    MCP_ENABLED: 'false',
    MCP_PORT: '0',
    APP_PASSWORD: 'mcp-reload-password-123',
    PLAID_CLIENT_ID: 'env-client',
    PLAID_SECRET: 'env-secret',
    PLAID_ENV: 'sandbox',
    SYNC_INTERVAL_HOURS: '0',
    UPDATE_CHECK: 'false',
  };

  let syncStarted;
  const syncStartedPromise = new Promise((resolve) => {
    syncStarted = resolve;
  });
  let finishSync;
  const syncGate = new Promise((resolve) => {
    finishSync = resolve;
  });
  let syncFinishedBeforeSwap = false;

  const runtime = createRuntime({
    env,
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => {
      const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
      const origSync = fake.syncTransactions.bind(fake);
      fake.syncTransactions = async (...args) => {
        syncStarted();
        await syncGate;
        syncFinishedBeforeSwap = true;
        return origSync(...args);
      };
      return fake;
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal(runtime.addresses().mcp, null, 'MCP starts off');

    // Seed a connection so /api/sync actually calls syncTransactions.
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'sandbox', 'item-sync-wait', 'tok-sync-wait', 'Wait Bank')`
      )
      .run();

    // Start an HTTP sync that pauses mid-flight.
    const syncReq = fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    await syncStartedPromise;

    // Trigger reload turning MCP on while sync is in progress.
    env.MCP_ENABLED = 'true';
    let reloadDone = false;
    const reloadPromise = runtime.reload().then((res) => {
      reloadDone = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(reloadDone, false, 'reload must wait for the in-progress sync to finish before swapping');

    finishSync();
    const [syncRes, relRes] = await Promise.all([syncReq, reloadPromise]);
    assert.equal(syncRes.status, 200);
    assert.equal(syncFinishedBeforeSwap, true);
    assert.equal(relRes.reloaded, true);

    // MCP port is now listening.
    const mcpAddr = runtime.addresses().mcp;
    assert.ok(mcpAddr && mcpAddr.port > 0, 'MCP port should open after reload');
    const mcpHome = await fetch(`http://127.0.0.1:${mcpAddr.port}/`);
    assert.equal(mcpHome.status, 200);

    // Turning MCP back off closes the MCP port cleanly.
    env.MCP_ENABLED = 'false';
    await runtime.reload();
    assert.equal(runtime.addresses().mcp, null, 'MCP port should close after reload');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 10. Environment-only startup behaves identically to today ---------------

test('PR-05: starting with only environment settings (no settings.json) behaves identically to today', async () => {
  const dir = mkTmpDir();
  const dbPath = path.join(dir, 'custom.db');
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_PATH: dbPath,
      PLAID_CLIENT_ID: 'env-client',
      PLAID_SECRET: 'env-secret',
      PLAID_ENV: 'sandbox',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const st = await (await fetch(`${base}/api/status`)).json();
    assert.equal(st.environment, 'sandbox');
    assert.equal(st.plaidEnabled, true);
    assert.equal(fs.existsSync(path.join(dir, 'settings.json')), false, 'must not create settings.json');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

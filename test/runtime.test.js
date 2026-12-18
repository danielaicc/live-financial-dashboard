import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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

test('PR-05 (D4, D5, I6): reload switches database, moves all unexpired sessions preserving created_at, copies ui_settings only when empty, and never revives signed-out sessions', { timeout: 15_000 }, async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 2. Missing web_sessions / ui_settings tables on both sides --------------

test('PR-05 (D5): switching databases succeeds when neither web_sessions nor ui_settings exists yet on either side', { timeout: 15_000 }, async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 3. Sign-in rate limiter survives reloads --------------------------------

test('PR-05 (D5): sign-in rate limiter lives in the runtime and survives reloads', { timeout: 15_000 }, async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 4. Failing reload leaves old generation untouched (Invariant I12) -------

test('PR-05 (D5, I12): a failing reload (unopenable DB) leaves the old generation serving and does not break later reloads', { timeout: 15_000 }, async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 5. Request in flight during reload completes before old DB closes -------

test('PR-05 (D5): a request in flight during reload finishes on the old generation before its database closes', { timeout: 15_000 }, async (t) => {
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
    createRouteGroups: ({ mode, db }) => ({
      routes: [
        (app) => {
          app.get('/api/test-slow', async (req, res) => {
            if (mode === 'real') {
              enteredHandler();
              await handlerGate;
            }
            // Query DB after waiting — proves old DB stayed open until this request finished!
            const count = db.prepare('SELECT COUNT(*) FROM accounts').pluck().get();
            res.json({ mode, count });
          });
        },
      ],
    }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    releaseHandler?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    releaseHandler?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 6. Public port opens and closes dynamically with settings ---------------

test('PR-05 (D5): public web port opens and closes dynamically on reload', { timeout: 15_000 }, async () => {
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

    // Turn publicUrl off and reload -> public port closes and refuses connections.
    runtime.store.update((s) => {
      s.web.publicUrl = null;
    });
    await runtime.reload();
    assert.equal(runtime.addresses().public, null, 'public port should close when publicUrl is cleared');
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${pubAddr.port}/api/status`),
      'closed public port must refuse new connections'
    );
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 7. Serialized reload, no-op reload, and D5 step 3 linkGuard order -------

test('PR-05 (D5): reload skips no-ops, serializes concurrent callers, and runs linkGuard in exact step-3 order', { timeout: 15_000 }, async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 8. Follow-up syncs re-arm on new gen & rejected bg sync never crashes ---

test('PR-05 (D5): follow-up sync due after reload runs on the new DB (never closed old DB), and rejected background sync does not stop process', { timeout: 15_000 }, async () => {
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
    const sess = await fetch(`${base}/api/link/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(sess.status, 200);
    const { sessionId } = await sess.json();
    const exch = await fetch(`${base}/api/link/sessions/${sessionId}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicToken: 'public-sandbox-token', attemptId: 'att-rt-1' }),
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 9. Reload waits for a sync in progress and reconciles MCP port ----------

test('PR-05 (D5): reload waits for an in-progress sync to finish before swapping, and opens/closes MCP port dynamically', { timeout: 15_000 }, async (t) => {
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
  t.after(async () => {
    finishSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

    // Turning MCP back off closes the MCP port cleanly and refuses connections.
    env.MCP_ENABLED = 'false';
    await runtime.reload();
    assert.equal(runtime.addresses().mcp, null, 'MCP port should close after reload');
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${mcpAddr.port}/`),
      'closed MCP port must refuse new connections'
    );
  } finally {
    finishSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 10. Environment-only startup behaves identically to today ---------------

test('PR-05: starting with only environment settings (no settings.json) behaves identically to today', { timeout: 15_000 }, async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 11. Public listener guard on turn-off, non-blocking reload, and self-reloading public route (Item 1) ---

test('PR-05 (D5): turning public address off refuses a half-sent unauthenticated request on the public listener, never blocks reload on held sockets, and answers a signed-in public route awaiting reload', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const password = 'public-guard-password-123';

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      APP_PASSWORD: password,
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    listenerCloseGraceMs: 400,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    createRouteGroups: ({ reload }) => ({
      routes: [
        (app) => {
          app.post('/api/test-disable-public', async (req, res) => {
            runtime.store.update((s) => {
              s.web.publicUrl = null;
            });
            await reload();
            res.json({ disabled: true });
          });
        },
      ],
    }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  const socketsToDestroy = [];
  try {
    runtime.store.update((s) => {
      s.web.publicUrl = 'https://remote.example.com';
    });
    const addrs = await runtime.start();
    const localBase = `http://127.0.0.1:${addrs.main.port}`;
    const pubPort = addrs.public.port;
    const publicBase = `http://127.0.0.1:${pubPort}`;

    // Seed sensitive account data.
    await fetch(`${localBase}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Private Checking', kind: 'checking', institution: 'Secret Bank' }),
    });

    // (a) Visitor opens a TCP connection on the public port and sends HALF an unauthenticated request.
    const visitorSocket = net.connect(pubPort, '127.0.0.1');
    socketsToDestroy.push(visitorSocket);
    await new Promise((resolve, reject) => {
      visitorSocket.once('connect', resolve);
      visitorSocket.once('error', reject);
    });
    visitorSocket.write(`GET /api/accounts HTTP/1.1\r\nHost: 127.0.0.1:${pubPort}\r\n`);
    await new Promise((r) => setTimeout(r, 40));

    // (b) A second held silent socket on the public port must NOT delay reload().
    const silentSocket = net.connect(pubPort, '127.0.0.1');
    socketsToDestroy.push(silentSocket);
    await new Promise((resolve, reject) => {
      silentSocket.once('connect', resolve);
      silentSocket.once('error', reject);
    });

    // (c) Owner signs in on the public port and calls a route that disables publicUrl and awaits reload().
    const cookie = await loginOn(publicBase, password);
    const t0 = Date.now();
    const disableRes = await fetch(`${publicBase}/api/test-disable-public`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(disableRes.status, 200, 'signed-in public route awaiting reload must be answered');
    assert.deepEqual(await disableRes.json(), { disabled: true });
    assert.ok(elapsedMs < 1500, `reload must not wait for held connections (took ${elapsedMs}ms)`);
    assert.equal(runtime.addresses().public, null);

    // Now the visitor finishes their half-sent unauthenticated request on the already-open socket.
    let visitorResponse = '';
    visitorSocket.on('data', (chunk) => {
      visitorResponse += chunk.toString('utf8');
    });
    const visitorClosed = new Promise((resolve) => {
      visitorSocket.once('close', resolve);
      visitorSocket.once('error', resolve);
    });
    try {
      visitorSocket.write('\r\n');
    } catch {
      // Socket may already be closed; that also guarantees no data leaked.
    }
    await Promise.race([visitorClosed, new Promise((r) => setTimeout(r, 600))]);
    assert.doesNotMatch(visitorResponse, /Private Checking/, 'unauthenticated visitor must NEVER receive account data');
    if (visitorResponse) {
      assert.match(visitorResponse, /^HTTP\/1\.1 (?:401|503)/, `expected 401 or 503, got: ${visitorResponse.slice(0, 80)}`);
    }
  } finally {
    for (const s of socketsToDestroy) s.destroy();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 12. Failed reload on taken port leaves zero sessions in target DB (Item 2) ---

test('PR-05 (D5, I6): a failed reload due to a taken port leaves zero session rows in the other database so later sign-outs are never undone', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const password = 'rollback-test-password-123';

  // Reserve a fixed port that we will block during the first mode switch, then release.
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  const env = {
    PORT: '0',
    HOST: '127.0.0.1',
    WEB_PUBLIC_PORT: '0',
    WEB_PUBLIC_URL: 'https://dash.example.com',
    APP_PASSWORD: password,
    SYNC_INTERVAL_HOURS: '0',
    UPDATE_CHECK: 'false',
  };

  const runtime = createRuntime({
    env,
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

    // Two browsers sign in on real mode.
    const cookieA = await loginOn(publicBase, password);
    const cookieB = await loginOn(publicBase, password);

    // Attempt switch to sandbox while targeting the blocked public port -> reload MUST fail.
    env.WEB_PUBLIC_PORT = String(blockedPort);
    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    await assert.rejects(() => runtime.reload(), /Could not start web public port/);

    // Confirm finance-sandbox.db holds ZERO session rows after the failed reload.
    const sandboxPath = path.join(dir, 'finance-sandbox.db');
    if (fs.existsSync(sandboxPath)) {
      const checkDb = openDatabase(sandboxPath);
      try {
        const hasTable = checkDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'web_sessions'").get();
        const count = hasTable ? checkDb.prepare('SELECT COUNT(*) FROM web_sessions').pluck().get() : 0;
        assert.equal(count, 0, 'failed reload must not leave copied sessions in finance-sandbox.db');
      } finally {
        checkDb.close();
      }
    }

    // Browser A signs out while still in real mode.
    const outRes = await fetch(`${publicBase}/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: '{}',
    });
    assert.equal(outRes.status, 200);
    assert.equal((await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookieA } })).status, 401);

    // Free the blocked port and retry the switch to sandbox -> succeeds!
    await new Promise((resolve) => blocker.close(resolve));
    const ok = await runtime.reload();
    assert.equal(ok.reloaded, true);
    assert.equal(ok.mode, 'sandbox');

    const newPublicBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
    assert.equal(
      (await fetch(`${newPublicBase}/api/accounts`, { headers: { Cookie: cookieA } })).status,
      401,
      'Browser A signed out before the successful switch and must STAY signed out'
    );
    assert.equal(
      (await fetch(`${newPublicBase}/api/accounts`, { headers: { Cookie: cookieB } })).status,
      200,
      'Browser B stayed signed in and must remain signed in after the switch'
    );
  } finally {
    try {
      blocker.close();
    } catch {
      // Ignore if already closed.
    }
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 13. Sign-out and sign-in in flight during a DB switch act on the active DB (Item 3, I6) ---

test('PR-05 (D5, I6): a sign-out or sign-in whose body arrives after a DB switch acts on the new active database', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const password = 'inflight-auth-password-123';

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

  function sendSplitPost(port, reqPath, bodyText, extraHeaders = '') {
    return new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1');
      let response = '';
      sock.on('data', (chunk) => {
        response += chunk.toString('utf8');
      });
      const finished = new Promise((resDone) => {
        sock.once('end', () => resDone(response));
        sock.once('close', () => resDone(response));
      });
      sock.once('error', reject);
      sock.once('connect', () => {
        const len = Buffer.byteLength(bodyText, 'utf8');
        sock.write(
          `POST ${reqPath} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Content-Type: application/json\r\n` +
            `Content-Length: ${len}\r\n` +
            `Connection: close\r\n` +
            extraHeaders +
            `\r\n`
        );
        resolve({
          sendBody: () => {
            sock.write(bodyText);
            return finished;
          },
          destroy: () => sock.destroy(),
        });
      });
    });
  }

  try {
    const addrs = await runtime.start();
    const pubPort = addrs.public.port;
    const publicBase = `http://127.0.0.1:${pubPort}`;

    // 1. Sign-out in flight during a real -> sandbox switch:
    const cookieToSignOut = await loginOn(publicBase, password);
    const splitLogout = await sendSplitPost(pubPort, '/logout', '{}', `Cookie: ${cookieToSignOut}\r\n`);
    await new Promise((r) => setTimeout(r, 40));

    // Switch real -> sandbox while /logout is waiting for its body on gen1.
    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    await runtime.reload();

    // Now the /logout body arrives and completes on gen1 -> MUST delete from gen2's DB (sandbox)!
    const logoutRaw = await splitLogout.sendBody();
    assert.match(logoutRaw, /^HTTP\/1\.1 200/);
    assert.match(logoutRaw, /"signedIn":false/);

    const afterLogout = await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookieToSignOut } });
    assert.equal(afterLogout.status, 401, 'sign-out in flight during switch must still sign out on the new database');

    // 2. Mirror case: sign-in in flight during a sandbox -> real switch:
    const splitLogin = await sendSplitPost(pubPort, '/login', JSON.stringify({ password }));
    await new Promise((r) => setTimeout(r, 40));

    runtime.store.update((s) => {
      s.mode = 'real';
    });
    await runtime.reload();

    // Now the /login body arrives and completes on gen2 -> MUST write session into gen3's DB (real)!
    const loginRaw = await splitLogin.sendBody();
    assert.match(loginRaw, /^HTTP\/1\.1 200/);
    const setCookieMatch = loginRaw.match(/Set-Cookie:\s*([^;\r\n]+)/i);
    assert.ok(setCookieMatch, `expected Set-Cookie header in response: ${loginRaw}`);
    const newCookie = setCookieMatch[1];

    const afterLogin = await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: newCookie } });
    assert.equal(afterLogin.status, 200, 'sign-in in flight during switch must remain valid on the new database');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 14. SIGTERM stops real src/server.js within ~2s even with silent/half-sent connections (Item 5) ---

test('PR-05 (D5): src/server.js exits within 2 seconds on SIGTERM even with an open silent connection and half-sent request', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-sigterm-');
  const instanceId = `sigterm-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const child = spawn(process.execPath, ['src/server.js'], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SystemRoot: process.env.SystemRoot,
      PORT: '0',
      HOST: '127.0.0.1',
      DASHBOARD_INSTANCE_ID: instanceId,
      DATABASE_PATH: path.join(dir, 'finance-production.db'),
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const sockets = [];
  t.after(() => {
    for (const s of sockets) s.destroy();
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore if already exited.
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  try {
    // Read the actual bound port from the child's startup banner so there is no
    // TOCTOU gap where another process can grab a pre-probed port.
    let stdoutBuf = '';
    let stderrBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });
    const port = await new Promise((resolve, reject) => {
      const onExit = (code, signal) => {
        reject(new Error(`src/server.js exited before printing port (code=${code}, signal=${signal}): ${stderrBuf}`));
      };
      child.once('exit', onExit);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk;
        const m = stdoutBuf.match(/running at http:\/\/localhost:(\d+)/);
        if (m) {
          child.off('exit', onExit);
          resolve(Number(m[1]));
        }
      });
    });

    // Wait until /healthz answers AND proves it is the exact process this test started.
    let verified = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) {
          const body = await res.json();
          if (body?.ok === true && body?.instance === instanceId) {
            verified = true;
            break;
          }
        }
      } catch {
        // Retry until ready.
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(verified, true, 'must reach /healthz of the child process started by this test');

    // Open a silent spare connection (like a browser keeps open) and a half-sent request.
    const silent = net.connect(port, '127.0.0.1');
    const half = net.connect(port, '127.0.0.1');
    sockets.push(silent, half);
    await Promise.all([
      new Promise((resolve, reject) => {
        silent.once('connect', resolve);
        silent.once('error', reject);
      }),
      new Promise((resolve, reject) => {
        half.once('connect', resolve);
        half.once('error', reject);
      }),
    ]);
    half.write(`GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
    await new Promise((r) => setTimeout(r, 40));

    const t0 = Date.now();
    const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.kill('SIGTERM');
    await exitPromise;
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 2500, `server must exit within ~2s on SIGTERM with silent sockets open (took ${elapsedMs}ms)`);
  } finally {
    for (const s of sockets) s.destroy();
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore if already exited.
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 15. Route-group hook D6 rule 2 and SHA-256 configFingerprint (Item 6) ---

test('PR-05 (D6 rule 2): createRouteGroups receives only narrow secret-free arguments and fingerprint is a SHA-256 digest', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  let seenKeys = null;
  let seenArgs = null;
  const secretValue = 'SUPER_SECRET_CANARY_VALUE_999';

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'client-123',
      PLAID_SECRET: secretValue,
      PLAID_ENV: 'sandbox',
      APP_PASSWORD: 'CANARY_PASSWORD_999',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    createRouteGroups: (args) => {
      seenArgs = args;
      seenKeys = Object.keys(args).sort();
      return { routes: [], capabilities: {} };
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    await runtime.start();
    assert.deepEqual(seenKeys, ['db', 'mode', 'plaid', 'reload', 'services', 'webLogin']);
    assert.equal('diagnostics' in seenArgs.services, false, 'other route groups must not be handed the diagnostics service');
    assert.deepEqual(Object.keys(seenArgs.services), ['plaidSetup']);
    assert.equal('store' in seenArgs, false, 'must NEVER pass settings store to route groups');
    assert.equal('config' in seenArgs, false, 'must NEVER pass resolved config to route groups');
    assert.equal('runtime' in seenArgs, false, 'must NEVER pass runtime object to route groups');
    assert.equal(typeof seenArgs.reload, 'function');
    assert.equal(seenArgs.mode, 'sandbox');

    // Fingerprint must be a 64-char SHA-256 hex digest with no secrets embedded.
    assert.match(runtime.current.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(runtime.current.fingerprint.includes(secretValue), false);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 16. Sync schedule: starts at start, never fires on reload (success or failure), pauses during reload, bound to generation (Item 7 & 8) ---

test('PR-05 (D5): sync schedule runs after initial start delay, never fires a fresh sync on successful or failed reload, pauses during reload, and stays bound to active generation', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir();
  const syncedGens = [];
  const errorLogs = [];
  let genNum = 0;
  let failOpen = false;
  let releaseBlockedSync;
  const syncWaiters = new Set();
  const notifySync = () => {
    for (const check of [...syncWaiters]) check();
  };
  const waitForSync = (predicate, label, timeoutMs = 5000) => {
    if (predicate()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer;
      const check = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        syncWaiters.delete(check);
        resolve();
      };
      timer = setTimeout(() => {
        syncWaiters.delete(check);
        reject(new Error(`Timed out waiting for sync (${label}); syncedGens=${JSON.stringify(syncedGens)}`));
      }, timeoutMs);
      timer.unref?.();
      syncWaiters.add(check);
    });
  };

  const intervalMs = 1000;
  const initialDelayMs = 40;
  let tick2At = 0;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'env-client',
      PLAID_SECRET: 'env-secret',
      PLAID_ENV: 'sandbox',
      // 1000ms interval gives >800ms headroom for reloads under heavy load while keeping the test fast.
      SYNC_INTERVAL_HOURS: String(intervalMs / (60 * 60 * 1000)),
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    syncInitialDelayMs: initialDelayMs,
    openDb: (p) => {
      if (failOpen) throw new Error('SIMULATED_OPEN_FAIL');
      return openDatabase(p);
    },
    createPlaid: (cfg) => {
      const myGen = ++genNum;
      const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
      const origSync = fake.syncTransactions.bind(fake);
      fake.syncTransactions = async (...args) => {
        syncedGens.push(myGen);
        if (myGen === 2 && tick2At === 0) tick2At = Date.now();
        notifySync();
        return origSync(...args);
      };
      return fake;
    },
    log: () => {},
    warn: () => {},
    error: (...args) => errorLogs.push(args.join(' ')),
  });
  t.after(async () => {
    releaseBlockedSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  try {
    await runtime.start();
    // Seed a connection so scheduled sync invokes syncTransactions.
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'sandbox', 'item-sched', 'tok-sched', 'Sched Bank')`
      )
      .run();

    // 1. Initial sync fires after initialDelayMs on gen 1 (event-driven wait).
    await waitForSync(() => syncedGens.length >= 1, 'initial sync on gen 1');
    assert.deepEqual(syncedGens, [1], 'initial scheduled sync must run on gen 1 after start');

    // 2. Successful reload MUST NOT trigger another initialDelayMs sync; next sync stays due at ~intervalMs from tick 1.
    await runtime.reload({ force: true });
    assert.equal(runtime.current.id, 2);
    await new Promise((r) => setTimeout(r, initialDelayMs * 3));
    assert.deepEqual(syncedGens, [1], 'successful reload must NOT start a fresh initial-delay sync');

    // 3. Failed reload MUST NOT trigger another initialDelayMs sync either.
    failOpen = true;
    await assert.rejects(() => runtime.reload({ force: true }), /SIMULATED_OPEN_FAIL/);
    failOpen = false;
    await new Promise((r) => setTimeout(r, initialDelayMs * 3));
    assert.deepEqual(syncedGens, [1], 'failed reload must NOT start a fresh initial-delay sync');

    // 4. Wait (event-driven) for the scheduled interval tick: it must run on active gen 2 (NEVER retired gen 1!).
    await waitForSync(() => syncedGens.includes(2), 'scheduled tick on gen 2');
    assert.ok(syncedGens.includes(2), `expected scheduled tick on active gen 2 (got ${JSON.stringify(syncedGens)})`);
    assert.equal(syncedGens.filter((g) => g === 1).length, 1, 'retired gen 1 must NEVER run another scheduled sync');

    // 5. While reload waits for an in-flight sync across the intervalMs tick boundary, the schedule is paused
    //    (no scheduled tick fires on gen 2 while reload is waiting) and resumes on gen 3 after the swap.
    const countBeforePause = syncedGens.length;
    const blockedSync = new Promise((r) => {
      releaseBlockedSync = r;
    });
    runtime.current.trackSync(blockedSync);
    const reloadWaiting = runtime.reload({ force: true });

    // Wait strictly past the next scheduled tick boundary while reload is paused on blockedSync.
    const waitPastTick = Math.max(150, tick2At + intervalMs + 150 - Date.now());
    await new Promise((r) => setTimeout(r, waitPastTick));
    assert.equal(syncedGens.length, countBeforePause, 'sync schedule must be paused while reload waits for active syncs');

    releaseBlockedSync();
    const afterPause = await reloadWaiting;
    assert.equal(afterPause.reloaded, true);

    // Overdue tick now fires on the newly active generation (3rd createPlaid call) after reload completes.
    await waitForSync(() => syncedGens.includes(3), 'overdue scheduled tick on gen 3');
    assert.ok(syncedGens.includes(3), `expected overdue scheduled tick to resume on new gen (got ${JSON.stringify(syncedGens)})`);
    assert.deepEqual(errorLogs, [], 'no scheduled sync may fail (e.g. an old generation firing on a closed DB)');
  } finally {
    releaseBlockedSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 17. Security wiring through runtime: HOST non-loopback sign-in & ALLOWED_HOSTS (Item 8) ---

test('PR-05: runtime enforces sign-in on main port when HOST is non-loopback and enforces ALLOWED_HOSTS', { timeout: 15_000 }, async () => {
  // (a) Non-loopback HOST requires sign-in on the main port.
  const dir1 = mkTmpDir();
  const rtRemote = createRuntime({
    env: {
      PORT: '0',
      HOST: '0.0.0.0',
      APP_PASSWORD: 'non-loopback-password-123',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir1,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  try {
    const addrs = await rtRemote.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal((await fetch(`${base}/api/status`)).status, 401, 'main port must require sign-in when HOST=0.0.0.0');
    const cookie = await loginOn(base, 'non-loopback-password-123');
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: cookie } })).status, 200);
  } finally {
    await rtRemote.stop();
    fs.rmSync(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // (b) ALLOWED_HOSTS: default/empty refuses unknown Host with 403; '*' accepts any Host.
  const dir2 = mkTmpDir();
  const rtHosts = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      ALLOWED_HOSTS: '',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir2,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  try {
    const addrs = await rtHosts.start();
    const port = addrs.main.port;
    const rawCheck = (hostHeader) =>
      new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1');
        let out = '';
        s.on('data', (c) => {
          out += c.toString('utf8');
        });
        s.once('end', () => resolve(out));
        s.once('error', reject);
        s.once('connect', () => {
          s.write(`GET /api/status HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
        });
      });

    assert.match(await rawCheck('evil.example.com'), /^HTTP\/1\.1 403/, 'empty ALLOWED_HOSTS must refuse unknown Host');
  } finally {
    await rtHosts.stop();
    fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const dir3 = mkTmpDir();
  const rtWildcard = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      ALLOWED_HOSTS: '*',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir3,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  try {
    const addrs = await rtWildcard.start();
    const port = addrs.main.port;
    const out = await new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      let buf = '';
      s.on('data', (c) => {
        buf += c.toString('utf8');
      });
      s.once('end', () => resolve(buf));
      s.once('error', reject);
      s.once('connect', () => {
        s.write(`GET /api/status HTTP/1.1\r\nHost: any.example.com\r\nConnection: close\r\n\r\n`);
      });
    });
    assert.match(out, /^HTTP\/1\.1 200/, 'ALLOWED_HOSTS=* must allow any Host');
  } finally {
    await rtWildcard.stop();
    fs.rmSync(dir3, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 18. stop() called during a reload queues cleanly and leaves no open DB ---

test('PR-05 (D5): stop() called while a reload is in progress waits for the reload and closes the new generation database', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir();
  const openedDbs = [];
  let releaseWait;
  const waitGate = new Promise((r) => {
    releaseWait = r;
  });
  let enteredWait;
  const enteredWaitPromise = new Promise((r) => {
    enteredWait = r;
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    openDb: (p) => {
      const db = openDatabase(p);
      openedDbs.push(db);
      return db;
    },
    linkGuard: {
      async waitForInFlightExchange() {
        enteredWait();
        await waitGate;
      },
    },
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    releaseWait?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  try {
    await runtime.start();
    const gen1 = runtime.current;

    const reloadPromise = runtime.reload({ force: true });
    await enteredWaitPromise;

    let stopFinished = false;
    const stopPromise = runtime.stop().then(() => {
      stopFinished = true;
    });

    // stop() MUST wait for the running reload rather than completing immediately.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stopFinished, false, 'stop() must wait for an in-progress reload before completing');

    releaseWait();
    const [relResult] = await Promise.allSettled([reloadPromise, stopPromise]);
    assert.equal(stopFinished, true);
    assert.equal(relResult.status, 'fulfilled', 'in-flight reload finishes before stop() closes it');
    assert.equal(runtime.current, null);
    assert.equal(gen1.closed, true);
    assert.equal(openedDbs.length, 2, 'reload should have opened a second generation database');
    for (const db of openedDbs) {
      assert.equal(db.open, false, 'every generation database (including the new one) must be closed after stop()');
    }
  } finally {
    releaseWait?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 19. Failing cross-DB copy is all-or-nothing (leaves zero sessions in target DB) ---

test('PR-05 leftover: a failing ui_settings copy leaves zero session rows in the target database', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const password = 'atomic-copy-password-123';
  const sandboxPath = path.join(dir, 'finance-sandbox.db');

  // Pre-create finance-sandbox.db with an empty ui_settings table whose INSERT trigger fails.
  const prepDb = openDatabase(sandboxPath);
  prepDb.exec(`
    CREATE TABLE IF NOT EXISTS ui_settings (
      key        TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TRIGGER fail_ui_insert BEFORE INSERT ON ui_settings
    BEGIN
      SELECT RAISE(ABORT, 'simulated disk full on ui_settings');
    END;
  `);
  prepDb.close();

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
    const localBase = `http://127.0.0.1:${addrs.main.port}`;
    const publicBase = `http://127.0.0.1:${addrs.public.port}`;

    // Seed a display preference and sign in.
    const uiRes = await fetch(`${localBase}/api/ui-settings/overview-layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { theme: 'real-pref' } }),
    });
    assert.equal(uiRes.status, 200);
    const cookie = await loginOn(publicBase, password);

    // Switch real -> sandbox: ui_settings copy fails -> whole copy must roll back!
    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    await assert.rejects(() => runtime.reload(), /simulated disk full on ui_settings/);

    // Target DB must have ZERO session rows.
    const checkDb = openDatabase(sandboxPath);
    try {
      const hasTable = checkDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'web_sessions'").get();
      const count = hasTable ? checkDb.prepare('SELECT COUNT(*) FROM web_sessions').pluck().get() : 0;
      assert.equal(count, 0, 'failed cross-DB copy must roll back web_sessions rows too');
    } finally {
      checkDb.close();
    }

    // Sign out while still in real mode, remove the trigger, and switch again: sign-out must NOT be undone.
    assert.equal(
      (
        await fetch(`${publicBase}/logout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: '{}',
        })
      ).status,
      200
    );

    const fixDb = openDatabase(sandboxPath);
    fixDb.exec('DROP TRIGGER fail_ui_insert');
    fixDb.close();

    const ok = await runtime.reload();
    assert.equal(ok.reloaded, true);
    assert.equal(
      (await fetch(`${publicBase}/api/accounts`, { headers: { Cookie: cookie } })).status,
      401,
      'signed-out session must stay signed out after a later successful switch'
    );
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 20. Nothing after the swap can fail reload() ----------------------------

test('PR-05 leftover: a failure after the swap never rejects reload(), still closes unwanted ports, and restarts the sync schedule', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const password = 'post-swap-password-123';
  const errorLogs = [];
  const syncedGens = [];
  let genNum = 0;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      APP_PASSWORD: password,
      SYNC_INTERVAL_HOURS: String(120 / (60 * 60 * 1000)),
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    syncInitialDelayMs: 60_000,
    createPlaid: (cfg) => {
      const myGen = ++genNum;
      const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
      const origSync = fake.syncTransactions.bind(fake);
      fake.syncTransactions = async (...args) => {
        syncedGens.push(myGen);
        return origSync(...args);
      };
      return fake;
    },
    log: () => {},
    warn: () => {},
    error: (...args) => errorLogs.push(args.join(' ')),
  });

  try {
    runtime.store.update((s) => {
      s.web.publicUrl = 'https://remote.example.com';
      s.plaid.clientId = 'app-client';
      s.plaid.secrets.sandbox = 'app-sandbox-secret';
    });
    const addrs = await runtime.start();
    const oldPubPort = addrs.public.port;
    const publicBase = `http://127.0.0.1:${oldPubPort}`;
    await loginOn(publicBase, password);

    // Force deleteSessionsByHash(oldGen.db, ...) to throw AFTER current = nextGen.
    runtime.current.db.exec(`
      CREATE TRIGGER fail_old_session_delete BEFORE DELETE ON web_sessions
      BEGIN
        SELECT RAISE(ABORT, 'simulated old DB delete failure');
      END;
    `);

    // Switch mode AND turn off publicUrl at the same time.
    runtime.store.update((s) => {
      s.mode = 'sandbox';
      s.web.publicUrl = null;
    });

    const rel = await runtime.reload();
    assert.equal(rel.reloaded, true, 'reload() must resolve even when post-swap cleanup throws');
    assert.equal(rel.mode, 'sandbox');
    assert.equal(runtime.addresses().public, null, 'unwanted public listener must still be closed');
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${oldPubPort}/api/status`),
      'retired public listener must refuse connections even when post-swap cleanup threw'
    );

    // Seed a connection in the new generation and confirm its sync schedule restarted and fires.
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'sandbox', 'item-post-swap', 'tok-post-swap', 'PostSwap Bank')`
      )
      .run();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(syncedGens.includes(2), `expected sync schedule to restart on gen 2 (got ${JSON.stringify(syncedGens)})`);
    assert.ok(
      errorLogs.some((line) => line.includes('[reload] old session cleanup failed:')),
      `expected post-swap error type to be logged (got ${JSON.stringify(errorLogs)})`
    );
    assert.equal(
      errorLogs.some((line) => line.includes('simulated old DB delete failure')),
      false,
      'post-swap error log must contain error type only, not raw message'
    );
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 21. Running sync started during reload keeps old DB open until done -----

test('PR-05 leftover: a sync that starts during reload keeps the old database open until it finishes, then closes it', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir();
  const errorLogs = [];
  let releaseSync;
  const syncGate = new Promise((r) => {
    releaseSync = r;
  });
  let syncStarted;
  const syncStartedPromise = new Promise((r) => {
    syncStarted = r;
  });
  let genCount = 0;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      APP_PASSWORD: 'sync-close-password-123',
      PLAID_CLIENT_ID: 'env-client',
      PLAID_SECRET: 'env-secret',
      PLAID_ENV: 'sandbox',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => {
      const myGen = ++genCount;
      const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
      const origSync = fake.syncTransactions.bind(fake);
      fake.syncTransactions = async (...args) => {
        if (myGen === 1) {
          syncStarted();
          await syncGate;
        }
        return origSync(...args);
      };
      return fake;
    },
    log: () => {},
    warn: () => {},
    error: (...args) => errorLogs.push(args.join(' ')),
  });
  t.after(async () => {
    releaseSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  try {
    await runtime.start();
    const gen1 = runtime.current;
    gen1.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'sandbox', 'item-mid-reload', 'tok-mid-reload', 'MidReload Bank')`
      )
      .run();

    // Arm a follow-up timer that fires right after Step 4 (while Step 6 opens a new public port).
    const origRunSync = gen1.app.locals.runSyncAll;
    let queriedAfterWait = false;
    gen1.app.locals.runSyncAll = async () => {
      const res = await origRunSync();
      // Prove gen1.db is STILL open when sync finishes writing!
      gen1.db.prepare('SELECT COUNT(*) FROM connections').pluck().get();
      queriedAfterWait = true;
      return res;
    };

    // Start a reload that opens a new public port, and trigger gen1.runBackgroundSync right when
    // Step 5 builds gen2 (after Step 4's waitForActiveSyncs already returned).
    let bgSyncPromise = null;
    const origOpen = runtime.store;
    assert.ok(origOpen);
    runtime.store.update((s) => {
      s.web.publicUrl = 'https://remote.example.com';
    });

    // Fire a follow-up sync on gen1 just after waitForActiveSyncs via a 5ms timer while reload runs.
    const reloadPromise = (async () => {
      // Trigger the background sync right after gen1's waitForActiveSyncs resolves (same turn as Step 6 listen).
      const origWait = gen1.waitForActiveSyncs.bind(gen1);
      gen1.waitForActiveSyncs = async (...args) => {
        await origWait(...args);
        bgSyncPromise = gen1.runBackgroundSync('follow-up sync');
      };
      return runtime.reload();
    })();

    await syncStartedPromise;
    const rel = await reloadPromise;
    assert.equal(rel.reloaded, true);
    assert.equal(gen1.retired, true);
    assert.equal(gen1.closed, false, 'old DB must stay open while a sync started mid-reload is still running');

    releaseSync();
    await bgSyncPromise;
    assert.equal(queriedAfterWait, true, 'mid-reload sync must finish against the still-open old DB');
    assert.equal(gen1.closed, true, 'old DB must close immediately once the running sync completes');
    assert.deepEqual(errorLogs, [], 'mid-reload sync must complete without errors');
  } finally {
    releaseSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 22. Item 14: Signed-out session never comes back after a failed old-DB delete ---

test('PR-06 review (Item 14, I6): a signed-out session never returns even when old-DB session deletion failed on an earlier switch', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const password = 'stale-session-password-123';
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'true',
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
    runtime.store.update((s) => {
      s.mode = 'real';
      s.plaid.clientId = 'app-client';
      s.plaid.secrets.sandbox = 'app-sandbox-secret';
    });
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const cookie = await loginOn(base, password);

    runtime.current.db.exec(`
      CREATE TRIGGER fail_session_delete_once BEFORE DELETE ON web_sessions
      BEGIN
        SELECT RAISE(ABORT, 'simulated delete error');
      END;
    `);

    runtime.store.update((s) => {
      s.mode = 'sandbox';
    });
    const r1 = await runtime.reload();
    assert.equal(r1.reloaded, true);

    const prodDb = openDatabase(path.join(dir, 'finance-production.db'));
    try {
      assert.equal(prodDb.prepare('SELECT COUNT(*) FROM web_sessions').pluck().get(), 1, 'stale row remained in old DB');
      prodDb.exec('DROP TRIGGER fail_session_delete_once');
    } finally {
      prodDb.close();
    }

    const outRes = await fetch(`${base}/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    assert.equal(outRes.status, 200);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: cookie } })).status, 401);

    runtime.store.update((s) => {
      s.mode = 'real';
    });
    const r2 = await runtime.reload();
    assert.equal(r2.reloaded, true);
    assert.equal(
      (await fetch(`${base}/api/status`, { headers: { Cookie: cookie } })).status,
      401,
      'signed-out cookie must NEVER come back as 200 after switching back to the old DB'
    );
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 23. Item 17: retire() throwing after swap + HTTP-started sync keeping old DB open ---

test('PR-06 review (Item 17): retire() throwing never rejects reload() and stop() still closes old DB; HTTP-started sync keeps old DB open until done', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir();
  const errorLogs = [];
  let releaseHttpSync;
  const httpSyncGate = new Promise((r) => {
    releaseHttpSync = r;
  });
  let httpSyncEntered;
  const httpSyncEnteredPromise = new Promise((r) => {
    httpSyncEntered = r;
  });
  let genIdx = 0;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'env-client',
      PLAID_SECRET: 'env-secret',
      PLAID_ENV: 'sandbox',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => {
      const myGen = ++genIdx;
      const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
      const origSync = fake.syncTransactions.bind(fake);
      fake.syncTransactions = async (...args) => {
        if (myGen === 1) {
          httpSyncEntered();
          await httpSyncGate;
        }
        return origSync(...args);
      };
      return fake;
    },
    log: () => {},
    warn: () => {},
    error: (...args) => errorLogs.push(args.join(' ')),
  });
  t.after(async () => {
    releaseHttpSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const gen1 = runtime.current;
    gen1.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'sandbox', 'item-http-sync', 'tok-http-sync', 'HttpSync Bank')`
      )
      .run();

    let httpSyncFetch = null;
    const origWait = gen1.waitForActiveSyncs.bind(gen1);
    gen1.waitForActiveSyncs = async (...args) => {
      await origWait(...args);
      httpSyncFetch = fetch(`${base}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      await httpSyncEnteredPromise;
    };

    const reload1 = runtime.reload({ force: true });
    await reload1;
    assert.equal(gen1.closed, false, 'old DB must stay open while HTTP-started /api/sync is running');

    releaseHttpSync();
    const syncRes = await httpSyncFetch;
    assert.equal(syncRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(gen1.closed, true, 'old DB must close once HTTP-started /api/sync finishes');

    const gen2 = runtime.current;
    gen2.retire = () => {
      throw new TypeError('simulated retire boom');
    };
    const rel2 = await runtime.reload({ force: true });
    assert.equal(rel2.reloaded, true);
    assert.ok(errorLogs.some((l) => l.includes('[reload] old generation retire failed: TypeError')));
    assert.equal(errorLogs.some((l) => l.includes('simulated retire boom')), false);

    await runtime.stop();
    assert.equal(gen2.db.open, false, 'stop() must still close gen2 DB even when gen2.retire() threw');
  } finally {
    releaseHttpSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- 24. Issue #57: scheduled sync (activeSyncs) and HTTP sync (getSyncInFlight) each independently count as work in progress ---

test('PR-06 (#57): hasActiveWork independently keeps a retired generation open for activeSyncs alone and for getSyncInFlight alone', { timeout: 15_000 }, async (t) => {
  // (a) activeSyncs alone (inFlight === 0, getSyncInFlight() === null) keeps retired gen open until tracked promise settles.
  {
    const dir = mkTmpDir('pfd-active-syncs-');
    let releaseTracked;
    const trackedGate = new Promise((r) => {
      releaseTracked = r;
    });
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        PLAID_CLIENT_ID: 'env-client',
        PLAID_SECRET: 'env-secret',
        PLAID_ENV: 'sandbox',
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
    t.after(async () => {
      releaseTracked?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    try {
      await runtime.start();
      const gen = runtime.current;
      assert.equal(gen.inFlight, 0);
      assert.equal(gen.app.locals.getSyncInFlight(), null);

      const tracked = gen.trackSync(trackedGate);
      assert.equal(gen.hasActiveWork(), true, 'activeSyncs alone must make hasActiveWork() true');
      gen.retire();
      assert.equal(gen.closed, false, 'retired gen must stay open while activeSyncs is non-empty');

      releaseTracked();
      await tracked;
      assert.equal(gen.hasActiveWork(), false);
      assert.equal(gen.closed, true, 'retired gen must close once activeSyncs empties');
    } finally {
      releaseTracked?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  // (b) getSyncInFlight() alone (inFlight === 0, activeSyncs.size === 0) keeps retired gen open until syncInFlight finishes.
  {
    const dir = mkTmpDir('pfd-http-sync-only-');
    let releaseSync;
    const syncGate = new Promise((r) => {
      releaseSync = r;
    });
    let syncEntered;
    const syncEnteredPromise = new Promise((r) => {
      syncEntered = r;
    });
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        PLAID_CLIENT_ID: 'env-client',
        PLAID_SECRET: 'env-secret',
        PLAID_ENV: 'sandbox',
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      loadDotenv: false,
      dataDir: dir,
      createPlaid: (cfg) => {
        const fake = createFakePlaid({ env: cfg.env, enabled: cfg.enabled });
        const origSync = fake.syncTransactions.bind(fake);
        fake.syncTransactions = async (...args) => {
          syncEntered?.();
          await syncGate;
          return origSync(...args);
        };
        return fake;
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      releaseSync?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    try {
      await runtime.start();
      const gen = runtime.current;
      gen.db
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
           VALUES ('plaid', 'sandbox', 'item-sync-only', 'tok-sync-only', 'SyncOnly Bank')`
        )
        .run();

      // Start app-level sync directly without an HTTP request (inFlight === 0) and without trackSync (activeSyncs.size === 0).
      const syncPromise = gen.app.locals.runSyncAll();
      await syncEnteredPromise;
      assert.equal(gen.inFlight, 0);
      assert.ok(gen.app.locals.getSyncInFlight(), 'getSyncInFlight() must be active');
      assert.equal(gen.hasActiveWork(), true, 'getSyncInFlight() alone must make hasActiveWork() true');

      gen.retire();
      assert.equal(gen.closed, false, 'retired gen must stay open while getSyncInFlight() is active');

      releaseSync();
      await syncPromise;
      assert.equal(gen.hasActiveWork(), false);
      gen.maybeClose();
      assert.equal(gen.closed, true, 'retired gen must close once syncInFlight finishes');
    } finally {
      releaseSync?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

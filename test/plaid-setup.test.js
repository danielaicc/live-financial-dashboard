import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupDatabase, openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { PlaidApiError, REAUTH_ERROR_CODES } from '../src/plaid/client.js';
import { PLAID_LINKS, explainPlaidError } from '../src/plaid/errors.js';
import { createPlaidSetupService } from '../src/plaid/setup.js';
import { dataStatus } from '../src/services/dashboard.js';
import { clientFingerprint } from '../src/settings/store.js';
import { syncConnection } from '../src/services/sync.js';
import { createFakePlaid, createFakePlaidAccount } from './fake-plaid.js';

function mkTmpDir(prefix = 'pfd-plaid-setup-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function jsonReq(base, reqPath, { method = 'GET', body, cookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${reqPath}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function loginOn(base, password) {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

// --- 1. Every row of the key-check table, offline, with the fake factory -----

test('PR-06: key-check table covers every outcome offline, trims quotes, validates inputs, and checks swapped hint', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  let clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  const fakeAcct = createFakePlaidAccount({
    clientId: '1234567890abcdef12345678', // 24 hex
    sandboxSecret: 'abcdef1234567890abcdef12345678', // 30 hex
    productionSecret: 'fedcba0987654321fedcba09876543',
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const postKeys = (body) => jsonReq(base, '/api/setup/plaid/keys', { method: 'POST', body });

    // Input validation BEFORE any network call: empty, >200 chars, control chars.
    const callsBefore = fakeAcct.state.calls.length;
    assert.equal((await postKeys({ clientId: '   ', secret: 'abc', expect: 'sandbox' })).status, 400);
    assert.equal((await postKeys({ clientId: 'abc', secret: '', expect: 'sandbox' })).status, 400);
    assert.equal((await postKeys({ clientId: 'a'.repeat(201), secret: 'abc', expect: 'sandbox' })).status, 400);
    assert.equal((await postKeys({ clientId: 'abc', secret: 'bad\nsecret', expect: 'sandbox' })).status, 400);
    assert.equal((await postKeys({ clientId: 'abc', secret: 'xyz', expect: 'staging' })).status, 400);
    assert.equal(fakeAcct.state.calls.length, callsBefore, 'invalid input must be rejected before calling Plaid');

    // Row: INVALID_API_KEYS -> accepted in other environment -> SECRET_IS_FOR_OTHER_ENVIRONMENT (both directions).
    const prodInSandbox = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.productionSecret,
      expect: 'sandbox',
    });
    assert.equal(prodInSandbox.status, 422);
    assert.equal(prodInSandbox.headers.get('cache-control'), 'no-store');
    assert.equal(prodInSandbox.json.ok, false);
    assert.equal(prodInSandbox.json.outcome, 'SECRET_IS_FOR_OTHER_ENVIRONMENT');
    assert.match(prodInSandbox.json.help.title, /Production/i);
    assert.match(prodInSandbox.json.help.action, /Sandbox/i);
    assert.equal(runtime.store.read().plaid.secrets.production, null, 'wrong-env secret must never be saved for later');

    const sandboxInProd = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.sandboxSecret,
      expect: 'production',
    });
    assert.equal(sandboxInProd.status, 422);
    assert.equal(sandboxInProd.json.outcome, 'SECRET_IS_FOR_OTHER_ENVIRONMENT');
    assert.match(sandboxInProd.json.help.title, /Sandbox/i);
    assert.match(sandboxInProd.json.help.action, /Production/i);

    // Row: INVALID_API_KEYS -> not accepted in either -> KEYS_NOT_RECOGNISED (and swapped hint!).
    const swapped = await postKeys({
      clientId: fakeAcct.account.sandboxSecret, // 30 hex
      secret: fakeAcct.account.clientId, // 24 hex
      expect: 'sandbox',
    });
    assert.equal(swapped.status, 422);
    assert.equal(swapped.json.outcome, 'KEYS_NOT_RECOGNISED');
    assert.match(swapped.json.help.action, /swapped/i);

    // Row: UNAUTHORIZED_ENVIRONMENT on Production -> PRODUCTION_NOT_APPROVED_YET.
    fakeAcct.account.productionApproved = false;
    const unapproved = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.productionSecret,
      expect: 'production',
    });
    assert.equal(unapproved.status, 422);
    assert.equal(unapproved.json.outcome, 'PRODUCTION_NOT_APPROVED_YET');
    assert.equal(unapproved.json.help.link, PLAID_LINKS.trial);
    fakeAcct.account.productionApproved = true;

    // Row: PLAID_UNREACHABLE.
    fakeAcct.state.unreachable = true;
    const unreach = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.sandboxSecret,
      expect: 'sandbox',
    });
    assert.equal(unreach.status, 422);
    assert.equal(unreach.json.outcome, 'PLAID_UNREACHABLE');
    fakeAcct.state.unreachable = false;

    // Row: RATE_LIMIT_EXCEEDED -> TRY_AGAIN_LATER.
    fakeAcct.state.rateLimited = true;
    const rateLim = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.sandboxSecret,
      expect: 'sandbox',
    });
    assert.equal(rateLim.status, 422);
    assert.equal(rateLim.json.outcome, 'TRY_AGAIN_LATER');
    fakeAcct.state.rateLimited = false;

    // Advance clock past 10-minute window to continue checking remaining rows.
    clockMs += 11 * 60 * 1000;

    // Row: Anything else -> PLAID_ERROR with Plaid code and request_id.
    fakeAcct.state.customError = { code: 'INTERNAL_SERVER_ERROR', message: 'Boom', requestId: 'req-xyz-789' };
    const otherErr = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.sandboxSecret,
      expect: 'sandbox',
    });
    assert.equal(otherErr.status, 422);
    assert.equal(otherErr.json.outcome, 'PLAID_ERROR');
    assert.equal(otherErr.json.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(otherErr.json.request_id, 'req-xyz-789');
    fakeAcct.state.customError = null;

    // Row: INVALID_PRODUCT naming transactions -> TRANSACTIONS_NOT_ENABLED (not saved).
    fakeAcct.account.enabledProducts = ['liabilities'];
    const noTxn = await postKeys({
      clientId: fakeAcct.account.clientId,
      secret: fakeAcct.account.sandboxSecret,
      expect: 'sandbox',
    });
    assert.equal(noTxn.status, 422);
    assert.equal(noTxn.json.outcome, 'TRANSACTIONS_NOT_ENABLED');
    assert.equal(runtime.store.read().plaid.secrets.sandbox, null);

    // Row: INVALID_PRODUCT naming only liabilities -> retry without it -> VALID_WITHOUT_CARD_DETAILS (saved).
    fakeAcct.account.enabledProducts = ['transactions'];
    const noLiab = await postKeys({
      clientId: `  "${fakeAcct.account.clientId}"  `, // surrounding quotes & spaces trimmed
      secret: ` '${fakeAcct.account.sandboxSecret}' `,
      expect: 'sandbox',
    });
    assert.equal(noLiab.status, 200);
    assert.equal(noLiab.json.ok, true);
    assert.equal(noLiab.json.outcome, 'VALID_WITHOUT_CARD_DETAILS');
    assert.equal(noLiab.json.status.products.sandbox.transactions, 'ok');
    assert.equal(noLiab.json.status.products.sandbox.liabilities, 'missing');
    assert.match(noLiab.json.help.action, /Liabilities/i);

    // Row: VALID (with both products enabled) + omitting clientId for Production reuses saved clientId.
    fakeAcct.account.enabledProducts = ['transactions', 'liabilities'];
    const validProd = await postKeys({
      secret: fakeAcct.account.productionSecret,
      expect: 'production',
    });
    assert.equal(validProd.status, 200);
    assert.equal(validProd.json.ok, true);
    assert.equal(validProd.json.outcome, 'VALID');
    assert.equal(validProd.json.status.products.production.transactions, 'ok');
    assert.equal(validProd.json.status.products.production.liabilities, 'ok');
    assert.ok(validProd.json.status.keys.production.verifiedAt);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 2. Self-test: success, failure at each step, clean-up always attempted --

test('PR-06: Sandbox self-test succeeds without touching DB, fails at each step, and always attempts removeItem cleanup', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount();

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    selfTestTimeoutMs: 120,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Save Sandbox keys (auto-runs self-test).
    const saveRes = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: {
        clientId: fakeAcct.account.clientId,
        secret: fakeAcct.account.sandboxSecret,
        expect: 'sandbox',
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.ok, true);
    const byId = Object.fromEntries(saveRes.json.checks.map((c) => [c.id, c]));
    assert.equal(byId.keys.ok, true);
    assert.equal(byId.transactions.ok, true);
    assert.equal(byId.liabilities.ok, true);
    assert.equal(byId.test_bank.ok, true);
    assert.equal(byId.read_accounts.ok, true);
    assert.equal(byId.read_accounts.detail, '2 test accounts');
    assert.equal(byId.clean_up.ok, true);
    assert.ok(saveRes.json.status.keys.sandbox.verifiedAt);
    assert.equal(fakeAcct.state.removedTokens.length, 1);

    // Confirm NOTHING was written to any database during self-test.
    assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 0);
    assert.equal(fs.existsSync(path.join(dir, 'finance-sandbox.db')), false);

    // Fail at step 1 (createSandboxPublicToken).
    fakeAcct.state.selfTestFailure = { step: 'createSandboxPublicToken' };
    const f1 = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(f1.status, 422);
    assert.equal(f1.json.ok, false);
    assert.equal(f1.json.checks.find((c) => c.id === 'test_bank').ok, false);

    // Fail at step 2 (exchangePublicToken).
    fakeAcct.state.selfTestFailure = { step: 'exchangePublicToken' };
    const f2 = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(f2.status, 422);
    assert.equal(f2.json.checks.find((c) => c.id === 'test_bank').ok, false);

    // Fail at step 3 (getAccounts) -> removeItem cleanup MUST still run!
    const removedBefore = fakeAcct.state.removedTokens.length;
    fakeAcct.state.selfTestFailure = { step: 'getAccounts' };
    const f3 = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(f3.status, 422);
    assert.equal(f3.json.checks.find((c) => c.id === 'test_bank').ok, true);
    assert.equal(f3.json.checks.find((c) => c.id === 'read_accounts').ok, false);
    assert.equal(f3.json.checks.find((c) => c.id === 'clean_up').ok, true);
    assert.equal(fakeAcct.state.removedTokens.length, removedBefore + 1, 'removeItem must be called even when getAccounts fails');

    // Fail at step 4 (removeItem).
    fakeAcct.state.selfTestFailure = { step: 'removeItem' };
    const f4 = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(f4.status, 422);
    assert.equal(f4.json.checks.find((c) => c.id === 'read_accounts').ok, true);
    assert.equal(f4.json.checks.find((c) => c.id === 'clean_up').ok, false);

    // Timeout enforcement.
    fakeAcct.state.selfTestFailure = null;
    fakeAcct.state.selfTestDelayMs = 250;
    const fTimeout = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(fTimeout.status, 422);
    assert.equal(fTimeout.json.ok, false);
    fakeAcct.state.selfTestDelayMs = 0;

    // Wait for delayed promise to settle cleanly before stopping.
    await new Promise((r) => setTimeout(r, 200));
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 3. Sandbox keys in real mode preserve bank-file data + nextStep table ---

test('PR-06: saving Sandbox keys in real mode preserves bank-file data and mode, and nextStep matches every row of its table', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount();

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Seed a real bank-file account before touching Plaid setup.
    const accRes = await jsonReq(base, '/api/accounts', {
      method: 'POST',
      body: { name: 'My Real Bank File Checking', kind: 'checking', institution: 'Local Bank' },
    });
    assert.equal(accRes.status, 201);

    // Row 1 of nextStep: no verified Sandbox secret -> enter_keys.
    const s0 = await jsonReq(base, '/api/setup/plaid');
    assert.equal(s0.json.managedBy, 'none');
    assert.equal(s0.json.nextStep, 'enter_keys');
    assert.equal(s0.json.mode, 'real');

    // Save Sandbox keys while in real mode -> mode MUST stay real & bank-file account MUST stay intact!
    const sb = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: {
        clientId: fakeAcct.account.clientId,
        secret: fakeAcct.account.sandboxSecret,
        expect: 'sandbox',
      },
    });
    assert.equal(sb.status, 200);
    assert.equal(sb.json.status.managedBy, 'app');
    assert.equal(sb.json.status.mode, 'real', 'saving Sandbox keys must not switch away from real mode');
    // Row 2 of nextStep: Sandbox verified, no verified Production secret -> enter_production_secret.
    assert.equal(sb.json.status.nextStep, 'enter_production_secret');
    const accsAfter = await jsonReq(base, '/api/accounts');
    assert.equal(accsAfter.json.accounts.length, 1);
    assert.equal(accsAfter.json.accounts[0].name, 'My Real Bank File Checking');

    // Go-live refused before Production secret is verified.
    const earlyGoLive = await jsonReq(base, '/api/setup/plaid/go-live', {
      method: 'POST',
      body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true },
    });
    assert.equal(earlyGoLive.status, 409);
    assert.equal(earlyGoLive.json.code, 'PRODUCTION_SECRET_REQUIRED');

    // Save Production secret -> Row 3 of nextStep: go_live.
    const pr = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { secret: fakeAcct.account.productionSecret, expect: 'production' },
    });
    assert.equal(pr.status, 200);
    assert.equal(pr.json.status.nextStep, 'go_live');
    assert.equal(pr.json.status.plaidEnabled, false, 'Production is not active until go-live');

    // Go-live refused for Trial without understoodLifetimeLimit: true.
    const noAck = await jsonReq(base, '/api/setup/plaid/go-live', {
      method: 'POST',
      body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: false },
    });
    assert.equal(noAck.status, 400);
    assert.equal(noAck.json.code, 'LIFETIME_LIMIT_ACK_REQUIRED');

    // Go-live succeeds -> Row 4 of nextStep: done.
    const live = await jsonReq(base, '/api/setup/plaid/go-live', {
      method: 'POST',
      body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: true },
    });
    assert.equal(live.status, 200);
    assert.equal(live.json.status.nextStep, 'done');
    assert.equal(live.json.status.plaidEnabled, true);
    assert.equal(live.json.status.plan, 'trial');
    assert.ok(live.json.status.liveSince);
    assert.equal(live.json.status.connections.limit, 10);

    // /api/status reports mode and capabilities.plaidSetup: true.
    const st = await jsonReq(base, '/api/status');
    assert.equal(st.json.mode, 'real');
    assert.equal(st.json.capabilities.plaidSetup, true);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 4. Environment-managed keys: every write route refuses; status correct ---

test('PR-06: environment-managed keys make status read-only (nextStep done) and refuse every Plaid write route', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount();

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: fakeAcct.account.clientId,
      PLAID_SECRET: fakeAcct.account.productionSecret,
      PLAID_ENV: 'production',
      PLAID_CONNECTION_LIMIT: '7',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    const st = await jsonReq(base, '/api/setup/plaid');
    assert.equal(st.status, 200);
    assert.equal(st.json.managedBy, 'environment');
    assert.ok(st.json.lockedReason);
    assert.equal(st.json.nextStep, 'done');
    assert.equal(st.json.clientIdHint, fakeAcct.account.clientId.slice(-4));
    assert.equal(st.json.connections.limit, 7);

    const writeCalls = [
      ['/api/setup/plaid/keys', { clientId: 'x', secret: 'y', expect: 'sandbox' }],
      ['/api/setup/plaid/self-test', {}],
      ['/api/setup/plaid/plan', { plan: 'paid' }],
      ['/api/setup/plaid/go-live', { plan: 'paid', backup: 'skipped', understoodLifetimeLimit: true }],
      ['/api/setup/plaid/mode', { mode: 'sandbox' }],
      ['/api/setup/plaid/remove', { which: 'all', confirm: true }],
    ];
    for (const [p, body] of writeCalls) {
      const r = await jsonReq(base, p, { method: 'POST', body });
      assert.equal(r.status, 409, `expected 409 for env-managed ${p}, got ${r.status}`);
      assert.equal(r.json.code, 'MANAGED_BY_ENVIRONMENT');
    }
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 5. Different client_id, confirmation, clearing other secret & liveSince, remove ---

test('PR-06: different client_id with Production connections requires confirm REPLACE and clears other secret and liveSince; remove keeps connections', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount({
    clientId: 'acct-one-1111',
    sandboxSecret: 'sb-one-secret',
    productionSecret: 'pr-one-secret',
  });
  fakeAcct.addAccount({
    clientId: 'acct-two-2222',
    sandboxSecret: 'sb-two-secret',
    productionSecret: 'pr-two-secret',
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Set up account 1 (sandbox + production + go-live) and link a Production bank.
    assert.equal((await jsonReq(base, '/api/setup/plaid/keys', { method: 'POST', body: { clientId: 'acct-one-1111', secret: 'sb-one-secret', expect: 'sandbox' } })).status, 200);
    assert.equal((await jsonReq(base, '/api/setup/plaid/keys', { method: 'POST', body: { secret: 'pr-one-secret', expect: 'production' } })).status, 200);
    assert.equal((await jsonReq(base, '/api/setup/plaid/go-live', { method: 'POST', body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true } })).status, 200);
    assert.equal((await jsonReq(base, '/api/link/exchange', { method: 'POST', body: { publicToken: 'pub-acct-1' } })).status, 200);

    // Attempt switching to account 2 without confirm -> 409 KEYS_BELONG_TO_ANOTHER_ACCOUNT.
    const refused = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'acct-two-2222', secret: 'sb-two-secret', expect: 'sandbox' },
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.outcome, 'KEYS_BELONG_TO_ANOTHER_ACCOUNT');

    // Confirm with confirm: "REPLACE" -> succeeds, clears Production secret & liveSince, reports cleared!
    const replaced = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'acct-two-2222', secret: 'sb-two-secret', expect: 'sandbox', confirm: 'REPLACE' },
    });
    assert.equal(replaced.status, 200);
    assert.ok(replaced.json.cleared.includes('production_secret'));
    assert.ok(replaced.json.cleared.includes('live_since'));
    assert.equal(replaced.json.status.keys.production.saved, false);
    assert.equal(replaced.json.status.keys.production.verifiedAt, null);
    assert.equal(replaced.json.status.liveSince, null);
    assert.equal(replaced.json.status.plaidEnabled, false);
    assert.equal(replaced.json.status.clientIdHint, '2222');

    // Switching back to account 1 with Production secret clears Sandbox secret too.
    const prod2 = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'acct-two-2222', secret: 'pr-two-secret', expect: 'production' },
    });
    assert.equal(prod2.status, 200);
    assert.equal(prod2.json.status.keys.sandbox.saved, true, 'same clientId must keep other env secret');

    // Go live on account 2, then remove Production secret -> clears liveSince and NEVER deletes connections.
    assert.equal((await jsonReq(base, '/api/setup/plaid/go-live', { method: 'POST', body: { plan: 'paid', backup: 'skipped', understoodLifetimeLimit: false } })).status, 200);
    const remProd = await jsonReq(base, '/api/setup/plaid/remove', {
      method: 'POST',
      body: { which: 'production', confirm: true },
    });
    assert.equal(remProd.status, 200);
    assert.equal(remProd.json.status.keys.production.saved, false);
    assert.equal(remProd.json.status.liveSince, null);
    assert.equal(remProd.json.status.keys.sandbox.saved, true);
    assert.equal(
      runtime.current.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(),
      1,
      'removing keys must NEVER delete connection rows'
    );

    // Remove all -> clears client_id too.
    const remAll = await jsonReq(base, '/api/setup/plaid/remove', {
      method: 'POST',
      body: { which: 'all', confirm: true },
    });
    assert.equal(remAll.status, 200);
    assert.equal(remAll.json.status.managedBy, 'none');
    assert.equal(remAll.json.status.clientIdHint, null);
    assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 1);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 6. Step-up (D9): empty slot vs overwrite/change/remove, remote vs local -

test('PR-06 (D9): filling empty key slots needs no step-up; overwriting, changing client_id, and removing require recent sign-in remotely but not locally', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  let clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  const password = 'step-up-plaid-password-123';
  const fakeAcct = createFakePlaidAccount({
    clientId: 'stepup-client-1',
    sandboxSecret: 'stepup-sb-1',
    productionSecret: 'stepup-pr-1',
  });
  fakeAcct.addAccount({
    clientId: 'stepup-client-2',
    sandboxSecret: 'stepup-sb-2',
    productionSecret: 'stepup-pr-2',
  });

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
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const localBase = `http://127.0.0.1:${addrs.main.port}`;
    const remoteBase = `http://127.0.0.1:${addrs.public.port}`;

    // Remote browser signs in, then waits 20 minutes (> 15-minute step-up window).
    const staleCookie = await loginOn(remoteBase, password);
    clockMs += 20 * 60 * 1000;

    // 1. Filling empty Sandbox slot with stale remote session -> ALLOWED (no step-up).
    const firstSb = await jsonReq(remoteBase, '/api/setup/plaid/keys', {
      method: 'POST',
      cookie: staleCookie,
      body: { clientId: 'stepup-client-1', secret: 'stepup-sb-1', expect: 'sandbox' },
    });
    assert.equal(firstSb.status, 200);

    // 2. Filling empty Production slot (same clientId) with stale remote session -> ALLOWED.
    const firstPr = await jsonReq(remoteBase, '/api/setup/plaid/keys', {
      method: 'POST',
      cookie: staleCookie,
      body: { secret: 'stepup-pr-1', expect: 'production' },
    });
    assert.equal(firstPr.status, 200);

    // 3. Overwriting already-saved Sandbox secret with stale remote session -> 403 REAUTH_REQUIRED.
    const overwrite = await jsonReq(remoteBase, '/api/setup/plaid/keys', {
      method: 'POST',
      cookie: staleCookie,
      body: { clientId: 'stepup-client-1', secret: 'stepup-sb-1', expect: 'sandbox' },
    });
    assert.equal(overwrite.status, 403);
    assert.equal(overwrite.json.code, 'REAUTH_REQUIRED');

    // 4. Changing client_id with stale remote session -> 403 REAUTH_REQUIRED.
    const changeClient = await jsonReq(remoteBase, '/api/setup/plaid/keys', {
      method: 'POST',
      cookie: staleCookie,
      body: { clientId: 'stepup-client-2', secret: 'stepup-sb-2', expect: 'sandbox' },
    });
    assert.equal(changeClient.status, 403);
    assert.equal(changeClient.json.code, 'REAUTH_REQUIRED');

    // 5. Removing keys with stale remote session -> 403 REAUTH_REQUIRED.
    const removeStale = await jsonReq(remoteBase, '/api/setup/plaid/remove', {
      method: 'POST',
      cookie: staleCookie,
      body: { which: 'sandbox', confirm: true },
    });
    assert.equal(removeStale.status, 403);
    assert.equal(removeStale.json.code, 'REAUTH_REQUIRED');

    // 6. Local port is ALWAYS exempt (no sign-in or step-up required).
    const localOverwrite = await jsonReq(localBase, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'stepup-client-1', secret: 'stepup-sb-1', expect: 'sandbox' },
    });
    assert.equal(localOverwrite.status, 200);

    // 7. Re-authenticating on remote port allows overwrite and remove.
    const freshCookie = await loginOn(remoteBase, password);
    const removeFresh = await jsonReq(remoteBase, '/api/setup/plaid/remove', {
      method: 'POST',
      cookie: freshCookie,
      body: { which: 'sandbox', confirm: true },
    });
    assert.equal(removeFresh.status, 200);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 7. High-water Production counter & limit rules (D7) ---------------------

test('PR-06 (D7): Production connection counter never drops on delete, ignores other client_id, backfills NULL rows, ignores PLAID_CONNECTION_LIMIT when app-managed, and raises on TRIAL_CONNECTION_LIMIT', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount({
    clientId: 'counter-client-A',
    sandboxSecret: 'sb-A',
    productionSecret: 'pr-A',
  });
  const fpA = clientFingerprint('counter-client-A');
  const fpOther = clientFingerprint('counter-client-OTHER');

  // Pre-seed finance-production.db with:
  // - 1 pre-migration row (plaid_client IS NULL) -> MUST be backfilled to fpA and counted!
  // - 1 row from a different Plaid account (fpOther) -> MUST NOT be counted for fpA!
  const prodDbPath = path.join(dir, 'finance-production.db');
  const seedDb = openDatabase(prodDbPath);
  seedDb
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, plaid_client)
       VALUES ('plaid', 'production', 'item-pre-migration', 'tok-pre', 'Pre Bank', NULL)`
    )
    .run();
  seedDb
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, plaid_client)
       VALUES ('plaid', 'production', 'item-other-client', 'tok-other', 'Other Bank', ?)`
    )
    .run(fpOther);
  seedDb.close();

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      // Must be IGNORED because Plaid keys are app-managed (D2)!
      PLAID_CONNECTION_LIMIT: '3',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    // Configure app-managed Production keys with plan === null -> limit MUST be 10 (ignoring PLAID_CONNECTION_LIMIT=3).
    runtime.store.update((s) => {
      s.plaid.clientId = 'counter-client-A';
      s.plaid.secrets.production = 'pr-A';
      s.plaid.verifiedAt.production = '2026-12-04T12:00:00Z';
      s.plaid.liveSince = '2026-12-04T12:00:00Z';
      s.plaid.plan = null;
    });

    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Verify pre-migration NULL row was backfilled to fpA, while fpOther was untouched!
    const preRow = runtime.current.db
      .prepare(`SELECT plaid_client FROM connections WHERE provider_item_id = 'item-pre-migration'`)
      .get();
    assert.equal(preRow.plaid_client, fpA, 'pre-migration NULL row must be backfilled with current client fingerprint');
    const otherRow = runtime.current.db
      .prepare(`SELECT plaid_client FROM connections WHERE provider_item_id = 'item-other-client'`)
      .get();
    assert.equal(otherRow.plaid_client, fpOther, 'other account row must keep its own fingerprint');

    // Initial used = 1 (pre-migration row only; other client row NOT counted!), limit = 10 (plan: null, ignoring env limit 3).
    const st0 = await jsonReq(base, '/api/setup/plaid');
    assert.equal(st0.json.connections.used, 1);
    assert.equal(st0.json.connections.limit, 10);
    const appSt0 = await jsonReq(base, '/api/status');
    assert.equal(appSt0.json.productionConnectionsUsed, 1);
    assert.equal(appSt0.json.connectionLimit, 10);

    // Link a new Production bank -> used becomes 2 and row records fpA.
    const exch = await jsonReq(base, '/api/link/exchange', {
      method: 'POST',
      body: { publicToken: 'pub-counter-2' },
    });
    assert.equal(exch.status, 200);
    const linkedRow = runtime.current.db
      .prepare('SELECT plaid_client FROM connections WHERE id = ?')
      .get(exch.json.connectionId);
    assert.equal(linkedRow.plaid_client, fpA);
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 2);

    // Delete ALL connection rows from SQLite -> used MUST stay 2 (high-water counter never drops)!
    runtime.current.db.prepare('DELETE FROM connections').run();
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 2);
    assert.equal((await jsonReq(base, '/api/status')).json.productionConnectionsUsed, 2);

    // If Plaid itself answers TRIAL_CONNECTION_LIMIT, raise high-water counter to limit (10) -> next link refused with 409!
    fakeAcct.state.trialLimitReached = true;
    const hitLimit = await jsonReq(base, '/api/link/token', { method: 'POST', body: {} });
    assert.equal(hitLimit.status, 502);
    assert.equal(hitLimit.json.code, 'TRIAL_CONNECTION_LIMIT');
    assert.ok(hitLimit.json.help?.title);
    fakeAcct.state.trialLimitReached = false;

    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 10);
    const blocked = await jsonReq(base, '/api/link/token', { method: 'POST', body: {} });
    assert.equal(blocked.status, 409);

    // Switching plan to "paid" removes the app limit (limit = 0) and lets link tokens proceed.
    const paidRes = await jsonReq(base, '/api/setup/plaid/plan', { method: 'POST', body: { plan: 'paid' } });
    assert.equal(paidRes.status, 200);
    assert.equal(paidRes.json.status.connections.limit, 0);
    const allowedPaid = await jsonReq(base, '/api/link/token', { method: 'POST', body: {} });
    assert.equal(allowedPaid.status, 200);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 8. NO_ACCOUNTS offers Reconnect & plain-language Plaid errors -----------

test('PR-06: NO_ACCOUNTS marks connection needs_reauth (offers Reconnect) and errors include plain-language help', { timeout: 15_000 }, async () => {
  assert.ok(REAUTH_ERROR_CODES.has('NO_ACCOUNTS'));
  const dir = mkTmpDir();
  const fake = createFakePlaid({ env: 'sandbox' });
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'err-client',
      PLAID_SECRET: 'err-secret',
      PLAID_ENV: 'sandbox',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: () => fake,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    const connId = Number(
      runtime.current.db
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
           VALUES ('plaid', 'sandbox', 'item-no-accts', 'tok-no-accts', 'Empty Bank')`
        )
        .run().lastInsertRowid
    );

    fake.errors.getAccounts = [new PlaidApiError('NO_ACCOUNTS', 'No accounts shared', 'ITEM_ERROR')];
    const syncRes = await syncConnection(runtime.current.db, fake, connId);
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.status, 'needs_reauth');

    const st = await jsonReq(base, '/api/status');
    const conn = st.json.connections.find((c) => c.id === connId);
    assert.equal(conn.status, 'needs_reauth');
    assert.equal(conn.status_text, 'The bank shared no accounts');
    assert.match(conn.error_help.action, /Reconnect/);

    // GET /api/plaid/help/:code for known and unknown codes.
    const knownHelp = await jsonReq(base, '/api/plaid/help/NO_ACCOUNTS');
    assert.equal(knownHelp.status, 200);
    assert.equal(knownHelp.headers.get('cache-control'), 'no-store');
    assert.equal(knownHelp.json.title, 'The bank shared no accounts');

    const unknownHelp = await jsonReq(base, '/api/plaid/help/SOME_FUTURE_CODE');
    assert.equal(unknownHelp.status, 200);
    assert.match(unknownHelp.json.title, /SOME_FUTURE_CODE/);

    // PLAID_NOT_CONFIGURED help must not mention .env.
    const notCfg = explainPlaidError('PLAID_NOT_CONFIGURED');
    assert.doesNotMatch(`${notCfg.title} ${notCfg.action}`, /\.env/i);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 9. Advanced settings (linkMode, redirectUri, env refusal, redirectUriToRegister) ---

test('PR-06: advanced saves and clears linkMode and redirectUri, refuses http:// and query strings, refuses env-managed fields, and reports redirectUriToRegister', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      WEB_PUBLIC_URL: 'https://finance.example.com',
      APP_PASSWORD: 'advanced-test-password-123',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    const st0 = await jsonReq(base, '/api/setup/plaid');
    assert.deepEqual(st0.json.advanced, {
      linkMode: 'auto',
      linkModeManagedBy: 'app',
      redirectUri: null,
      redirectUriManagedBy: 'app',
      redirectUriToRegister: 'https://finance.example.com/',
    });

    // Save both values.
    const saved = await jsonReq(base, '/api/setup/plaid/advanced', {
      method: 'POST',
      body: { linkMode: 'hosted', redirectUri: 'https://finance.example.com/' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.status.advanced.linkMode, 'hosted');
    assert.equal(saved.json.status.advanced.redirectUri, 'https://finance.example.com/');

    // Refuse http:// and query strings.
    assert.equal(
      (await jsonReq(base, '/api/setup/plaid/advanced', { method: 'POST', body: { redirectUri: 'http://finance.example.com/' } })).status,
      400
    );
    assert.equal(
      (await jsonReq(base, '/api/setup/plaid/advanced', { method: 'POST', body: { redirectUri: 'https://finance.example.com/?a=1' } })).status,
      400
    );

    // Clear both values.
    const cleared = await jsonReq(base, '/api/setup/plaid/advanced', {
      method: 'POST',
      body: { linkMode: null, redirectUri: null },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.status.advanced.linkMode, 'auto');
    assert.equal(cleared.json.status.advanced.redirectUri, null);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Env-managed advanced fields are refused individually (D2), and redirectUriToRegister is null when no https URL is known.
  const dir2 = mkTmpDir();
  const rtEnv = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_LINK_MODE: 'embedded',
      PLAID_REDIRECT_URI: 'https://env.example.com/oauth',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir2,
    plaidFactory: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  try {
    const addrs = await rtEnv.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    const st = await jsonReq(base, '/api/setup/plaid');
    assert.deepEqual(st.json.advanced, {
      linkMode: 'embedded',
      linkModeManagedBy: 'environment',
      redirectUri: 'https://env.example.com/oauth',
      redirectUriManagedBy: 'environment',
      redirectUriToRegister: null,
    });

    assert.equal((await jsonReq(base, '/api/setup/plaid/advanced', { method: 'POST', body: { linkMode: 'hosted' } })).status, 409);
    assert.equal((await jsonReq(base, '/api/setup/plaid/advanced', { method: 'POST', body: { redirectUri: null } })).status, 409);
  } finally {
    await rtEnv.stop();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

// --- 10. Liabilities auto-fallback and self-heal on /api/link/token ----------

test('PR-06: /api/link/token retries without Liabilities when missing, records missing, and self-heals to ok on later success', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount({
    clientId: 'liab-client-1',
    sandboxSecret: 'liab-sb-1',
    productionSecret: 'liab-pr-1',
    enabledProducts: ['transactions'], // Liabilities initially off!
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    runtime.store.update((s) => {
      s.mode = 'sandbox';
      s.plaid.clientId = 'liab-client-1';
      s.plaid.secrets.sandbox = 'liab-sb-1';
    });
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // 1. Liabilities off at Plaid -> /api/link/token retries without it, succeeds, and records "missing".
    const tok1 = await jsonReq(base, '/api/link/token', { method: 'POST', body: {} });
    assert.equal(tok1.status, 200);
    assert.ok(tok1.json.linkToken);
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.products.sandbox.liabilities, 'missing');

    // 2. User turns Liabilities on at Plaid -> next /api/link/token succeeds on first try and records "ok"!
    fakeAcct.account.enabledProducts = ['transactions', 'liabilities'];
    const tok2 = await jsonReq(base, '/api/link/token', { method: 'POST', body: {} });
    assert.equal(tok2.status, 200);
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.products.sandbox.liabilities, 'ok');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 11. Manual backups survive six automatic ones ---------------------------

test('PR-06: POST /api/backups creates manual copies kept apart from automatic ones so six automatic backups never delete a manual copy', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    const manualRes = await jsonReq(base, '/api/backups', { method: 'POST', body: {} });
    assert.equal(manualRes.status, 200);
    assert.equal(manualRes.headers.get('cache-control'), 'no-store');
    assert.equal(manualRes.json.ok, true);
    assert.match(manualRes.json.filename, /^finance-production-manual-.*\.db$/);
    assert.ok(manualRes.json.createdAt);

    const backupsDir = path.join(dir, 'backups');
    const manualPath = path.join(backupsDir, manualRes.json.filename);
    assert.equal(fs.existsSync(manualPath), true);

    // Run 6 automatic backups -> automatic pool prunes to 5 while manual backup stays intact!
    for (let i = 1; i <= 6; i++) {
      backupDatabase(runtime.current.db, runtime.current.config.databasePath, `auto-${i}`);
    }
    assert.equal(fs.existsSync(manualPath), true, 'manual backup must survive six automatic backups');
    const autoFiles = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith('finance-production-') && !f.startsWith('finance-production-manual-') && f.endsWith('.db'));
    assert.equal(autoFiles.length, 5, 'automatic backups still keep newest 5');

    // Run 5 more manual backups (6 total) -> manual pool prunes to newest 5 without touching automatic backups.
    for (let i = 1; i <= 5; i++) {
      const r = await jsonReq(base, '/api/backups', { method: 'POST', body: {} });
      assert.equal(r.status, 200);
    }
    const manualFiles = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith('finance-production-manual-') && f.endsWith('.db'));
    assert.equal(manualFiles.length, 5, 'manual backups keep their own newest 5');
    const autoFilesAfter = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith('finance-production-') && !f.startsWith('finance-production-manual-') && f.endsWith('.db'));
    assert.equal(autoFilesAfter.length, 5, 'manual backup pruning must not delete automatic backups');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 12. Rate limit on key checks (6 per 10 minutes) -------------------------

test('PR-06: key checks are rate-limited to 6 per 10 minutes across the app and recover after the window', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  let clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  const fakeAcct = createFakePlaidAccount();

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    for (let i = 0; i < 6; i++) {
      const r = await jsonReq(base, '/api/setup/plaid/keys', {
        method: 'POST',
        body: { clientId: 'wrong-id', secret: 'wrong-secret', expect: 'sandbox' },
      });
      assert.equal(r.status, 422, `attempt ${i + 1} should reach Plaid check`);
    }

    const seventh = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
    });
    assert.equal(seventh.status, 429);
    assert.ok(Number(seventh.headers.get('retry-after')) > 0);
    assert.ok(seventh.json.retryAfterSeconds > 0);

    // Advance clock past 10 minutes -> allowed again!
    clockMs += 10 * 60 * 1000 + 1000;
    const eighth = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
    });
    assert.equal(eighth.status, 200);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 13. Atomic save + reload rollback on reload failure ---------------------

test('PR-06: if reload fails during a setup mutation, the previous settings file is restored', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount();
  let blockReload = false;

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    linkGuard: {
      async checkReloadAllowed() {
        if (blockReload) {
          const err = new Error('A real bank link is in progress.');
          err.code = 'LINK_IN_PROGRESS';
          throw err;
        }
      },
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Save initial Sandbox keys cleanly.
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );
    const before = fs.readFileSync(runtime.store.path, 'utf8');

    // Block reload (simulating LINK_IN_PROGRESS) and try to remove keys -> 409 and file restored!
    blockReload = true;
    const rem = await jsonReq(base, '/api/setup/plaid/remove', {
      method: 'POST',
      body: { which: 'all', confirm: true },
    });
    assert.equal(rem.status, 409);
    assert.equal(rem.json.code, 'LINK_IN_PROGRESS');
    assert.equal(fs.readFileSync(runtime.store.path, 'utf8'), before, 'settings file must be restored when reload fails');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 14. Without setup routes (direct createApp / demo): capabilities & plain count ---

test('PR-06 (D7, D12): without setup routes, /api/status reports capabilities.plaidSetup false and plain Production row count', { timeout: 15_000 }, async () => {
  const db = openDatabase(':memory:');
  db.prepare(
    `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, plaid_client)
     VALUES ('plaid', 'production', 'item-direct-1', 'tok-1', 'Bank A', NULL),
            ('plaid', 'production', 'item-direct-2', 'tok-2', 'Bank B', 'deadbeef1234')`
  ).run();

  const app = createApp({
    db,
    plaid: createFakePlaid({ env: 'production' }),
    connectionLimit: 10,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const st = await jsonReq(base, '/api/status');
    assert.equal(st.status, 200);
    assert.equal(st.json.capabilities.plaidSetup, false);
    assert.equal(st.json.mode, 'real');
    assert.equal(st.json.productionConnectionsUsed, 2, 'without a count function, used equals the plain Production row count');
  } finally {
    server.close();
    db.close();
  }
});

// --- 15. Review Item 1: serialized mutations, scoped rollback, honest rollback error, first-save cleanup ---

test('PR-06 (Item 1): serialized settings mutations prevent rollback clobbering concurrent remove, counter bumps, or first-ever save', { timeout: 20_000 }, async (t) => {
  // (a) Failing mode switch A + genuinely overlapping remove-all B -> B succeeds and keys stay removed.
  {
    const dir = mkTmpDir('pfd-item1a-');
    const fakeAcct = createFakePlaidAccount();
    let modeReloadGate = null;
    let modeReloadEntered = null;
    let releaseModeReload = null;
    let blockNextReload = false;

    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: fakeAcct.factory,
      linkGuard: {
        async checkReloadAllowed() {
          if (blockNextReload) {
            blockNextReload = false;
            modeReloadEntered?.();
            await modeReloadGate;
            throw new Error('forced reload failure');
          }
        },
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      releaseModeReload?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    try {
      const addrs = await runtime.start();
      const base = `http://127.0.0.1:${addrs.main.port}`;
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/keys', {
            method: 'POST',
            body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
          })
        ).status,
        200
      );
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/keys', {
            method: 'POST',
            body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.productionSecret, expect: 'production' },
          })
        ).status,
        200
      );
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/go-live', {
            method: 'POST',
            body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true },
          })
        ).status,
        200
      );

      modeReloadGate = new Promise((r) => {
        releaseModeReload = r;
      });
      const enteredPromise = new Promise((r) => {
        modeReloadEntered = r;
      });
      blockNextReload = true;

      const modeSwitchPromise = jsonReq(base, '/api/setup/plaid/mode', {
        method: 'POST',
        body: { mode: 'sandbox' },
      });
      await enteredPromise;

      // Observe when remove-all B actually reaches the server (refuseIfEnvManaged -> store.publicView)
      // BEFORE releasing mode switch A, so without settingsMutationQueue B's store.update would run
      // immediately and A's rollback would clobber B's delete back to the old keys!
      let removeReachedServer;
      const removeReachedPromise = new Promise((r) => {
        removeReachedServer = r;
      });
      const origPublicView = runtime.store.publicView.bind(runtime.store);
      runtime.store.publicView = (...args) => {
        removeReachedServer?.();
        return origPublicView(...args);
      };

      const removePromise = jsonReq(base, '/api/setup/plaid/remove', {
        method: 'POST',
        body: { which: 'all', confirm: true },
      });
      await removeReachedPromise;
      runtime.store.publicView = origPublicView;
      // Give an unqueued B time to execute store.update while A is still paused in reload.
      await new Promise((r) => setTimeout(r, 40));
      releaseModeReload();

      const [modeRes, removeRes] = await Promise.all([modeSwitchPromise, removePromise]);
      assert.equal(modeRes.status, 500);
      assert.equal(removeRes.status, 200);
      assert.equal(removeRes.json.ok, true);
      const saved = runtime.store.read();
      assert.equal(saved.plaid.clientId, null, 'concurrent remove-all must stay removed');
      assert.equal(saved.plaid.secrets.sandbox, null);
      assert.equal(saved.plaid.secrets.production, null);
    } finally {
      releaseModeReload?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // (b) Failing mode switch A + concurrent bank link -> Production counter stays 2 (not rolled back to 1).
  {
    const dir = mkTmpDir('pfd-item1b-');
    const fakeAcct = createFakePlaidAccount();
    let modeReloadGate = null;
    let modeReloadEntered = null;
    let releaseModeReload = null;
    let blockNextReload = false;

    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: fakeAcct.factory,
      linkGuard: {
        async checkReloadAllowed() {
          if (blockNextReload) {
            blockNextReload = false;
            modeReloadEntered?.();
            await modeReloadGate;
            throw new Error('forced mode switch failure');
          }
        },
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      releaseModeReload?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    try {
      const addrs = await runtime.start();
      const base = `http://127.0.0.1:${addrs.main.port}`;
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/keys', {
            method: 'POST',
            body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
          })
        ).status,
        200
      );
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/keys', {
            method: 'POST',
            body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.productionSecret, expect: 'production' },
          })
        ).status,
        200
      );
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/go-live', {
            method: 'POST',
            body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true },
          })
        ).status,
        200
      );

      // Link bank #1 -> counter = 1.
      const fp = clientFingerprint(fakeAcct.account.clientId);
      assert.equal(
        (await jsonReq(base, '/api/link/exchange', { method: 'POST', body: { publicToken: 'pub-1', institutionName: 'Bank 1' } })).status,
        200
      );
      assert.equal(runtime.store.read().counters.productionConnections[fp], 1);

      modeReloadGate = new Promise((r) => {
        releaseModeReload = r;
      });
      const enteredPromise = new Promise((r) => {
        modeReloadEntered = r;
      });
      blockNextReload = true;

      const modeSwitchPromise = jsonReq(base, '/api/setup/plaid/mode', {
        method: 'POST',
        body: { mode: 'sandbox' },
      });
      await enteredPromise;

      // Link bank #2 concurrently while mode switch A is mid-reload -> counter bumps to 2.
      const link2 = await jsonReq(base, '/api/link/exchange', {
        method: 'POST',
        body: { publicToken: 'pub-2', institutionName: 'Bank 2' },
      });
      assert.equal(link2.status, 200);
      assert.equal(runtime.store.read().counters.productionConnections[fp], 2);

      releaseModeReload();
      const modeRes = await modeSwitchPromise;
      assert.equal(modeRes.status, 500);
      assert.equal(runtime.store.read().counters.productionConnections[fp], 2, 'rollback must never revert concurrent Production counter bumps');
      assert.equal(runtime.store.read().mode, 'real', 'mode itself was rolled back cleanly');
    } finally {
      releaseModeReload?.();
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // (c) Unwritable settings during rollback (works even as root and on Windows by replacing settings.json with a directory!) -> error does NOT claim previous settings were restored.
  {
    const dir = mkTmpDir('pfd-item1c-');
    const fakeAcct = createFakePlaidAccount();
    let failAndBreakStore = false;

    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: fakeAcct.factory,
      linkGuard: {
        async checkReloadAllowed() {
          if (failAndBreakStore) {
            failAndBreakStore = false;
            // Replace settings.json with a directory so rollback's store.update fails (EISDIR)
            // deterministically on Linux, macOS, Windows, and even when running as root (uid 0).
            fs.rmSync(runtime.store.path, { force: true });
            fs.mkdirSync(runtime.store.path);
            throw new Error('reload exploded');
          }
        },
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    try {
      const addrs = await runtime.start();
      const base = `http://127.0.0.1:${addrs.main.port}`;
      assert.equal(
        (
          await jsonReq(base, '/api/setup/plaid/keys', {
            method: 'POST',
            body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
          })
        ).status,
        200
      );

      failAndBreakStore = true;
      const failed = await jsonReq(base, '/api/setup/plaid/plan', { method: 'POST', body: { plan: 'paid' } });
      assert.equal(failed.status, 500);
      assert.doesNotMatch(failed.json.error, /Previous settings were restored/i);
      assert.match(failed.json.error, /Restoring the previous settings also failed/i);
    } finally {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // (d) First-ever save rollback leaves no settings.json file behind when no other data exists.
  {
    const dir = mkTmpDir('pfd-item1d-');
    const fakeAcct = createFakePlaidAccount();
    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: fakeAcct.factory,
      linkGuard: {
        async checkReloadAllowed() {
          throw new Error('reload failed on first save');
        },
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    try {
      const addrs = await runtime.start();
      const base = `http://127.0.0.1:${addrs.main.port}`;
      assert.equal(fs.existsSync(runtime.store.path), false);
      const res = await jsonReq(base, '/api/setup/plaid/keys', {
        method: 'POST',
        body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
      });
      assert.equal(res.status, 500);
      assert.equal(fs.existsSync(runtime.store.path), false, 'first-ever save rollback must not leave settings.json behind');
    } finally {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // (e) First-ever save rollback MUST NOT delete settings.json when another writer saved unrelated data meanwhile.
  {
    const dir = mkTmpDir('pfd-item1e-');
    const fakeAcct = createFakePlaidAccount();
    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: fakeAcct.factory,
      linkGuard: {
        async checkReloadAllowed() {
          // Simulate another non-Plaid setting written into the newly created settings.json before reload fails.
          runtime.store.update((s) => {
            s.web.publicUrl = 'https://keep-me.example.com';
          });
          throw new Error('reload failed after unrelated setting was saved');
        },
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    try {
      const addrs = await runtime.start();
      const base = `http://127.0.0.1:${addrs.main.port}`;
      assert.equal(fs.existsSync(runtime.store.path), false);
      const res = await jsonReq(base, '/api/setup/plaid/keys', {
        method: 'POST',
        body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
      });
      assert.equal(res.status, 500);
      assert.equal(fs.existsSync(runtime.store.path), true, 'rollback must NOT delete settings.json that holds other data');
      const after = runtime.store.read();
      assert.equal(after.web.publicUrl, 'https://keep-me.example.com', 'unrelated data must be preserved');
      assert.equal(after.plaid.clientId, null, 'failed Plaid fields must still be rolled back');
      assert.equal(after.plaid.secrets.sandbox, null);
    } finally {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// --- 16. Review Item 2: upgrade from main preserves existing Production count ---

test('PR-06 (Item 2): upgrade from main persists pre-existing Production row count so deleting a row never lowers the counter', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item2-');
  const fakeAcct = createFakePlaidAccount();
  // Seed pre-existing Production database (as from main before PR-06, with plaid_client NULL).
  const seedDb = openDatabase(path.join(dir, 'finance-production.db'));
  seedDb
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, plaid_client)
       VALUES ('plaid', 'production', 'legacy-1', 'tok-1', 'Legacy Bank 1', NULL),
              ('plaid', 'production', 'legacy-2', 'tok-2', 'Legacy Bank 2', NULL),
              ('plaid', 'production', 'legacy-3', 'tok-3', 'Legacy Bank 3', NULL)`
    )
    .run();
  seedDb.close();

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 3);

    // Save keys & go live -> high-water counter is persisted under client fingerprint, so deleting a row never lowers used!
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.productionSecret, expect: 'production' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true },
        })
      ).status,
      200
    );

    const fp = clientFingerprint(fakeAcct.account.clientId);
    assert.equal(runtime.store.read().counters.productionConnections[fp], 3, 'high-water counter must be persisted on upgrade');

    runtime.current.db.prepare(`DELETE FROM connections WHERE provider_item_id = 'legacy-1'`).run();
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 3);
    assert.equal((await jsonReq(base, '/api/status')).json.productionConnectionsUsed, 3);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 17. Review Item 3: corrupt settings.json after startup never breaks /api/status or /api/link/exchange ---

test('PR-06 (Item 3): damaged settings.json after startup does not 500 GET /api/status or POST /api/link/exchange', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item3-');
  const fakeAcct = createFakePlaidAccount();
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.productionSecret, expect: 'production' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true },
        })
      ).status,
      200
    );

    // Corrupt settings.json on disk after startup.
    fs.writeFileSync(runtime.store.path, '{corrupt json', 'utf8');

    const st = await jsonReq(base, '/api/status');
    assert.equal(st.status, 200);

    const ex = await jsonReq(base, '/api/link/exchange', {
      method: 'POST',
      body: { publicToken: 'pub-after-corrupt' },
    });
    assert.equal(ex.status, 200);
    const count = runtime.current.db.prepare('SELECT COUNT(*) FROM connections').pluck().get();
    assert.equal(count, 1, 'connection row must still be saved in SQLite when settings.json is damaged');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 18. Review Item 4: practice mode triggers 0 openDb calls and survives unreadable real DB ---

test('PR-06 (Item 4): practice mode /api/status and /api/setup/plaid trigger 0 openDb calls and tolerate unreadable real DB', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item4-');
  const fakeAcct = createFakePlaidAccount();
  let openDbCalls = 0;

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    openDb: (...args) => {
      openDbCalls++;
      return openDatabase(...args);
    },
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );
    assert.equal((await jsonReq(base, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } })).status, 200);

    openDbCalls = 0;
    for (let i = 0; i < 20; i++) {
      assert.equal((await jsonReq(base, '/api/status')).status, 200);
      assert.equal((await jsonReq(base, '/api/setup/plaid')).status, 200);
    }
    assert.equal(openDbCalls, 0, 'practice mode status calls must not invoke openDb');

    // Corrupt finance-production.db on disk -> both routes still return 200.
    fs.writeFileSync(path.join(dir, 'finance-production.db'), 'not a sqlite file at all', 'utf8');
    assert.equal((await jsonReq(base, '/api/status')).status, 200);
    assert.equal((await jsonReq(base, '/api/setup/plaid')).status, 200);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 19. Review Item 5: POST /api/backups in practice mode backs up real-data DB ---

test('PR-06 (Item 5): POST /api/backups while in practice mode backs up finance-production.db, not finance-sandbox.db', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item5-');
  const fakeAcct = createFakePlaidAccount();
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Insert a recognizable row into real-data DB (finance-production.db).
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'production', 'real-sentinel-1', 'tok-real', 'Real Bank Sentinel')`
      )
      .run();

    // Switch to practice (sandbox) mode and insert a different row there.
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );
    assert.equal((await jsonReq(base, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } })).status, 200);
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'sandbox', 'sb-sentinel-1', 'tok-sb', 'Sandbox Fake Bank')`
      )
      .run();

    const backup = await jsonReq(base, '/api/backups', { method: 'POST', body: {} });
    assert.equal(backup.status, 200);
    assert.match(backup.json.filename, /^finance-production-manual-.*\.db$/);

    const backupDb = openDatabase(path.join(dir, 'backups', backup.json.filename));
    try {
      const names = backupDb
        .prepare('SELECT institution_name FROM connections')
        .all()
        .map((r) => r.institution_name);
      assert.deepEqual(names, ['Real Bank Sentinel']);
    } finally {
      backupDb.close();
    }
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 20. Review Item 6: real timeout across self-test (including late exchange cleanup & hanging removeItem) and key check ---

test('PR-06 (Item 6): self-test and key-check enforce deadline, abort slow calls, and still clean up late-settling exchange tokens', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-item6-');
  const fakeAcct = createFakePlaidAccount();
  let mode = 'normal';
  const removedTokens = [];
  let releaseHang;
  const hangPromise = new Promise((r) => {
    releaseHang = r;
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    selfTestTimeoutMs: 120,
    plaidFactory: (cfg) => {
      const base = fakeAcct.factory(cfg);
      return {
        ...base,
        async createLinkToken(opts) {
          if (mode === 'hang_key_check') {
            await hangPromise;
          }
          return base.createLinkToken(opts);
        },
        async exchangePublicToken(pub, opts) {
          if (mode === 'late_exchange') {
            await new Promise((r) => setTimeout(r, 220));
            return { accessToken: 'late-settled-access-token', itemId: 'late-item-1' };
          }
          return base.exchangePublicToken(pub, opts);
        },
        async removeItem(tok, opts) {
          removedTokens.push(tok);
          if (mode === 'hang_remove') {
            await hangPromise;
          }
          return base.removeItem(tok, opts);
        },
      };
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    releaseHang?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );

    // (a) Slow exchangePublicToken settling after deadline -> responds quickly AND cleans up late token.
    mode = 'late_exchange';
    const t0 = Date.now();
    const lateRes = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(lateRes.status, 422);
    assert.ok(Date.now() - t0 < 1000, 'self-test must return promptly when exchangePublicToken exceeds deadline');
    await new Promise((r) => setTimeout(r, 260));
    assert.ok(removedTokens.includes('late-settled-access-token'), 'late-settling exchange token must still be removed');

    // (b) Hanging removeItem -> self-test still returns within deadline.
    mode = 'hang_remove';
    const t1 = Date.now();
    const hangRemRes = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.ok(Date.now() - t1 < 1000, 'hanging removeItem must not block self-test past deadline');
    assert.equal(hangRemRes.status, 422);

    // (c) Hanging key-check createLinkToken -> returns 422 PLAID_UNREACHABLE within deadline.
    mode = 'hang_key_check';
    const t2 = Date.now();
    const hangKeyRes = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
    });
    assert.ok(Date.now() - t2 < 1000, 'hanging key-check must return within timeout');
    assert.equal(hangKeyRes.status, 422);
    assert.equal(hangKeyRes.json.outcome, 'PLAID_UNREACHABLE');
  } finally {
    releaseHang?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 21. Review Item 7: separate self-test rate limit (6 / 10 min) + 10-min window ---

test('PR-06 (Item 7): self-test has its own 6-per-10-minute rate limit apart from key checks', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item7-');
  let clockMs = Date.UTC(2026, 11, 4, 15, 0, 0);
  const fakeAcct = createFakePlaidAccount();

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' },
        })
      ).status,
      200
    );

    for (let i = 0; i < 6; i++) {
      const r = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
      assert.equal(r.status, 200, `self-test #${i + 1} should succeed`);
    }

    const seventh = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(seventh.status, 429);
    assert.ok(Number(seventh.headers.get('retry-after')) > 0);

    // Key-check bucket is separate and still allowed!
    const keyCheck = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'wrong-id', secret: 'wrong-secret', expect: 'sandbox' },
    });
    assert.equal(keyCheck.status, 422, 'self-test rate limit must not block key checks');

    // 1 minute later -> still 429 (proves 10-minute window).
    clockMs += 60 * 1000;
    assert.equal((await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} })).status, 429);

    // After 10 minutes -> allowed again.
    clockMs += 9 * 60 * 1000 + 1000;
    assert.equal((await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} })).status, 200);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 22. Review Item 8: real Plaid rate-limit shape ---

test('PR-06 (Item 8): real Plaid RATE_LIMIT_EXCEEDED / RATE_LIMIT maps to TRY_AGAIN_LATER and Too many requests help', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item8-');
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: () => ({
      enabled: true,
      async createLinkToken() {
        throw new PlaidApiError('RATE_LIMIT', 'Too many requests', 'RATE_LIMIT_EXCEEDED', 'req-rl-real');
      },
    }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const res = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'any-id', secret: 'any-secret', expect: 'sandbox' },
    });
    assert.equal(res.status, 422);
    assert.equal(res.json.outcome, 'TRY_AGAIN_LATER');

    const help = await jsonReq(base, '/api/plaid/help/RATE_LIMIT');
    assert.equal(help.status, 200);
    assert.equal(help.json.title, 'Too many requests');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 23. Review Item 9: in-queue step-up and other-account re-checks under real overlap ---

test('PR-06 (Item 9): step-up and other-account checks are re-enforced inside the save queue under real overlap', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-item9-');
  let clockMs = Date.UTC(2026, 11, 4, 16, 0, 0);
  const password = 'race-stepup-password-456';
  const fakeAcct = createFakePlaidAccount({
    clientId: 'race-client-1',
    sandboxSecret: 'race-sb-1',
    productionSecret: 'race-pr-1',
  });
  fakeAcct.addAccount({
    clientId: 'race-client-2',
    sandboxSecret: 'race-sb-2',
    productionSecret: 'race-pr-2',
  });

  let barrierMode = null;
  let barrierArrivals = 0;
  let releaseStepUpBarrier = null;
  let stepUpBarrier = null;
  let otherAcctEntered = null;
  let releaseOtherAcct = null;
  let otherAcctGate = null;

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
    plaidFactory: (cfg) => {
      const base = fakeAcct.factory(cfg);
      return {
        ...base,
        async createLinkToken(opts) {
          if (barrierMode === 'stepup' && cfg.env === 'production') {
            barrierArrivals++;
            if (barrierArrivals >= 2) releaseStepUpBarrier?.();
            await stepUpBarrier;
          } else if (barrierMode === 'other_account' && cfg.env === 'production') {
            otherAcctEntered?.();
            await otherAcctGate;
          }
          return base.createLinkToken(opts);
        },
      };
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    releaseStepUpBarrier?.();
    releaseOtherAcct?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  try {
    const addrs = await runtime.start();
    const localBase = `http://127.0.0.1:${addrs.main.port}`;
    const remoteBase = `http://127.0.0.1:${addrs.public.port}`;
    const staleCookie = await loginOn(remoteBase, password);
    clockMs += 20 * 60 * 1000;

    // Fill empty Sandbox slot under race-client-1 (no step-up needed).
    assert.equal(
      (
        await jsonReq(remoteBase, '/api/setup/plaid/keys', {
          method: 'POST',
          cookie: staleCookie,
          body: { clientId: 'race-client-1', secret: 'race-sb-1', expect: 'sandbox' },
        })
      ).status,
      200
    );

    // Changing clientId to race-client-2 while saving into empty Production slot -> 403 REAUTH_REQUIRED!
    const clientChange = await jsonReq(remoteBase, '/api/setup/plaid/keys', {
      method: 'POST',
      cookie: staleCookie,
      body: { clientId: 'race-client-2', secret: 'race-pr-2', expect: 'production' },
    });
    assert.equal(clientChange.status, 403);
    assert.equal(clientChange.json.code, 'REAUTH_REQUIRED');

    // (a) Real overlap for in-queue step-up re-check: hold request A inside createLinkToken until request B
    // ALSO passes the early check and arrives at createLinkToken, then release both!
    barrierArrivals = 0;
    stepUpBarrier = new Promise((r) => {
      releaseStepUpBarrier = r;
    });
    barrierMode = 'stepup';
    const [a, b] = await Promise.all([
      jsonReq(remoteBase, '/api/setup/plaid/keys', {
        method: 'POST',
        cookie: staleCookie,
        body: { clientId: 'race-client-1', secret: 'race-pr-1', expect: 'production' },
      }),
      jsonReq(remoteBase, '/api/setup/plaid/keys', {
        method: 'POST',
        cookie: staleCookie,
        body: { clientId: 'race-client-1', secret: 'race-pr-1', expect: 'production' },
      }),
    ]);
    barrierMode = null;
    assert.equal(barrierArrivals, 2, 'both concurrent requests must pass the early check before either enters the queue');
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [200, 403], 'in-queue step-up re-check must allow only the first empty-slot write');

    // (b) Real overlap for in-queue other-account re-check: go live with race-client-1 (0 Production rows yet),
    // start saving race-client-2 (passes early check because 0 rows exist!), hold inside createLinkToken,
    // link a real bank under race-client-1 while held, then release -> MUST return 409 KEYS_BELONG_TO_ANOTHER_ACCOUNT!
    assert.equal(
      (
        await jsonReq(localBase, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true },
        })
      ).status,
      200
    );

    const otherEnteredPromise = new Promise((r) => {
      otherAcctEntered = r;
    });
    otherAcctGate = new Promise((r) => {
      releaseOtherAcct = r;
    });
    barrierMode = 'other_account';
    const switchPromise = jsonReq(localBase, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'race-client-2', secret: 'race-pr-2', expect: 'production' },
    });
    await otherEnteredPromise;

    // While switchPromise is paused inside verifyKeyPair, link a real bank under race-client-1!
    const linked = await jsonReq(localBase, '/api/link/exchange', {
      method: 'POST',
      body: { publicToken: 'pub-overlap-1' },
    });
    assert.equal(linked.status, 200);

    releaseOtherAcct();
    const switchRes = await switchPromise;
    barrierMode = null;
    assert.equal(switchRes.status, 409, 'in-queue other-account re-check must block switching without confirm: REPLACE');
    assert.equal(switchRes.json.code, 'KEYS_BELONG_TO_ANOTHER_ACCOUNT');
  } finally {
    releaseStepUpBarrier?.();
    releaseOtherAcct?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 24. Review Item 10: Cache-Control: no-store on all guard responses across /api/setup/*, /api/plaid/*, and /api/backups ---

test('PR-06 (Item 10): Cache-Control: no-store is present on guard responses across /api/setup/*, /api/plaid/*, and /api/backups', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item10-');
  let clockMs = Date.UTC(2026, 11, 4, 17, 0, 0);
  const password = 'nostore-password-789';
  const fakeAcct = createFakePlaidAccount();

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
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const remoteBase = `http://127.0.0.1:${addrs.public.port}`;

    // 401 signed-out across all three prefixes: /api/setup/*, /api/plaid/*, /api/backups
    for (const [method, reqPath] of [
      ['GET', '/api/setup/plaid'],
      ['GET', '/api/plaid/help/ITEM_LOGIN_REQUIRED'],
      ['POST', '/api/backups'],
    ]) {
      const r401 = await fetch(`${remoteBase}${reqPath}`, {
        method,
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
      });
      assert.equal(r401.status, 401, `${method} ${reqPath} signed-out must be 401`);
      assert.equal(r401.headers.get('cache-control'), 'no-store', `${method} ${reqPath} 401 must carry Cache-Control: no-store`);
    }

    const cookie = await loginOn(remoteBase, password);

    // 200 signed-in
    const r200 = await fetch(`${remoteBase}/api/setup/plaid`, { headers: { Cookie: cookie } });
    assert.equal(r200.status, 200);
    assert.equal(r200.headers.get('cache-control'), 'no-store');

    // 415 non-JSON on both /api/setup/* and /api/backups
    for (const reqPath of ['/api/setup/plaid/mode', '/api/backups']) {
      const r415 = await fetch(`${remoteBase}${reqPath}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'text/plain' },
        body: 'mode=sandbox',
      });
      assert.equal(r415.status, 415);
      assert.equal(r415.headers.get('cache-control'), 'no-store', `${reqPath} 415 must carry Cache-Control: no-store`);
    }

    // 400 malformed JSON
    const r400 = await fetch(`${remoteBase}/api/setup/plaid/mode`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(r400.status, 400);
    assert.equal(r400.headers.get('cache-control'), 'no-store');

    // 403 cross-origin on both /api/setup/* and /api/backups
    for (const reqPath of ['/api/setup/plaid/mode', '/api/backups']) {
      const r403Origin = await fetch(`${remoteBase}${reqPath}`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ mode: 'sandbox' }),
      });
      assert.equal(r403Origin.status, 403);
      assert.equal(r403Origin.headers.get('cache-control'), 'no-store', `${reqPath} 403 cross-origin must carry Cache-Control: no-store`);
    }

    // 403 REAUTH_REQUIRED
    clockMs += 20 * 60 * 1000;
    const r403Reauth = await fetch(`${remoteBase}/api/setup/plaid/remove`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ which: 'all', confirm: true }),
    });
    assert.equal(r403Reauth.status, 403);
    assert.equal(r403Reauth.headers.get('cache-control'), 'no-store');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 25. Review Item 11: runtime's real mutatePlaidAndReload draft only exposes mode & plaid ---

test('PR-06 (Item 11): createRuntime mutatePlaidAndReload callback only receives { mode, plaid } and never exposes password or counters', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item11-');
  const seenKeys = [];
  const fakeAcct = createFakePlaidAccount();

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    createPlaidSetup: (deps) =>
      createPlaidSetupService({
        ...deps,
        mutatePlaidAndReload(mutateFn, opts) {
          return deps.mutatePlaidAndReload((draft) => {
            seenKeys.push(Object.keys(draft).sort());
            return mutateFn(draft);
          }, opts);
        },
      }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const res = await jsonReq(base, '/api/setup/plaid/plan', { method: 'POST', body: { plan: 'paid' } });
    assert.equal(res.status, 200);
    assert.deepEqual(seenKeys, [['mode', 'plaid']], 'runtime mutatePlaidAndReload must pass ONLY { mode, plaid }');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 26. Review Item 12: backup permissions (0700 / 0600) and numeric sort for 7+ backups in 1 second ---

test('PR-06 (Item 12): backupDatabase tightens existing backups/ to 0700, sets 0600 on files, and retains newest 5 across 7 rapid backups', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item12-');
  const backupsDir = path.join(dir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o755 });
  if (process.platform !== 'win32') fs.chmodSync(backupsDir, 0o755);

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    let lastFilename = null;
    for (let i = 0; i < 7; i++) {
      const res = await jsonReq(base, '/api/backups', { method: 'POST', body: {} });
      assert.equal(res.status, 200);
      lastFilename = res.json.filename;
    }

    assert.equal(fs.existsSync(path.join(backupsDir, lastFilename)), true, '7th rapid backup must never be pruned');
    const files = fs.readdirSync(backupsDir).filter((f) => f.startsWith('finance-production-manual-') && f.endsWith('.db'));
    assert.equal(files.length, 5, 'manual backups must prune to newest 5');

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(backupsDir).mode & 0o777, 0o700, 'existing backups/ dir must be tightened to 0700');
      assert.equal(fs.statSync(path.join(backupsDir, lastFilename)).mode & 0o777, 0o600, 'backup file must be 0600');
    }
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 27. Review Item 13: changing client_id while saving Production clears liveSince AND plan ---

test('PR-06 (Item 13): changing client_id when saving Production secret clears liveSince and plan, returning to go_live step', { timeout: 15_000 }, async () => {
  const dir = mkTmpDir('pfd-item13-');
  const fakeAcct = createFakePlaidAccount({
    clientId: 'acct-orig-1',
    sandboxSecret: 'sb-orig-1',
    productionSecret: 'pr-orig-1',
  });
  fakeAcct.addAccount({
    clientId: 'acct-new-2',
    sandboxSecret: 'sb-new-2',
    productionSecret: 'pr-new-2',
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: 'acct-orig-1', secret: 'sb-orig-1', expect: 'sandbox' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: 'acct-orig-1', secret: 'pr-orig-1', expect: 'production' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'paid', backup: 'skipped', understoodLifetimeLimit: true },
        })
      ).status,
      200
    );

    // Seed a Production row under acct-orig-1 so confirm: 'REPLACE' is exercised too.
    assert.equal(
      (await jsonReq(base, '/api/link/exchange', { method: 'POST', body: { publicToken: 'pub-a', institutionName: 'Orig Bank' } })).status,
      200
    );

    const switched = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'acct-new-2', secret: 'pr-new-2', expect: 'production', confirm: 'REPLACE' },
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.json.status.liveSince, null, 'liveSince must be cleared on client_id change');
    assert.equal(switched.json.status.plan, null, 'plan must be cleared on client_id change');
    assert.equal(switched.json.status.nextStep, 'go_live');
    assert.equal(switched.json.status.plaidEnabled, false);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- 28. Review Item 17: guards, self-test verifiedAt behavior, counter rules, help table rows, and AI-app dataStatus ---

test('PR-06 (Item 17): input guards, self-test verifiedAt rules, counter semantics, help table rows, and AI-app status text', { timeout: 20_000 }, async () => {
  const dir = mkTmpDir('pfd-item17-');
  const fakeAcct = createFakePlaidAccount({
    clientId: 'g'.repeat(200), // exactly 200 chars -> accepted!
    sandboxSecret: 's'.repeat(200),
    productionSecret: 'p'.repeat(200),
  });
  fakeAcct.addAccount({
    clientId: 'other-acct-id',
    sandboxSecret: 'other-sb',
    productionSecret: 'other-pr',
  });
  let failSelfTest = true;
  let relinkItemId = null;

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (cfg) => {
      const base = fakeAcct.factory(cfg);
      return {
        ...base,
        async exchangePublicToken(pub, opts) {
          if (pub === 'pub-same-item' && relinkItemId) {
            return { accessToken: 'tok-relinked-same-item', itemId: relinkItemId };
          }
          return base.exchangePublicToken(pub, opts);
        },
        async getAccounts(tok, opts) {
          if (failSelfTest && cfg.env === 'sandbox') {
            throw new PlaidApiError('INTERNAL_SERVER_ERROR', 'self-test boom', 'API_ERROR', 'req-st-fail');
          }
          return base.getAccounts(tok, opts);
        },
      };
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;

    // Re-test with no Sandbox keys -> 409 SANDBOX_KEYS_REQUIRED.
    const noSb = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(noSb.status, 409);
    assert.equal(noSb.json.outcome, 'SANDBOX_KEYS_REQUIRED');

    // Validation guards: remove without confirm, bad mode, unknown linkMode, redirect URI with credentials, 201-char key.
    assert.equal((await jsonReq(base, '/api/setup/plaid/remove', { method: 'POST', body: { which: 'all' } })).status, 400);
    assert.equal((await jsonReq(base, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'bogus' } })).status, 400);
    assert.equal((await jsonReq(base, '/api/setup/plaid/advanced', { method: 'POST', body: { linkMode: 'bogus' } })).status, 400);
    assert.equal(
      (await jsonReq(base, '/api/setup/plaid/advanced', { method: 'POST', body: { redirectUri: 'https://user:pass@dash.example.com/' } })).status,
      400
    );
    assert.equal(
      (await jsonReq(base, '/api/setup/plaid/keys', { method: 'POST', body: { clientId: 'a'.repeat(201), secret: 'abc', expect: 'sandbox' } })).status,
      400
    );
    const objClientIdRes = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: { toString: 'x' }, secret: 'abc', expect: 'sandbox' },
    });
    assert.equal(objClientIdRes.status, 400);
    assert.equal(objClientIdRes.json.outcome, 'INVALID_INPUT');

    // 200-char keys accepted; because self-test fails, response is 422 SELF_TEST_FAILED and verifiedAt.sandbox stays null!
    const sbFail = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'g'.repeat(200), secret: 's'.repeat(200), expect: 'sandbox' },
    });
    assert.equal(sbFail.status, 422);
    assert.equal(sbFail.json.ok, false);
    assert.equal(sbFail.json.outcome, 'SELF_TEST_FAILED');
    assert.equal(sbFail.json.saved, true);
    assert.equal(sbFail.json.status.keys.sandbox.saved, true, 'Sandbox key is still saved so user can re-test');
    assert.equal(sbFail.json.status.keys.sandbox.verifiedAt, null, 'failed self-test must not mark Sandbox verified');

    // Subsequent POST /api/setup/plaid/self-test succeeds -> records verifiedAt.sandbox!
    failSelfTest = false;
    const stOk = await jsonReq(base, '/api/setup/plaid/self-test', { method: 'POST', body: {} });
    assert.equal(stOk.status, 200);
    assert.ok(stOk.json.status.keys.sandbox.verifiedAt, 'passing self-test must record verifiedAt.sandbox');
    const firstVerifiedAt = stOk.json.status.keys.sandbox.verifiedAt;

    // Re-saving exact same verified Sandbox secret when self-test transiently fails preserves verifiedAt.sandbox!
    failSelfTest = true;
    const sbResave = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'g'.repeat(200), secret: 's'.repeat(200), expect: 'sandbox' },
    });
    assert.equal(sbResave.status, 422);
    assert.equal(sbResave.json.outcome, 'SELF_TEST_FAILED');
    assert.equal(sbResave.json.status.keys.sandbox.verifiedAt, firstVerifiedAt);
    failSelfTest = false;

    // Save Production keys, test go-live guards (truthy string 'yes' rejected, invalid backup rejected).
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/keys', {
          method: 'POST',
          body: { clientId: 'g'.repeat(200), secret: 'p'.repeat(200), expect: 'production' },
        })
      ).status,
      200
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: 'yes' },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'trial', backup: 'other', understoodLifetimeLimit: true },
        })
      ).status,
      400
    );
    assert.equal(
      (
        await jsonReq(base, '/api/setup/plaid/go-live', {
          method: 'POST',
          body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: true },
        })
      ).status,
      200
    );

    // Link a Production bank, then wrong confirm: 'yes' for account change returns 409.
    assert.equal(
      (await jsonReq(base, '/api/link/exchange', { method: 'POST', body: { publicToken: 'pub-relink', institutionName: 'Bank R' } })).status,
      200
    );
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 1);

    // Relinking the exact same bank login (same provider_item_id) does NOT raise count!
    const existingItem = runtime.current.db.prepare('SELECT provider_item_id FROM connections LIMIT 1').get().provider_item_id;
    assert.ok(existingItem);
    relinkItemId = existingItem;
    const sameItemEx = await jsonReq(base, '/api/link/exchange', {
      method: 'POST',
      body: { publicToken: 'pub-same-item', institutionName: 'Bank R' },
    });
    assert.equal(sameItemEx.status, 200);
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, 1, 'relinking same provider_item_id must not raise count');

    const wrongConfirm = await jsonReq(base, '/api/setup/plaid/keys', {
      method: 'POST',
      body: { clientId: 'other-acct-id', secret: 'other-pr', expect: 'production', confirm: 'yes' },
    });
    assert.equal(wrongConfirm.status, 409);
    assert.equal(wrongConfirm.json.code, 'KEYS_BELONG_TO_ANOTHER_ACCOUNT');

    // Practice links do NOT raise Production counter.
    const usedBeforePractice = (await jsonReq(base, '/api/setup/plaid')).json.connections.used;
    assert.equal((await jsonReq(base, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } })).status, 200);
    assert.equal(
      (await jsonReq(base, '/api/link/exchange', { method: 'POST', body: { publicToken: 'pub-practice', institutionName: 'Practice Bank' } })).status,
      200
    );
    assert.equal((await jsonReq(base, '/api/setup/plaid')).json.connections.used, usedBeforePractice);
    assert.equal((await jsonReq(base, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'real' } })).status, 200);

    // Hit trial connection limit (10) -> POST /api/link/token returns 409 TRIAL_CONNECTION_LIMIT with help!
    const fp200 = clientFingerprint('g'.repeat(200));
    runtime.store.update((s) => {
      s.counters.productionConnections[fp200] = 10;
    });
    const overLimit = await jsonReq(base, '/api/link/token', {
      method: 'POST',
      body: {},
    });
    assert.equal(overLimit.status, 409);
    assert.equal(overLimit.json.code, 'TRIAL_CONNECTION_LIMIT');
    assert.ok(overLimit.json.help?.title);

    // Help table rows + INVALID_PRODUCT bracketed text safety + links + AI-app dataStatus.
    for (const code of [
      'INVALID_MFA',
      'INVALID_FIELD',
      'TRIAL_CONNECTION_LIMIT',
      'ITEM_NOT_FOUND',
      'PENDING_DISCONNECT',
      'RATE_LIMIT',
    ]) {
      const h = await jsonReq(base, `/api/plaid/help/${code}`);
      assert.equal(h.status, 200);
      assert.ok(h.json.title && h.json.action, `help row for ${code} must be populated`);
    }
    const unknownProd = explainPlaidError('INVALID_PRODUCT', { message: 'not enabled: [secret_internal_thing]' });
    assert.doesNotMatch(`${unknownProd.title} ${unknownProd.action}`, /secret_internal_thing/, 'unknown bracketed product names must never be echoed');
    assert.ok(PLAID_LINKS.trial.startsWith('https://'));
    assert.ok(PLAID_LINKS.oauthStatus.startsWith('https://'));

    // AI-app (dashboard.js) dataStatus includes plain-language status_text and error_help.
    runtime.current.db
      .prepare(
        `UPDATE connections SET status = 'login_required', last_error_code = 'ITEM_LOGIN_REQUIRED', last_error_message = 'login expired'
          WHERE provider_item_id = ?`
      )
      .run(existingItem);
    const ds = dataStatus(runtime.current.db, 'production');
    const broken = ds.connections.find((c) => c.status === 'login_required');
    assert.ok(broken);
    assert.equal(broken.status_text, 'The bank needs you to sign in again');
    assert.match(broken.error_help?.action || '', /Reconnect/i);
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Also check mode: 'sandbox' refused with 409 DATABASE_PATH_FIXED when DATABASE_PATH is set.
  const dirFixed = mkTmpDir('pfd-item17-fixed-');
  const rtFixed = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_PATH: path.join(dirFixed, 'custom.db'),
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dirFixed,
    plaidFactory: createFakePlaidAccount().factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  try {
    const addrs = await rtFixed.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const res = await jsonReq(base, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } });
    assert.equal(res.status, 409);
    assert.equal(res.json.code, 'DATABASE_PATH_FIXED');
  } finally {
    await rtFixed.stop();
    fs.rmSync(dirFixed, { recursive: true, force: true });
  }
});


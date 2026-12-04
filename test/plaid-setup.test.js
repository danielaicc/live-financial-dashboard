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

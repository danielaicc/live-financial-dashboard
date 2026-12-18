import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MIN_PASSWORD_LENGTH,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  createPasswordVerifier,
  hashPassword,
  nextChangedAtSeconds,
  validatePassword,
  verifyPasswordRecord,
} from '../src/settings/password.js';
import { createSettingsStore } from '../src/settings/store.js';
import { resolveConfig } from '../src/settings/resolve.js';
import { createPasswordService } from '../src/services/password.js';
import { createRuntime } from '../src/runtime.js';
import { openDatabase } from '../src/db/index.js';
import { createOAuthProvider } from '../src/mcp/auth.js';
import { runMcpSetup } from '../src/cli/mcp-setup.js';
import { createFakePlaid } from './fake-plaid.js';
import { assertNoCanaries, captureLogs } from './canary.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function mkTmpDir(prefix = 'pfd-pw-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function reqJson(base, reqPath, { method = 'GET', body, cookie, headers = {} } = {}) {
  const hdrs = { ...headers };
  if (cookie) hdrs.Cookie = cookie;
  const init = { method, headers: hdrs, redirect: 'manual' };
  if (body !== undefined) {
    hdrs['Content-Type'] = 'application/json';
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
  const setCookie = res.headers.get('set-cookie');
  const nextCookie = setCookie ? setCookie.split(';')[0] : null;
  return { status: res.status, headers: res.headers, json, text, cookie: nextCookie };
}

async function loginOn(base, password, headers = {}) {
  const res = await reqJson(base, '/login', {
    method: 'POST',
    body: { password },
    headers,
  });
  return res;
}

/** Completes the full MCP OAuth PKCE flow against the MCP server and returns tokens. */
async function completeMcpOAuth(mcpBase, passphrase) {
  const regRes = await fetch(`${mcpBase}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test AI App',
      redirect_uris: ['https://ai.example.com/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(regRes.status, 201, 'MCP client registration must succeed');
  const client = await regRes.json();

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const authUrl = new URL(`${mcpBase}/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://ai.example.com/callback');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', 'st-123');

  const authRes = await fetch(authUrl, { redirect: 'manual' });
  assert.equal(authRes.status, 200);
  const html = await authRes.text();
  const idMatch = html.match(/name="request_id"\s+value="([^"]+)"/);
  assert.ok(idMatch, 'approval form must include request_id');

  const approveRes = await fetch(`${mcpBase}/authorize/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      request_id: idMatch[1],
      passphrase,
      decision: 'approve',
    }),
    redirect: 'manual',
  });
  assert.equal(approveRes.status, 302, 'approval with right password must redirect with code');
  const loc = new URL(approveRes.headers.get('location'));
  const code = loc.searchParams.get('code');
  assert.ok(code, 'redirect must carry authorization code');

  const tokenRes = await fetch(`${mcpBase}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: 'https://ai.example.com/callback',
    }),
  });
  assert.equal(tokenRes.status, 200, 'token exchange must succeed');
  const tokens = await tokenRes.json();
  return { client, tokens, verifier };
}

async function callMcpInitialize(mcpBase, bearerToken) {
  return fetch(`${mcpBase}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }),
  });
}

test('PR-10 unit: scrypt hashing uses D8 parameters (N=32768, r=8, p=1, maxmem=64MiB) and never leaks plain password', async () => {
  assert.equal(validatePassword('short').ok, false);
  assert.equal(validatePassword('   12345678901   ').ok, false);
  assert.equal(validatePassword(null).ok, false);
  assert.equal(validatePassword('a'.repeat(201)).ok, false);
  assert.deepEqual(validatePassword('  valid-passphrase-12  '), { ok: true, value: 'valid-passphrase-12' });
  assert.equal(MIN_PASSWORD_LENGTH, 12);

  const pw = 'maple-forest-river-99';
  const rec1 = await hashPassword(pw, { changedAt: 1700000001 });
  const rec2 = await hashPassword(pw, { changedAt: 1700000002 });

  assert.equal(rec1.algo, 'scrypt');
  assert.equal(rec1.N, SCRYPT_N);
  assert.equal(rec1.r, SCRYPT_R);
  assert.equal(rec1.p, SCRYPT_P);
  assert.equal(rec1.changedAt, 1700000001);
  assert.equal(Buffer.from(rec1.salt, 'base64').length, 16, 'salt must be 16 random bytes (D8)');
  assert.equal(Buffer.from(rec1.hash, 'base64').length, 32, 'derived key must be 32 bytes (D8)');
  assert.notEqual(rec1.salt, rec2.salt, 'each hash must use a fresh random salt');
  assert.notEqual(rec1.hash, rec2.hash);
  assert.equal(JSON.stringify(rec1).includes(pw), false, 'plain password must never appear in stored record');

  assert.equal(await verifyPasswordRecord(pw, rec1), true);
  assert.equal(await verifyPasswordRecord('wrong-passphrase-99', rec1), false);
  assert.equal(await verifyPasswordRecord(pw, { ...rec1, algo: 'sha256' }), false);
  assert.equal(await verifyPasswordRecord(pw, { ...rec1, hash: 'tampered' }), false);

  const hashVerifier = createPasswordVerifier({ passwordHash: rec1 });
  assert.equal(await hashVerifier(` ${pw} `), true);
  assert.equal(await hashVerifier('wrong-password-1234'), false);

  const envVerifier = createPasswordVerifier({ password: pw });
  assert.equal(await envVerifier(pw), true);
  assert.equal(await envVerifier('wrong-password-1234'), false);

  assert.equal(nextChangedAtSeconds(1700000000_250), 1700000001);
  assert.equal(nextChangedAtSeconds(1700000000_250, 1700000001), 1700000002);
});

test('PR-10: create is refused from remote, allowed locally, never writes plain password, and switches sign-in on without restart', { timeout: 30_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pw-create-');
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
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

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await runtime.start();
  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  assert.equal(runtime.addresses().public, null, 'public listener starts off with no password/publicUrl');

  // Verify service refuses remote create (403 LOCAL_ONLY) even if somehow reached remotely.
  const remoteOnlySvc = createPasswordService({
    getSnapshot: () => ({ managedBy: 'none', lockedReason: null, hasPassword: false, changedAt: null, mcpApiTokenSet: false }),
    validatePassword,
    hashPassword,
    verifyCurrentPassword: async () => false,
    savePasswordAndReload: async () => {
      throw new Error('must not be called');
    },
    isRemoteRequest: () => true,
    isRecentSignIn: () => true,
    tooManyFailures: () => false,
    recordFailure: () => {},
    issueFreshSession: () => {},
  });
  const remoteCreate = await remoteOnlySvc.setPassword({}, {}, { newPassword: 'remote-cannot-claim-1234' });
  assert.equal(remoteCreate.statusCode, 403);
  assert.equal(remoteCreate.body.code, 'LOCAL_ONLY');

  // Local status reports none + canCreate: true, Cache-Control: no-store.
  const st0 = await reqJson(localBase, '/api/setup/password');
  assert.equal(st0.status, 200);
  assert.equal(st0.headers.get('cache-control'), 'no-store');
  assert.equal(st0.json.managedBy, 'none');
  assert.equal(st0.json.hasPassword, false);
  assert.equal(st0.json.canCreate, true);

  // Too-short password rejected with 400 INVALID_PASSWORD.
  const shortRes = await reqJson(localBase, '/api/setup/password', {
    method: 'POST',
    body: { newPassword: 'too-short' },
  });
  assert.equal(shortRes.status, 400);
  assert.equal(shortRes.json.code, 'INVALID_PASSWORD');

  // Local create succeeds.
  const pw1 = 'cedar-valley-sunrise-42';
  const createRes = await reqJson(localBase, '/api/setup/password', {
    method: 'POST',
    body: { newPassword: pw1 },
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.headers.get('cache-control'), 'no-store');
  assert.equal(createRes.json.ok, true);
  assert.equal(createRes.json.status.managedBy, 'app');
  assert.equal(createRes.json.status.hasPassword, true);
  assert.equal(Number.isInteger(createRes.json.status.changedAt), true);

  // settings.json must store ONLY the scrypt hash and NEVER the plain password.
  const settingsRaw = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert.equal(settingsRaw.includes(pw1), false, 'plain password must never be written to settings.json');
  const parsedSettings = JSON.parse(settingsRaw);
  assert.equal(parsedSettings.password.algo, 'scrypt');
  assert.equal(parsedSettings.password.N, 32768);
  assert.equal(parsedSettings.password.r, 8);
  assert.equal(parsedSettings.password.p, 1);

  // Sign-in switches on WITHOUT a restart: configure web.publicUrl and reload live.
  runtime.store.update((s) => ({ ...s, web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' } }));
  await runtime.reload();
  assert.ok(runtime.addresses().public?.port > 0, 'public listener must open without restarting the process');

  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
  const unauth = await reqJson(pubBase, '/api/status');
  assert.equal(unauth.status, 401, 'public port must immediately require sign-in');

  const badLogin = await loginOn(pubBase, 'wrong-password-1234');
  assert.equal(badLogin.status, 401);

  const okLogin = await loginOn(pubBase, pw1);
  assert.equal(okLogin.status, 200);
  assert.ok(okLogin.cookie);
  const authed = await reqJson(pubBase, '/api/status', { cookie: okLogin.cookie });
  assert.equal(authed.status, 200);
  assert.equal(authed.json.capabilities.password, true);
});

test('PR-10: HOST=0.0.0.0, WEB_PUBLIC_URL, and MCP_ENABLED all accept an in-app password (no APP_PASSWORD env)', { timeout: 30_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pw-accepts-');
  const pw = 'granite-summit-cloud-77';
  const rec = await hashPassword(pw);
  const store = createSettingsStore(dir);
  store.update((s) => ({ ...s, password: rec }));

  // 1. resolveConfig accepts HOST=0.0.0.0, WEB_PUBLIC_URL, and MCP_ENABLED without APP_PASSWORD in env.
  const cfg = resolveConfig(
    {
      HOST: '0.0.0.0',
      WEB_PUBLIC_URL: 'https://dash.example.com',
      MCP_ENABLED: 'true',
      PORT: '0',
      WEB_PUBLIC_PORT: '0',
      MCP_PORT: '0',
    },
    store.read(),
    { rootDir: ROOT_DIR, dataDir: dir }
  );
  assert.equal(cfg.sources.password, 'app');
  assert.equal(cfg.web.loginOnMainPort, true);
  assert.equal(cfg.web.enabled, true);
  assert.equal(cfg.mcp.enabled, true);
  assert.equal(cfg.web.password, undefined);
  assert.ok(cfg.web.passwordHash);

  // 2. Runtime starts cleanly with REQUIRE_LOGIN=true, WEB_PUBLIC_URL, and MCP_ENABLED=true using only the in-app hash.
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'true',
      WEB_PUBLIC_URL: 'https://dash.example.com',
      WEB_PUBLIC_PORT: '0',
      MCP_ENABLED: 'true',
      MCP_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await runtime.start();
  const mainBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const mcpBase = `http://127.0.0.1:${runtime.addresses().mcp.port}`;

  assert.equal((await reqJson(mainBase, '/api/status')).status, 401);
  const signedIn = await loginOn(mainBase, pw);
  assert.equal(signedIn.status, 200);
  assert.equal((await reqJson(mainBase, '/api/status', { cookie: signedIn.cookie })).status, 200);

  // AI-app OAuth approval page works end-to-end with the hashed in-app password!
  const { tokens } = await completeMcpOAuth(mcpBase, pw);
  const mcpRes = await callMcpInitialize(mcpBase, tokens.access_token);
  assert.equal(mcpRes.status, 200, 'AI app approved with hashed password must reach /mcp');
});

test('PR-10: remote change enforces D9 step-up + current password + shared rate limiter; local change resets without either; revokes other browsers + AI apps across both DBs + swapped older DB + keeps MCP_API_TOKEN', { timeout: 60_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pw-revoke-');
  let fakeNowMs = Date.now();
  const now = () => fakeNowMs;

  const pw1 = 'birch-meadow-lantern-11';
  const pw2 = 'cobalt-harbor-compass-22';
  const pw3 = 'amber-canyon-feather-33';
  const fixedApiToken = 'fixed-mcp-token-0123456789abcdef0123456789abcdef';

  const store = createSettingsStore(dir);
  const initialPw = await hashPassword(pw1, { changedAt: Math.floor(fakeNowMs / 1000) - 60 });
  store.update((s) => ({
    ...s,
    mode: 'real',
    password: initialPw,
    plaid: {
      ...(s.plaid || {}),
      clientId: 'client-pw-test',
      secrets: { sandbox: 'sandbox-pw-secret', production: 'prod-pw-secret' },
      plan: 'trial',
    },
  }));

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_URL: 'https://finance.example.com',
      WEB_PUBLIC_PORT: '0',
      MCP_ENABLED: 'true',
      MCP_PORT: '0',
      MCP_API_TOKEN: fixedApiToken,
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  let runtime2 = null;
  t.after(async () => {
    await runtime2?.stop();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await runtime.start();
  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
  const mcpBase = `http://127.0.0.1:${runtime.addresses().mcp.port}`;

  // Browser A (caller) and Browser B (other browser) sign in on public port.
  const loginA = await loginOn(pubBase, pw1, { 'X-Forwarded-For': '198.51.100.10' });
  const loginB = await loginOn(pubBase, pw1, { 'X-Forwarded-For': '198.51.100.11' });
  assert.equal(loginA.status, 200);
  assert.equal(loginB.status, 200);

  // Approve an AI app on production DB and also leave an in-progress auth code in mcp_oauth_codes.
  const aiProd = await completeMcpOAuth(mcpBase, pw1);
  assert.equal((await callMcpInitialize(mcpBase, aiProd.tokens.access_token)).status, 200);
  assert.equal((await callMcpInitialize(mcpBase, fixedApiToken)).status, 200);

  runtime.current.db
    .prepare(
      `INSERT INTO mcp_oauth_codes (code_hash, client_id, code_challenge, redirect_uri, scopes, resource, expires_at)
       VALUES (?, ?, 'chal-1', 'https://ai.example.com/callback', '', NULL, ?)`
    )
    .run('pending-code-hash-1', aiProd.client.client_id, Math.floor(fakeNowMs / 1000) + 300);

  // Save a byte-for-byte snapshot of the pre-change production DB (to simulate restoring an older DB file by hand later!).
  const prodDbPath = path.join(dir, 'finance-production.db');
  const oldProdCopy = path.join(dir, 'old-prod-backup.db');
  runtime.current.db.pragma('wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(prodDbPath, oldProdCopy);

  // Switch to sandbox DB, sign in Browser S and seed an AI token there too, then switch back to real DB.
  assert.equal(
    (await reqJson(localBase, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } })).status,
    200
  );
  const loginSandbox = await loginOn(pubBase, pw1, { 'X-Forwarded-For': '198.51.100.12' });
  assert.equal(loginSandbox.status, 200);
  const aiSandbox = await completeMcpOAuth(mcpBase, pw1);
  assert.equal((await callMcpInitialize(mcpBase, aiSandbox.tokens.access_token)).status, 200);

  // Switch back to production DB.
  assert.equal(
    (await reqJson(localBase, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'real' } })).status,
    200
  );
  // Re-sign Browser A and B on production DB (since sandbox switch moved sessions).
  const loginA2 = await loginOn(pubBase, pw1, { 'X-Forwarded-For': '198.51.100.10' });
  const loginB2 = await loginOn(pubBase, pw1, { 'X-Forwarded-For': '198.51.100.11' });
  assert.equal(loginA2.status, 200);
  assert.equal(loginB2.status, 200);

  // 1. D9 step-up: after 15 min + 1 sec, remote password change must return 403 REAUTH_REQUIRED.
  fakeNowMs += 15 * 60 * 1000 + 1000;
  const staleRes = await reqJson(pubBase, '/api/setup/password', {
    method: 'POST',
    cookie: loginA2.cookie,
    headers: { 'X-Forwarded-For': '198.51.100.10' },
    body: { currentPassword: pw1, newPassword: pw2 },
  });
  assert.equal(staleRes.status, 403);
  assert.equal(staleRes.json.code, 'REAUTH_REQUIRED');

  // 2. Fresh sign-in, then test wrong currentPassword counts against the SHARED sign-in rate limiter!
  const rateLimitIp = '198.51.100.99';
  const rlLogin = await loginOn(pubBase, pw1, { 'X-Forwarded-For': rateLimitIp });
  assert.equal(rlLogin.status, 200);
  for (let i = 0; i < 10; i++) {
    const wrongCur = await reqJson(pubBase, '/api/setup/password', {
      method: 'POST',
      cookie: rlLogin.cookie,
      headers: { 'X-Forwarded-For': rateLimitIp },
      body: { currentPassword: 'definitely-wrong-password', newPassword: pw2 },
    });
    assert.equal(wrongCur.status, 400, `try ${i + 1} must be 400 WRONG_CURRENT_PASSWORD (never 401)`);
    assert.equal(wrongCur.json.code, 'WRONG_CURRENT_PASSWORD');
  }
  const lockedOutChange = await reqJson(pubBase, '/api/setup/password', {
    method: 'POST',
    cookie: rlLogin.cookie,
    headers: { 'X-Forwarded-For': rateLimitIp },
    body: { currentPassword: pw1, newPassword: pw2 },
  });
  assert.equal(lockedOutChange.status, 429, '11th try must be rate-limited');
  const lockedOutLogin = await loginOn(pubBase, pw1, { 'X-Forwarded-For': rateLimitIp });
  assert.equal(lockedOutLogin.status, 429, 'shared rate limiter must also block /login for the same visitor');

  // 3. Browser A re-authenticates (fresh D9 session) and changes password to pw2!
  const freshA = await loginOn(pubBase, pw1, { 'X-Forwarded-For': '198.51.100.10' });
  assert.equal(freshA.status, 200);
  const changeRes = await reqJson(pubBase, '/api/setup/password', {
    method: 'POST',
    cookie: freshA.cookie,
    headers: { 'X-Forwarded-For': '198.51.100.10' },
    body: { currentPassword: pw1, newPassword: pw2 },
  });
  assert.equal(changeRes.status, 200);
  assert.ok(changeRes.cookie, 'calling remote browser must receive a fresh session cookie');
  const newCookieA = changeRes.cookie;

  // Browser A (new cookie) stays signed in!
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: newCookieA })).status, 200);
  // Browser A's OLD cookie and Browser B's cookie are IMMEDIATELY signed out!
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: freshA.cookie })).status, 401);
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: loginB2.cookie })).status, 401);

  // Old AI access token, refresh token, and pending auth code are ALL invalidated on production DB!
  assert.equal((await callMcpInitialize(mcpBase, aiProd.tokens.access_token)).status, 401);
  const refreshAfter = await fetch(`${mcpBase}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: aiProd.client.client_id,
      refresh_token: aiProd.tokens.refresh_token,
    }),
  });
  assert.equal(refreshAfter.status, 400, 'old refresh token must be refused after password change');
  assert.equal(
    runtime.current.db.prepare('SELECT COUNT(*) FROM mcp_oauth_codes').pluck().get(),
    0,
    'in-progress authorization codes must be deleted on password change'
  );

  // Fixed MCP_API_TOKEN keeps working!
  assert.equal((await callMcpInitialize(mcpBase, fixedApiToken)).status, 200);

  // 4. Switch to sandbox DB -> old sandbox AI token is rejected AND deleted on open!
  assert.equal(
    (await reqJson(localBase, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } })).status,
    200
  );
  assert.equal((await callMcpInitialize(mcpBase, aiSandbox.tokens.access_token)).status, 401);
  assert.equal(
    runtime.current.db.prepare('SELECT COUNT(*) FROM mcp_oauth_tokens').pluck().get(),
    0,
    'older AI tokens in the second DB must be purged when opened'
  );
  // Browser A's post-change session moved cleanly into sandbox DB and still works!
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: newCookieA })).status, 200);

  // 5. Local lost-password reset: NO currentPassword and NO step-up needed on local port!
  const resetRes = await reqJson(localBase, '/api/setup/password', {
    method: 'POST',
    body: { newPassword: pw3 },
  });
  assert.equal(resetRes.status, 200);
  // Browser A is now signed out too!
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: newCookieA })).status, 401);
  assert.equal((await loginOn(pubBase, pw2)).status, 401);
  assert.equal((await loginOn(pubBase, pw3)).status, 200);

  // 6. Swap the older production DB file back into place by hand (before any password changes!)
  //    and reopen it -> old sessions, AI access tokens, AI refresh tokens, and auth codes MUST all fail and be purged!
  await runtime.stop();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(prodDbPath + suffix)) fs.rmSync(prodDbPath + suffix, { force: true });
  }
  fs.copyFileSync(oldProdCopy, prodDbPath);
  store.update((s) => ({ ...s, mode: 'real' }));

  runtime2 = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_URL: 'https://finance.example.com',
      WEB_PUBLIC_PORT: '0',
      MCP_ENABLED: 'true',
      MCP_PORT: '0',
      MCP_API_TOKEN: fixedApiToken,
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  await runtime2.start();
  assert.equal(path.basename(runtime2.current.config.databasePath), 'finance-production.db');
  const pubBase2 = `http://127.0.0.1:${runtime2.addresses().public.port}`;
  const mcpBase2 = `http://127.0.0.1:${runtime2.addresses().mcp.port}`;

  // Every old credential from the swapped-in DB file must be rejected AND purged!
  assert.equal((await reqJson(pubBase2, '/api/status', { cookie: loginA.cookie })).status, 401);
  assert.equal((await reqJson(pubBase2, '/api/status', { cookie: loginB.cookie })).status, 401);
  assert.equal((await callMcpInitialize(mcpBase2, aiProd.tokens.access_token)).status, 401);
  const refreshSwapped = await fetch(`${mcpBase2}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: aiProd.client.client_id,
      refresh_token: aiProd.tokens.refresh_token,
    }),
  });
  assert.equal(refreshSwapped.status, 400);
  assert.equal(runtime2.current.db.prepare('SELECT COUNT(*) FROM web_sessions').pluck().get(), 0);
  assert.equal(runtime2.current.db.prepare('SELECT COUNT(*) FROM mcp_oauth_tokens').pluck().get(), 0);
  assert.equal(runtime2.current.db.prepare('SELECT COUNT(*) FROM mcp_oauth_codes').pluck().get(), 0);

  // Even if an older row is injected directly into the already-open DB, the numeric changedAt check STILL rejects it!
  const oldSessionToken = 'injected-old-session-token';
  const oldTokenHash = crypto.createHash('sha256').update(oldSessionToken).digest('hex');
  runtime2.current.db
    .prepare(
      `INSERT INTO web_sessions (token_hash, expires_at, created_at)
       VALUES (?, ?, '2020-01-01 00:00:00')`
    )
    .run(oldTokenHash, Math.floor(fakeNowMs / 1000) + 86400);
  assert.equal((await reqJson(pubBase2, '/api/status', { cookie: `pfd_session=${oldSessionToken}` })).status, 401);

  // Fixed MCP_API_TOKEN still works after the DB swap too!
  assert.equal((await callMcpInitialize(mcpBase2, fixedApiToken)).status, 200);
});

test('PR-10: changedAt numeric comparison works identically in non-UTC time zones (America/Los_Angeles and Asia/Tokyo)', { timeout: 30_000 }, () => {
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { createRuntime } from './src/runtime.js';
    import { hashPassword } from './src/settings/password.js';
    import { createSettingsStore } from './src/settings/store.js';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-tz-'));
    try {
      const pw1 = 'pacific-tokyo-clock-11';
      const pw2 = 'pacific-tokyo-clock-22';
      const nowMs = Date.now();
      const store = createSettingsStore(dir);
      const pwRec = await hashPassword(pw1, { changedAt: Math.floor(nowMs / 1000) - 60 });
      store.update((s) => ({ ...s, password: pwRec }));

      const runtime = createRuntime({
        env: {
          PORT: '0',
          HOST: '127.0.0.1',
          WEB_PUBLIC_URL: 'https://tz.example.com',
          WEB_PUBLIC_PORT: '0',
          SYNC_INTERVAL_HOURS: '0',
          UPDATE_CHECK: 'false',
        },
        loadDotenv: false,
        dataDir: dir,
        log: () => {},
        warn: () => {},
        error: () => {},
      });
      try {
        await runtime.start();
        const pub = 'http://127.0.0.1:' + runtime.addresses().public.port;
        const rA = await fetch(pub + '/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pw1 }),
        });
        assert.equal(rA.status, 200);
        const cookieA = rA.headers.get('set-cookie').split(';')[0];

        const rB = await fetch(pub + '/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pw1 }),
        });
        assert.equal(rB.status, 200);
        const cookieB = rB.headers.get('set-cookie').split(';')[0];

        const ch = await fetch(pub + '/api/setup/password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieA },
          body: JSON.stringify({ currentPassword: pw1, newPassword: pw2 }),
        });
        assert.equal(ch.status, 200);
        const freshCookieA = ch.headers.get('set-cookie').split(';')[0];

        assert.equal((await fetch(pub + '/api/status', { headers: { Cookie: freshCookieA } })).status, 200);
        assert.equal((await fetch(pub + '/api/status', { headers: { Cookie: cookieB } })).status, 401);
        assert.equal((await fetch(pub + '/api/status', { headers: { Cookie: cookieA } })).status, 401);
      } finally {
        await runtime.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  `;

  for (const tz of ['America/Los_Angeles', 'Asia/Tokyo']) {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT_DIR,
      env: { ...process.env, TZ: tz },
      stdio: 'pipe',
    });
  }
});

test('PR-10: with APP_PASSWORD in env, POST /api/setup/password returns 409 MANAGED_BY_ENVIRONMENT and sessions behave as before', { timeout: 20_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pw-env-');
  const envPw = 'env-managed-passphrase-55';
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      APP_PASSWORD: envPw,
      WEB_PUBLIC_URL: 'https://finance.example.com',
      WEB_PUBLIC_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await runtime.start();
  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

  const st = await reqJson(localBase, '/api/setup/password');
  assert.equal(st.status, 200);
  assert.equal(st.json.managedBy, 'environment');
  assert.equal(st.json.canCreate, false);
  assert.equal(st.json.canChange, false);
  assert.equal(st.json.changedAt, null);
  assert.match(st.json.lockedReason, /APP_PASSWORD/);

  const post = await reqJson(localBase, '/api/setup/password', {
    method: 'POST',
    body: { newPassword: 'cannot-override-env-1234' },
  });
  assert.equal(post.status, 409);
  assert.equal(post.headers.get('cache-control'), 'no-store');
  assert.equal(post.json.code, 'MANAGED_BY_ENVIRONMENT');

  const login = await loginOn(pubBase, envPw);
  assert.equal(login.status, 200);
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: login.cookie })).status, 200);
});

test('PR-10: npm run mcp:setup works without .env and never writes APP_PASSWORD when password exists in app', async (t) => {
  const dir1 = mkTmpDir('pfd-mcpsetup-noenv-');
  const dir2 = mkTmpDir('pfd-mcpsetup-apppw-');
  t.after(() => {
    fs.rmSync(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Case 1: No .env file AND no password anywhere -> creates .env and writes APP_PASSWORD + MCP_ENABLED + MCP_API_TOKEN.
  const logs1 = [];
  const res1 = runMcpSetup({
    args: ['https://ai.example.com'],
    rootDir: dir1,
    dataDir: path.join(dir1, 'data'),
    env: {},
    log: (m) => logs1.push(m),
    error: (m) => logs1.push(m),
  });
  assert.equal(res1.ok, true);
  assert.ok(res1.shownPassphrase && res1.shownPassphrase.length >= 12);
  const env1 = fs.readFileSync(path.join(dir1, '.env'), 'utf8');
  assert.match(env1, /^MCP_ENABLED=true$/m);
  assert.match(env1, /^MCP_PUBLIC_URL=https:\/\/ai\.example\.com$/m);
  assert.match(env1, /^MCP_API_TOKEN=.{32,}$/m);
  assert.match(env1, /^APP_PASSWORD=.{12,}$/m);

  // Case 2: No .env file, password ALREADY set in settings.json -> creates .env WITHOUT APP_PASSWORD!
  const dataDir2 = path.join(dir2, 'data');
  const appRec = await hashPassword('app-managed-password-88');
  createSettingsStore(dataDir2).update((s) => ({ ...s, password: appRec }));

  const logs2 = [];
  const res2 = runMcpSetup({
    args: [],
    rootDir: dir2,
    dataDir: dataDir2,
    env: {},
    log: (m) => logs2.push(m),
    error: (m) => logs2.push(m),
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.keptAppPassword, true);
  assert.equal(res2.shownPassphrase, null);
  const env2 = fs.readFileSync(path.join(dir2, '.env'), 'utf8');
  assert.match(env2, /^MCP_ENABLED=true$/m);
  assert.match(env2, /^MCP_API_TOKEN=.{32,}$/m);
  assert.equal(/^APP_PASSWORD=/m.test(env2), false, 'must NOT write APP_PASSWORD when a password exists in the app');

  // Even with --new-password, do not silently take over an app-managed password via .env!
  const logs2b = [];
  const res2b = runMcpSetup({
    args: ['--new-password'],
    rootDir: dir2,
    dataDir: dataDir2,
    env: {},
    log: (m) => logs2b.push(m),
    error: (m) => logs2b.push(m),
  });
  assert.equal(res2b.ok, true);
  assert.equal(res2b.keptAppPassword, true);
  assert.equal(/^APP_PASSWORD=/m.test(fs.readFileSync(path.join(dir2, '.env'), 'utf8')), false);
  assert.match(logs2b.join('\n'), /Banks & sync/);
});

test('PR-10 canary (Invariant I1): app-managed passwords, scrypt hashes, and salts never leak in HTTP responses, diagnostics, or logs', { timeout: 25_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pw-canary-');
  const canaryPw1 = 'CANARY-PW-ALPHA-99887766';
  const canaryPw2 = 'CANARY-PW-BRAVO-55443322';
  const rec1 = await hashPassword(canaryPw1);
  createSettingsStore(dir).update((s) => ({ ...s, password: rec1 }));

  const capturedLogs = [];
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_URL: 'https://canary.example.com',
      WEB_PUBLIC_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: (...a) => capturedLogs.push(a.join(' ')),
    warn: (...a) => capturedLogs.push(a.join(' ')),
    error: (...a) => capturedLogs.push(a.join(' ')),
  });

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await captureLogs(async () => {
    await runtime.start();
    const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

    const loginRes = await loginOn(pubBase, canaryPw1);
    assert.equal(loginRes.status, 200);
    const chRes = await reqJson(pubBase, '/api/setup/password', {
      method: 'POST',
      cookie: loginRes.cookie,
      body: { currentPassword: canaryPw1, newPassword: canaryPw2 },
    });
    assert.equal(chRes.status, 200);

    const rec2 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).password;
    const markers = [canaryPw1, canaryPw2, rec1.hash, rec1.salt, rec2.hash, rec2.salt];

    for (const p of ['/api/setup/password', '/api/status', '/api/diagnostics', '/api/diagnostics/bundle.txt']) {
      const r = await reqJson(pubBase, p, { cookie: chRes.cookie });
      assert.equal(r.status, 200);
      assertNoCanaries(r.text, { markers, label: `${p} body` });
      assertNoCanaries(JSON.stringify(Object.fromEntries(r.headers.entries())), { markers, label: `${p} headers` });
    }
    assertNoCanaries(chRes.text, { markers, label: 'POST /api/setup/password body' });
    assertNoCanaries(capturedLogs.join('\n'), { markers, label: 'runtime logs' });
  });
});

// ---------------------------------------------------------------------------
// Real Chrome CDP Browser Tests (Rule 12 & Rule 13)

async function focusElement(cdp, selector) {
  await cdp.send('Page.bringToFront');
  await cdp.evalJs(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Missing ' + ${JSON.stringify(selector)}); el.focus(); })()`
  );
  await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
}

test('PR-10 (Browser): create locally, remote change with D9 step-up prompt reuse, wrong current password inline error, MCP_API_TOKEN note, and env-managed read-only view', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-pw-ui-');
  const envDir = mkTmpDir('pfd-pw-ui-env-');
  let fakeNowMs = Date.UTC(2026, 11, 10, 14, 0, 0);
  const now = () => fakeNowMs;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  const envRuntime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      APP_PASSWORD: 'env-ui-locked-password-99',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: envDir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    await runtime.stop();
    await envRuntime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(envDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await runtime.start();
  await envRuntime.start();

  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const envBase = `http://127.0.0.1:${envRuntime.addresses().main.port}`;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-pw-ui-cdp-', signal: t.signal });

  // 1. Local browser creates first password through the Settings UI (real keyboard input).
  await cdp.send('Page.navigate', { url: `${localBase}/#/settings` });
  await cdp.waitFor(
    `Boolean(document.querySelector('.view[data-view="settings"]:not([hidden])') && document.getElementById('pw-new') && document.getElementById('pw-new').offsetParent !== null)`
  );
  assert.equal(await cdp.evalJs(`document.getElementById('pw-current')`), null, 'first-time create must not ask for current password');

  // Mismatch shows inline error without losing form.
  await focusElement(cdp, '#pw-new');
  await cdp.typeText('river-stone-first-12');
  await focusElement(cdp, '#pw-confirm');
  await cdp.typeText('different-confirm-12');
  await focusElement(cdp, '#pw-submit');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('pw-error')?.textContent || '').includes('do not match')`);

  // Valid password saves and reveals MCP_API_TOKEN note on the change screen.
  const pw1 = 'river-stone-first-12';
  const pw2 = 'ocean-breeze-second-34';
  await focusElement(cdp, '#pw-new');
  await cdp.typeText(pw1);
  await focusElement(cdp, '#pw-confirm');
  await cdp.typeText(pw1);
  await focusElement(cdp, '#pw-submit');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('pw-saved')?.textContent || '').includes('Password saved')`);
  assert.equal(
    await cdp.evalJs(`document.getElementById('pw-saved').classList.contains('ok')`),
    true,
    'password confirmation banner must use success style (.ok), not warning style'
  );
  const mcpNote = await cdp.evalJs(`document.getElementById('pw-mcp-token-note')?.textContent || ''`);
  assert.match(mcpNote, /MCP_API_TOKEN/);
  assert.match(mcpNote, /\.env/);

  // 2. Enable public port without restart and test remote change + D9 step-up + wrong current password inline error!
  runtime.store.update((s) => ({ ...s, web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' } }));
  await runtime.reload();
  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

  // Second browser signs in via HTTP so we can prove it gets signed out.
  const otherBrowser = await loginOn(pubBase, pw1);
  assert.equal(otherBrowser.status, 200);

  // Sign in via real browser login page on public port.
  await cdp.send('Page.navigate', { url: `${pubBase}/login.html` });
  await cdp.waitFor(`Boolean(document.getElementById('password') && document.getElementById('password').offsetParent !== null) && typeof document.getElementById('login-form')?.onsubmit === 'function'`);
  await focusElement(cdp, '#password');
  await cdp.typeText(pw1);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`location.pathname === '/' && Boolean(document.querySelector('.view[data-view="overview"]:not([hidden])'))`);

  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(
    `Boolean(document.querySelector('.view[data-view="settings"]:not([hidden])') && document.getElementById('pw-current') && document.getElementById('pw-current').offsetParent !== null)`
  );
  assert.equal(
    await cdp.evalJs(`document.getElementById('pw-current').type`),
    'password',
    'current-password input must be masked (type="password")'
  );

  // Wrong current password shows inline error, clears the original input nodes on send, and stays on Settings.
  await focusElement(cdp, '#pw-current');
  await cdp.typeText('wrong-current-pass-99');
  await focusElement(cdp, '#pw-new');
  await cdp.typeText(pw2);
  await focusElement(cdp, '#pw-confirm');
  await cdp.typeText(pw2);
  await cdp.evalJs(`window.__pwOldInputs = [document.getElementById('pw-current'), document.getElementById('pw-new'), document.getElementById('pw-confirm')];`);
  await focusElement(cdp, '#pw-submit');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('pw-error')?.textContent || '').includes('Current password is wrong')`);
  assert.deepEqual(
    await cdp.evalJs(`window.__pwOldInputs.map((el) => el.value)`),
    ['', '', ''],
    'all password inputs must be emptied immediately on submit'
  );
  assert.equal(await cdp.evalJs(`location.pathname`), '/', 'wrong current password must stay on Settings, not redirect to /login.html');

  // Advance clock 16 minutes so D9 step-up fires -> PR-07 password prompt opens, retries automatically, succeeds!
  fakeNowMs += 16 * 60 * 1000;
  await focusElement(cdp, '#pw-current');
  await cdp.typeText(pw1);
  await focusElement(cdp, '#pw-new');
  await cdp.typeText(pw2);
  await focusElement(cdp, '#pw-confirm');
  await cdp.typeText(pw2);
  await focusElement(cdp, '#pw-submit');
  await cdp.pressKey('Enter', 'Enter', 13);

  // PR-07's #ask dialog opens asking for password re-entry!
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.querySelector('#ask-fields input[type="password"]'))`);
  await focusElement(cdp, '#ask-fields input[type="password"]');
  await cdp.typeText(pw1);
  await cdp.pressKey('Enter', 'Enter', 13);

  await cdp.waitFor(`!document.getElementById('ask')?.open && (document.getElementById('pw-saved')?.textContent || '').includes('Password changed')`);
  // Browser stayed signed in; other browser was signed out!
  assert.equal(await cdp.evalJs(`fetch('/api/status').then((r) => r.status)`), 200);
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: otherBrowser.cookie })).status, 401);

  // 3. With APP_PASSWORD in env: form is replaced by where-to-change-it text and ZERO inputs!
  await cdp.send('Page.navigate', { url: `${envBase}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('pw-env-locked') && document.getElementById('pw-env-locked').offsetParent !== null)`);
  const envView = await cdp.evalJs(`({
    text: document.getElementById('pw-env-locked').textContent,
    inputCount: document.querySelectorAll('#password-panel input').length,
  })`);
  assert.match(envView.text, /APP_PASSWORD/);
  assert.equal(envView.inputCount, 0, 'env-managed password view must render zero inputs');
});

/** Registers an MCP client and fetches a fresh approval request_id without submitting it yet. */
async function startMcpApproval(mcpBase) {
  const regRes = await fetch(`${mcpBase}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Burst Test AI App',
      redirect_uris: ['https://ai.example.com/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(`${mcpBase}/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://ai.example.com/callback');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  const authRes = await fetch(authUrl, { redirect: 'manual' });
  assert.equal(authRes.status, 200);
  const html = await authRes.text();
  const idMatch = html.match(/name="request_id"\s+value="([^"]+)"/);
  assert.ok(idMatch, 'approval form must include request_id');
  return { client, requestId: idMatch[1] };
}

test('PR-10 (Concurrency & shared limiter): simultaneous wrong-password bursts are capped at 10 per visitor and 50 globally on /login, /authorize/approve, and /api/setup/password', { timeout: 60_000 }, async (t) => {
  const pw = 'concurrent-scrypt-pass-99';

  // 1. Concurrent burst on POST /login (24 wrong + 1 right from same visitor): at most 10 checked, right one gets 429.
  {
    const dir = mkTmpDir('pfd-pw-burst-login-');
    const store = createSettingsStore(dir);
    store.update((s) => ({
      ...s,
      password: null,
      web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' },
    }));
    const rec = await hashPassword(pw, { changedAt: 1700000001 });
    store.update((s) => ({ ...s, password: rec }));

    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', WEB_PUBLIC_PORT: '0', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

    const attempts = Array.from({ length: 24 }, (_, i) =>
      loginOn(pubBase, `wrong-burst-guess-${i}`, { 'X-Forwarded-For': '203.0.113.10' })
    );
    attempts.push(loginOn(pubBase, pw, { 'X-Forwarded-For': '203.0.113.10' }));
    const results = await Promise.all(attempts);
    const count401 = results.filter((r) => r.status === 401).length;
    const count429 = results.filter((r) => r.status === 429).length;
    const count200 = results.filter((r) => r.status === 200).length;
    assert.equal(count401, 10, `expected exactly 10 scrypt checks before lockout, got ${count401}`);
    assert.equal(count200, 0, 'right password sent behind 10+ concurrent wrong tries must be rate-limited');
    assert.equal(count429, 15, `expected remaining 15 requests to receive 429, got ${count429}`);

    // Global cap across distinct visitors: 40 more failures (50 total) locks out a brand-new IP too.
    const globalBatch = [];
    for (let ipIdx = 1; ipIdx <= 5; ipIdx += 1) {
      for (let k = 0; k < 10; k += 1) {
        globalBatch.push(loginOn(pubBase, `global-wrong-${ipIdx}-${k}`, { 'X-Forwarded-For': `203.0.113.${20 + ipIdx}` }));
      }
    }
    const globalRes = await Promise.all(globalBatch);
    assert.equal(globalRes.filter((r) => r.status === 401).length, 40, 'global cap must allow exactly 40 more failures (50 total)');
    assert.equal(globalRes.filter((r) => r.status === 429).length, 10, 'requests beyond global cap 50 must get 429');
    const freshIpRes = await loginOn(pubBase, pw, { 'X-Forwarded-For': '203.0.113.99' });
    assert.equal(freshIpRes.status, 429, 'fresh IP must be locked out once global cap 50 is reached');
  }

  // 2. Concurrent burst on MCP POST /authorize/approve AND shared rate limiter between web /login and MCP approval.
  {
    const dir = mkTmpDir('pfd-pw-burst-mcp-');
    const rec = await hashPassword(pw, { changedAt: 1700000001 });
    createSettingsStore(dir).update((s) => ({
      ...s,
      password: rec,
      web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' },
    }));
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        WEB_PUBLIC_PORT: '0',
        MCP_ENABLED: 'true',
        MCP_HOST: '127.0.0.1',
        MCP_PORT: '0',
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
    const mcpBase = `http://127.0.0.1:${runtime.addresses().mcp.port}`;
    const { requestId } = await startMcpApproval(mcpBase);

    // Send 4 wrong tries via web /login first (same loopback visitor) to prove the MCP approval page shares the limiter.
    for (let i = 0; i < 4; i += 1) {
      const r = await loginOn(pubBase, `pre-mcp-wrong-${i}`);
      assert.equal(r.status, 401);
    }

    // Now burst 20 wrong tries + 1 right try on MCP /authorize/approve simultaneously -> only 6 left (4 + 6 = 10)!
    const postApprove = (pass) =>
      fetch(`${mcpBase}/authorize/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ request_id: requestId, passphrase: pass, decision: 'approve' }),
        redirect: 'manual',
      });
    const mcpAttempts = Array.from({ length: 20 }, (_, i) => postApprove(`mcp-wrong-${i}`));
    mcpAttempts.push(postApprove(pw));
    const mcpResults = await Promise.all(mcpAttempts);
    assert.equal(mcpResults.filter((r) => r.status === 401).length, 6, 'shared limiter must leave exactly 6 tries for MCP approval');
    assert.equal(mcpResults.filter((r) => r.status === 302).length, 0, 'right password behind burst must not succeed');
    assert.equal(mcpResults.filter((r) => r.status === 429).length, 15, 'remaining 15 MCP approval attempts must get 429');
  }

  // 3. Concurrent burst on remote POST /api/setup/password (wrong currentPassword).
  {
    const dir = mkTmpDir('pfd-pw-burst-change-');
    const rec = await hashPassword(pw, { changedAt: 1700000001 });
    createSettingsStore(dir).update((s) => ({
      ...s,
      password: rec,
      web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' },
    }));
    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', WEB_PUBLIC_PORT: '0', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
    const login = await loginOn(pubBase, pw, { 'X-Forwarded-For': '198.51.100.7' });
    assert.equal(login.status, 200);

    const changeBurst = Array.from({ length: 20 }, (_, i) =>
      reqJson(pubBase, '/api/setup/password', {
        method: 'POST',
        cookie: login.cookie,
        headers: { 'X-Forwarded-For': '198.51.100.7' },
        body: { currentPassword: `wrong-cur-${i}`, newPassword: 'replacement-passphrase-2026' },
      })
    );
    const changeRes = await Promise.all(changeBurst);
    assert.equal(changeRes.filter((r) => r.status === 400).length, 10, 'at most 10 wrong currentPassword checks allowed in burst');
    assert.equal(changeRes.filter((r) => r.status === 429).length, 10, 'remaining 10 password-change attempts must get 429');
  }
});

test('PR-10 (Revocation edge cases): direct changedAt check rejects old MCP tokens without DB reopen; DB switch filters old sessions by changedAt; env APP_PASSWORD ignores stored changedAt', { timeout: 30_000 }, async (t) => {
  // 1. Direct changedAt time check on MCP access & refresh tokens WITHOUT purging rows from the DB.
  {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    let minChangedAt = null;
    const baseMs = Date.UTC(2026, 11, 10, 15, 0, 0);
    const { provider } = createOAuthProvider({
      db,
      ownerPassphrase: 'direct-check-password-99',
      getPasswordChangedAt: () => minChangedAt,
      now: () => baseMs,
    });
    const client = provider.clientsStore.registerClient({
      client_id: 'cli-direct-1',
      redirect_uris: ['https://ai.example.com/cb'],
      client_name: 'Direct Check App',
    });
    // Insert valid-looking access & refresh tokens stamped at baseMs / 1000.
    const rawAccess = 'raw-access-token-old-1';
    const rawRefresh = 'raw-refresh-token-old-1';
    const ts = Math.floor(baseMs / 1000);
    const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
    db.prepare(
      `INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, scopes, expires_at, created_at)
       VALUES (?, 'access', ?, '', ?, datetime(?, 'unixepoch')),
              (?, 'refresh', ?, '', ?, datetime(?, 'unixepoch'))`
    ).run(hash(rawAccess), client.client_id, ts + 3600, ts, hash(rawRefresh), client.client_id, ts + 86400, ts);

    // Before password change, access token verifies cleanly.
    const verified = await provider.verifyAccessToken(rawAccess);
    assert.equal(verified.clientId, client.client_id);

    // Advance changedAt past token creation WITHOUT deleting the rows -> both access and refresh MUST be rejected!
    minChangedAt = ts + 5;
    await assert.rejects(() => provider.verifyAccessToken(rawAccess), /Invalid or expired access token/);
    await assert.rejects(() => provider.exchangeRefreshToken(client, rawRefresh), /Invalid or expired refresh token/);
  }

  // 2. Switching databases filters moved web_sessions by passwordChangedAt (stale row in old DB is NOT copied).
  {
    const dir = mkTmpDir('pfd-pw-crossdb-filter-');
    const nowSec = Math.floor(Date.UTC(2026, 11, 10, 16, 0, 0) / 1000);
    const pw = 'crossdb-filter-password-99';
    const rec = await hashPassword(pw, { changedAt: nowSec });
    const store = createSettingsStore(dir);
    store.update((s) => ({
      ...s,
      mode: 'real',
      password: rec,
      plaid: {
        ...s.plaid,
        clientId: 'cid-filter',
        secrets: { sandbox: 'sbx-secret-filter', production: null },
      },
      web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' },
    }));

    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', WEB_PUBLIC_PORT: '0', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      now: () => nowSec * 1000,
      plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

    // Sign in for one fresh session (created_at = nowSec), AND plant a stale unexpired session (created_at = nowSec - 60) directly in real DB.
    const freshLogin = await loginOn(pubBase, pw);
    assert.equal(freshLogin.status, 200);
    const staleHash = crypto.createHash('sha256').update('stale-session-token').digest('hex');
    runtime.current.db
      .prepare("INSERT INTO web_sessions (token_hash, expires_at, created_at) VALUES (?, ?, datetime(?, 'unixepoch'))")
      .run(staleHash, nowSec + 86400, nowSec - 60);

    // Switch to sandbox mode -> only the fresh session may be staged into finance-sandbox.db!
    store.update((s) => ({ ...s, mode: 'sandbox' }));
    await runtime.reload();

    const rowsInSandbox = runtime.current.db.prepare('SELECT token_hash FROM web_sessions').all().map((r) => r.token_hash);
    assert.equal(rowsInSandbox.includes(staleHash), false, 'stale session older than changedAt must not be copied on DB switch');
    assert.equal(rowsInSandbox.length, 1, 'fresh session must still be copied on DB switch');
    assert.equal((await reqJson(pubBase, '/api/status', { cookie: freshLogin.cookie })).status, 200);
  }

  // 3. When APP_PASSWORD is set in env, stored settings.json password.changedAt does NOT revoke sessions.
  {
    const dir = mkTmpDir('pfd-pw-env-ignores-changedat-');
    const nowSec = Math.floor(Date.UTC(2026, 11, 10, 17, 0, 0) / 1000);
    const oldRec = await hashPassword('old-app-password-unused-99', { changedAt: nowSec + 3600 });
    createSettingsStore(dir).update((s) => ({
      ...s,
      password: oldRec,
      web: { ...(s.web || {}), publicUrl: 'https://finance.example.com' },
    }));
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        WEB_PUBLIC_PORT: '0',
        APP_PASSWORD: 'env-master-password-2026',
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      loadDotenv: false,
      dataDir: dir,
      now: () => nowSec * 1000,
      plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

    // Sign in -> session created_at is nowSec, which is < stored settings.json changedAt (nowSec + 3600),
    // yet must still be valid because env APP_PASSWORD overrides settings.json (passwordChangedAt === null).
    const login = await loginOn(pubBase, 'env-master-password-2026');
    assert.equal(login.status, 200);
    assert.equal((await reqJson(pubBase, '/api/status', { cookie: login.cookie })).status, 200);
  }
});

test('PR-10 (Reload safety): unrelated reload keeps in-progress MCP OAuth codes; failed password reload rolls back settings.json and preserves old password and codes', { timeout: 30_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pw-reload-safety-');
  const pw1 = 'initial-reload-pass-11';
  const pw2 = 'failed-reload-pass-22';
  const nowSec = Math.floor(Date.UTC(2026, 11, 10, 18, 0, 0) / 1000);
  const store = createSettingsStore(dir);
  const rec1 = await hashPassword(pw1, { changedAt: nowSec });
  store.update((s) => ({ ...s, password: rec1 }));

  // Occupy a TCP port so we can make a later reload fail in Step 6 (opening public port).
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: String(blockedPort),
      MCP_ENABLED: 'true',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now: () => nowSec * 1000,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const mcpBase = `http://127.0.0.1:${runtime.addresses().mcp.port}`;

  // Plant an in-progress MCP OAuth authorization code.
  const codeHash = crypto.createHash('sha256').update('in-flight-code-1').digest('hex');
  runtime.current.db
    .prepare(
      `INSERT INTO mcp_oauth_codes (code_hash, client_id, code_challenge, redirect_uri, scopes, expires_at)
       VALUES (?, 'cli-1', 'ch', 'https://ai.example.com/cb', '', ?)`
    )
    .run(codeHash, nowSec + 300);

  // 1. Unrelated settings reload (e.g. changing linkMode) must NOT clear in-progress MCP OAuth codes!
  store.update((s) => ({ ...s, plaid: { ...s.plaid, linkMode: 'hosted' } }));
  await runtime.reload();
  const afterUnrelated = runtime.current.db.prepare('SELECT COUNT(*) FROM mcp_oauth_codes').pluck().get();
  assert.equal(afterUnrelated, 1, 'unrelated settings reload must keep in-progress MCP OAuth codes');

  // 2. Now point web.publicUrl at an HTTPS URL whose WEB_PUBLIC_PORT is occupied by `blocker` so the password-change reload fails!
  store.update((s) => ({ ...s, web: { ...(s.web || {}), publicUrl: 'https://blocked.example.com' } }));
  const failedChange = await reqJson(localBase, '/api/setup/password', {
    method: 'POST',
    body: { newPassword: pw2 },
  });
  assert.equal(failedChange.status, 500, 'password change whose reload fails must return 500');
  assert.match(failedChange.json.error, /restored/i);

  // Verify settings.json rolled back to rec1, in-progress OAuth code is STILL untouched, and old password still works on MCP approval!
  const storedAfter = store.read();
  assert.equal(storedAfter.password.hash, rec1.hash, 'settings.json password hash must be rolled back on failed reload');
  assert.equal(storedAfter.password.changedAt, rec1.changedAt);
  const codesAfterFail = runtime.current.db.prepare('SELECT COUNT(*) FROM mcp_oauth_codes').pluck().get();
  assert.equal(codesAfterFail, 1, 'failed password reload must NOT delete in-progress MCP OAuth codes');

  const { tokens } = await completeMcpOAuth(mcpBase, pw1);
  assert.ok(tokens.access_token, 'original password must still work after failed password reload rollback');
});


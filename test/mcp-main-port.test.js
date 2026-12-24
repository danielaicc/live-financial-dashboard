import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createRuntime } from '../src/runtime.js';
import { buildPublicView, createSettingsStore } from '../src/settings/store.js';
import { resolveConfig } from '../src/settings/resolve.js';

const PASSWORD = 'strong-dashboard-password-42';
const NEW_PASSWORD = 'newer-dashboard-password-99';

function mkTmpDir(prefix = 'pfd-mcp-main-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const form = (data, extraHeaders = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders },
  body: new URLSearchParams(data).toString(),
  redirect: 'manual',
});

async function login(base, password = PASSWORD) {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(res.status, 200, `login failed: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}

async function connectMcp(url, token) {
  const client = new Client({ name: 'main-port-test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  );
  return client;
}

test('settings store & resolveConfig: mcp schema, hash stripping, env precedence, cloud single-port', () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);
    const saved = store.update((s) => {
      s.mcp.enabled = true;
      s.mcp.publicUrl = 'https://custom-mcp.example.com';
      s.mcp.tokens.push({
        id: 'tok_abc',
        name: 'Laptop CLI',
        hash: 'super-secret-sha256-hash',
        createdAt: '2026-12-18T12:00:00Z',
      });
    });

    const pub = buildPublicView(saved);
    assert.equal(pub.mcp.enabled, true);
    assert.equal(pub.mcp.publicUrl, 'https://custom-mcp.example.com');
    assert.deepEqual(pub.mcp.tokens, [
      { id: 'tok_abc', name: 'Laptop CLI', createdAt: '2026-12-18T12:00:00Z' },
    ]);
    assert.ok(!JSON.stringify(pub).includes('super-secret-sha256-hash'), 'publicView must never expose token hash');

    // Env overrides win per setting.
    const cfg = resolveConfig(
      {
        APP_PASSWORD: PASSWORD,
        MCP_ENABLED: 'false',
        MCP_PUBLIC_URL: 'https://env-mcp.example.com/',
        MCP_API_TOKEN: 'e'.repeat(40),
        RENDER: 'true',
        RENDER_EXTERNAL_HOSTNAME: 'my-app.onrender.com',
      },
      saved,
      { dataDir: dir }
    );
    assert.equal(cfg.mcp.enabled, false);
    assert.equal(cfg.mcp.enabledManagedBy, 'environment');
    assert.equal(cfg.mcp.publicUrl, 'https://env-mcp.example.com');
    assert.equal(cfg.mcp.publicUrlManagedBy, 'environment');
    assert.equal(cfg.mcp.standaloneEnabled, false, 'single-port cloud hosts disable standalone port 3100 unless MCP_PORT is set');
    assert.ok(cfg.allowedHosts.includes('env-mcp.example.com'));
    assert.ok(cfg.allowedHosts.includes('my-app.onrender.com'));

    // Without password, settings.mcp.enabled=true resolves safely to enabled=false (server refuses /mcp with 403).
    const noPw = resolveConfig({}, saved, { dataDir: dir });
    assert.equal(noPw.mcp.enabled, false);
    assert.equal(noPw.mcp.configuredEnabled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main port /mcp: refuses every request with 403 when no password is set and returns PASSWORD_REQUIRED on enable', async (t) => {
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      MCP_STANDALONE: 'false',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;

  // Every MCP / OAuth endpoint refuses with 403 without a password.
  for (const [method, p] of [
    ['POST', '/mcp'],
    ['GET', '/mcp'],
    ['GET', '/.well-known/oauth-authorization-server'],
    ['GET', '/.well-known/oauth-protected-resource/mcp'],
    ['POST', '/register'],
    ['GET', '/authorize'],
    ['POST', '/authorize/approve'],
    ['POST', '/token'],
    ['POST', '/revoke'],
  ]) {
    const res = await fetch(`${base}${p}`, { method });
    assert.equal(res.status, 403, `${method} ${p} should return 403 when no password is set`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }

  // Attempting to enable MCP via API without a password returns 400 PASSWORD_REQUIRED.
  const enableRes = await fetch(`${base}/api/mcp/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 400);
  const enableJson = await enableRes.json();
  assert.equal(enableJson.code, 'PASSWORD_REQUIRED');
  assert.equal(enableRes.headers.get('cache-control'), 'no-store');
});

test('main port /mcp: full OAuth 2.1 + PKCE, Host/Origin guards, static token mint/use/revoke, and password-change invalidation', { timeout: 30_000 }, async (t) => {
  const dir = mkTmpDir();
  let clockMs = Date.now();
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'true',
      MCP_STANDALONE: 'false',
      RENDER: 'true',
      RENDER_EXTERNAL_HOSTNAME: 'my-dash.onrender.com',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Set an in-app password via store before start so we can test changing it later.
  const { hashPassword } = await import('../src/settings/password.js');
  const store = createSettingsStore(dir);
  const pwRecord = await hashPassword(PASSWORD, { changedAt: Math.floor(clockMs / 1000) });
  store.update((s) => {
    s.password = pwRecord;
  });

  const addrs = await runtime.start();
  assert.equal(addrs.mcp, null, 'cloud single-port deploy must NOT open standalone port 3100');
  const base = `http://localhost:${addrs.main.port}`;
  const cookie = await login(base, PASSWORD);

  // While disabled, /mcp refuses with 403.
  const disabledMcp = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(disabledMcp.status, 403);

  // Enable MCP via UI API (single-port reload).
  const enableRes = await fetch(`${base}/api/mcp/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const statusAfterEnable = (await enableRes.json()).status;
  assert.equal(statusAfterEnable.enabled, true);
  assert.equal(statusAfterEnable.connectorUrl, 'https://my-dash.onrender.com/mcp');
  assert.equal(statusAfterEnable.standalonePort, null);
  assert.equal(runtime.addresses().mcp, null);

  // Unauthenticated /mcp returns 401 with resource_metadata header.
  const unauth = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') || '', /resource_metadata=.*oauth-protected-resource/);
  assert.equal(unauth.headers.get('cache-control'), 'no-store');

  // Disallowed Host rejected with 403 (DNS rebinding protection).
  // Node's fetch ignores the forbidden Host header, so use http.request directly.
  const http = await import('node:http');
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addrs.main.port,
        path: '/.well-known/oauth-authorization-server',
        method: 'GET',
        headers: { Host: 'evil.example.com' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostStatus, 403);

  // OAuth discovery works on the main port.
  const metaRes = await fetch(`${base}/.well-known/oauth-authorization-server`);
  assert.equal(metaRes.status, 200);
  assert.equal(metaRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(metaRes.headers.get('referrer-policy'), 'no-referrer');
  const meta = await metaRes.json();
  assert.equal(meta.issuer, 'https://my-dash.onrender.com/');

  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, 'https://my-dash.onrender.com/mcp');

  // Dynamic client registration -> authorize -> approve -> token -> POST /mcp.
  const reg = await (
    await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude Main Port', redirect_uris: ['http://localhost:9999/cb'], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  assert.ok(reg.client_id);

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authRes = await fetch(
    `${base}/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: reg.client_id,
      redirect_uri: 'http://localhost:9999/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st-main',
    })}`
  );
  assert.equal(authRes.status, 200);
  assert.equal(authRes.headers.get('x-frame-options'), 'DENY');
  const authHtml = await authRes.text();
  const requestId = authHtml.match(/name="request_id" value="([^"]+)"/)[1];

  // Cross-site POST to /authorize/approve is blocked with 403 (D10).
  const crossSite = await fetch(
    `${base}/authorize/approve`,
    form({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }, { Origin: 'https://evil.example.com' })
  );
  assert.equal(crossSite.status, 403);

  // Same-origin approval succeeds and issues auth code.
  const approve = await fetch(
    `${base}/authorize/approve`,
    form({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }, { Origin: `http://localhost:${addrs.main.port}` })
  );
  assert.equal(approve.status, 302);
  const code = new URL(approve.headers.get('location')).searchParams.get('code');
  assert.ok(code);

  const tokRes = await fetch(
    `${base}/token`,
    form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: 'http://localhost:9999/cb' })
  );
  assert.equal(tokRes.status, 200);
  const oauthTokens = await tokRes.json();
  assert.ok(oauthTokens.access_token);

  // OAuth token calls /mcp tools cleanly.
  const oauthClient = await connectMcp(`${base}/mcp`, oauthTokens.access_token);
  const { tools } = await oauthClient.listTools();
  assert.equal(tools.length, 15);
  await oauthClient.close();

  // Mint a named static Bearer token.
  const mintRes = await fetch(`${base}/api/mcp/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'Claude Code CLI' }),
  });
  assert.equal(mintRes.status, 201);
  const minted = await mintRes.json();
  assert.ok(minted.token.startsWith('pfd_mcp_'));

  // Raw token is NOT in settings.json or /api/mcp/status.
  const rawSettingsText = fs.readFileSync(store.path, 'utf8');
  assert.ok(!rawSettingsText.includes(minted.token), 'raw static token must never be written to settings.json');
  const settingsMtimeBefore = fs.statSync(store.path).mtimeMs;

  // Use the named static token on /mcp and confirm lastUsedAt updates in SQLite WITHOUT rewriting settings.json.
  const staticClient = await connectMcp(`${base}/mcp`, minted.token);
  const dashRes = await staticClient.callTool({ name: 'data_status', arguments: {} });
  assert.ok(!dashRes.isError);
  await staticClient.close();

  const settingsMtimeAfter = fs.statSync(store.path).mtimeMs;
  assert.equal(settingsMtimeAfter, settingsMtimeBefore, 'read-only MCP call must not rewrite settings.json');

  const statusAfterUse = await (await fetch(`${base}/api/mcp/status`, { headers: { Cookie: cookie } })).json();
  const tokRow = statusAfterUse.tokens.find((x) => x.id === minted.id);
  assert.ok(tokRow && tokRow.lastUsedAt, 'lastUsedAt should be recorded in SQLite');
  assert.ok(!JSON.stringify(statusAfterUse).includes(minted.token));
  assert.ok(!JSON.stringify(statusAfterUse).includes(store.read().mcp.tokens[0].hash));

  // Changing dashboard password invalidates OAuth tokens immediately, while named static token stays active.
  clockMs += 5000;
  const pwChange = await fetch(`${base}/api/setup/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD }),
  });
  assert.equal(pwChange.status, 200);
  const newCookie = pwChange.headers.get('set-cookie').split(';')[0];

  const revokedOauth = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${oauthTokens.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(revokedOauth.status, 401, 'password change must invalidate OAuth tokens immediately');

  const staticStillWorks = await connectMcp(`${base}/mcp`, minted.token);
  assert.equal((await staticStillWorks.listTools()).tools.length, 15);
  await staticStillWorks.close();

  // Revoking the static token takes effect immediately.
  const revTok = await fetch(`${base}/api/mcp/tokens/${encodeURIComponent(minted.id)}/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: newCookie },
    body: '{}',
  });
  assert.equal(revTok.status, 200);

  const staticAfterRevoke = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(staticAfterRevoke.status, 401, 'revoked static token must fail immediately');

  // Revoking an OAuth client removes it from connected apps list.
  const revClient = await fetch(`${base}/api/mcp/clients/${encodeURIComponent(reg.client_id)}/revoke`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: newCookie },
    body: '{}',
  });
  assert.equal(revClient.status, 200);
  assert.equal((await revClient.json()).status.clients.length, 0);

  // D9 step-up enforcement: past 15 minutes, all 5 remote mutations return 403 REAUTH_REQUIRED.
  clockMs += 16 * 60 * 1000;
  for (const [p, body] of [
    ['/api/mcp/settings', { enabled: false }],
    ['/api/mcp/tokens', { name: 'Late Token' }],
    ['/api/mcp/tokens/tok_missing/revoke', {}],
    ['/api/mcp/clients/client_missing/revoke', {}],
    ['/api/mcp/clients/revoke-all', {}],
  ]) {
    const res = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: newCookie },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, `${p} must require recent sign-in`);
    assert.equal((await res.json()).code, 'REAUTH_REQUIRED');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
});

test('env locks: MCP_ENABLED and MCP_PUBLIC_URL return 409 MANAGED_BY_ENVIRONMENT', async (t) => {
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'true',
      APP_PASSWORD: PASSWORD,
      MCP_ENABLED: 'true',
      MCP_PUBLIC_URL: 'https://env-locked.example.com',
      MCP_API_TOKEN: 'k'.repeat(40),
      MCP_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addrs = await runtime.start();
  assert.ok(addrs.mcp?.port > 0, 'standalone port still opens when MCP_PORT is set');
  const base = `http://localhost:${addrs.main.port}`;
  const cookie = await login(base, PASSWORD);

  const st = await (await fetch(`${base}/api/mcp/status`, { headers: { Cookie: cookie } })).json();
  assert.equal(st.enabledManagedBy, 'environment');
  assert.equal(st.publicUrlManagedBy, 'environment');
  assert.equal(st.envTokenSet, true);
  assert.equal(st.connectorUrl, 'https://env-locked.example.com/mcp');

  const toggle = await fetch(`${base}/api/mcp/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(toggle.status, 409);
  assert.equal((await toggle.json()).code, 'MANAGED_BY_ENVIRONMENT');

  const changeUrl = await fetch(`${base}/api/mcp/settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ publicUrl: 'https://other.example.com' }),
  });
  assert.equal(changeUrl.status, 409);
  assert.equal((await changeUrl.json()).code, 'MANAGED_BY_ENVIRONMENT');

  // MCP_API_TOKEN works on BOTH main port /mcp and standalone port!
  const mainClient = await connectMcp(`${base}/mcp`, 'k'.repeat(40));
  assert.equal((await mainClient.listTools()).tools.length, 15);
  await mainClient.close();

  const standaloneClient = await connectMcp(`http://localhost:${addrs.mcp.port}/mcp`, 'k'.repeat(40));
  assert.equal((await standaloneClient.listTools()).tools.length, 15);
  await standaloneClient.close();
});

test('MCP OAuth /authorize uses Referrer-Policy: same-origin, handles Origin: null safely, and approves cleanly in real Chrome', { timeout: 60_000 }, async (t) => {
  const http = await import('node:http');
  const { createCdpClient, requireChrome } = await import('./cdp-helper.js');

  const dir = mkTmpDir('pfd-mcp-oauth-csrf-');
  let receivedCallback = null;
  const cbServer = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.url?.startsWith('/cb')) receivedCallback = req.url;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><title>Callback OK</title><p id="ok">connected</p>');
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const redirectUri = `http://127.0.0.1:${cbServer.address().port}/cb`;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'true',
      APP_PASSWORD: PASSWORD,
      MCP_ENABLED: 'true',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    await new Promise((r) => cbServer.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;
  const reg = await (
    await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Chrome OAuth Test', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
    })
  ).json();

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authorizeUrl = `${base}/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st-csrf',
  })}`;

  const authRes = await fetch(authorizeUrl);
  assert.equal(authRes.status, 200);
  assert.equal(authRes.headers.get('referrer-policy'), 'same-origin');
  const authHtml = await authRes.text();
  assert.match(authHtml, /<meta name="robots" content="noindex, nofollow">/);
  const requestId = authHtml.match(/name="request_id" value="([^"]+)"/)[1];

  // Origin: null without Sec-Fetch-Site or with cross-site Sec-Fetch-Site must still be blocked.
  const nullNoFetchSite = await fetch(
    `${base}/authorize/approve`,
    form({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }, { Origin: 'null' })
  );
  assert.equal(nullNoFetchSite.status, 403);

  const nullCrossSite = await fetch(
    `${base}/authorize/approve`,
    form({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' })
  );
  assert.equal(nullCrossSite.status, 403);

  // Origin: null WITH Sec-Fetch-Site: same-origin (browser/proxy no-referrer form POST) is allowed.
  const nullSameOrigin = await fetch(
    `${base}/authorize/approve`,
    form({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' })
  );
  assert.equal(nullSameOrigin.status, 302);
  assert.ok(new URL(nullSameOrigin.headers.get('location')).searchParams.get('code'));

  // Real Chrome CDP test: navigate to /authorize, enter password, submit HTML form, verify callback receives code.
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const browserVerifier = crypto.randomBytes(32).toString('base64url');
  const browserChallenge = crypto.createHash('sha256').update(browserVerifier).digest('base64url');
  const browserAuthUrl = `${base}/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: redirectUri,
    code_challenge: browserChallenge,
    code_challenge_method: 'S256',
    state: 'st-chrome',
  })}`;

  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  try {
    await cdp.send('Page.navigate', { url: browserAuthUrl });
    await cdp.waitFor(`Boolean(document.querySelector('input[name="passphrase"]'))`);
    await cdp.evalJs(`(() => {
      const input = document.querySelector('input[name="passphrase"]');
      input.value = ${JSON.stringify(PASSWORD)};
      document.querySelector('button[name="decision"][value="allow"]').click();
    })()`);
    await cdp.waitFor(`document.querySelector('#ok')?.textContent === 'connected'`);
  } finally {
    await cdp.close();
  }

  assert.ok(receivedCallback, 'Chrome form submit should redirect to the callback URI');
  const cbUrl = new URL(receivedCallback, redirectUri);
  assert.equal(cbUrl.searchParams.get('state'), 'st-chrome');
  const browserCode = cbUrl.searchParams.get('code');
  assert.ok(browserCode);

  const tokRes = await fetch(
    `${base}/token`,
    form({ grant_type: 'authorization_code', code: browserCode, code_verifier: browserVerifier, client_id: reg.client_id, redirect_uri: redirectUri })
  );
  assert.equal(tokRes.status, 200);
  assert.ok((await tokRes.json()).access_token);
});


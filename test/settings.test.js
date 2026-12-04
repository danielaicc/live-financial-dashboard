import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createWebLogin, requireRecentSignIn } from '../src/webAuth.js';
import { PlaidApiError } from '../src/plaid/client.js';
import {
  SETTINGS_FILENAME,
  SettingsFileError,
  clientFingerprint,
  createSettingsStore,
  defaultSettings,
} from '../src/settings/store.js';
import { resolveConfig } from '../src/settings/resolve.js';
import { createFakePlaid } from './fake-plaid.js';
import { CANARIES, assertNoCanaries, captureLogs, exerciseEndpoints } from './canary.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function mkTmpDir(prefix = 'pfd-settings-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// --- D1 & D6: Settings store -------------------------------------------------

test('settings store: read returns defaults without creating a file; update writes atomically with 0600', () => {
  const dir = mkTmpDir();
  const dataDir = path.join(dir, 'data');
  try {
    const store = createSettingsStore(dataDir);
    assert.equal(fs.existsSync(store.path), false);
    const initial = store.read();
    assert.equal(initial.version, 1);
    assert.equal(initial.mode, 'real');
    assert.equal(fs.existsSync(store.path), false, 'read() must not create settings.json');

    const saved = store.update((s) => {
      s.plaid.clientId = 'client-demo-1234';
      s.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
      s.plaid.verifiedAt.sandbox = '2026-12-04T18:00:00Z';
      s.plaid.products.sandbox.transactions = 'ok';
      s.plaid.products.sandbox.liabilities = 'ok';
    });
    assert.equal(saved.plaid.clientId, 'client-demo-1234');
    assert.equal(fs.existsSync(store.path), true);

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(store.path).mode & 0o777, 0o600);
    }

    // No temp files left behind.
    assert.deepEqual(fs.readdirSync(dataDir), [SETTINGS_FILENAME]);

    // Round-trip read.
    const reread = store.read();
    assert.equal(reread.plaid.secrets.sandbox, CANARIES.plaidSandboxSecret);
    assert.equal(reread.plaid.products.sandbox.transactions, 'ok');
    assert.equal(clientFingerprint('client-demo-1234').length, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings store: corrupt settings.json stops startup with a clear message and is left untouched', () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);
    const corruptText = '{ not valid json !!!';
    fs.writeFileSync(store.path, corruptText, { mode: 0o600 });

    assert.throws(
      () => store.read(),
      (err) => err instanceof SettingsFileError && /damaged/i.test(err.message)
    );
    assert.throws(
      () => loadConfig({}, { loadDotenv: false, dataDir: dir }),
      (err) => err instanceof SettingsFileError
    );
    assert.equal(fs.readFileSync(store.path, 'utf8'), corruptText, 'corrupt file must be left untouched');

    // Unsupported version is also refused and left untouched.
    const futureText = JSON.stringify({ version: 99 });
    fs.writeFileSync(store.path, futureText, { mode: 0o600 });
    assert.throws(
      () => store.read(),
      (err) => err instanceof SettingsFileError && /unsupported version/i.test(err.message)
    );
    assert.equal(fs.readFileSync(store.path, 'utf8'), futureText);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings store: publicView is strictly allow-listed and never leaks secrets or extra keys', () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);
    const rawWithExtras = {
      ...defaultSettings(),
      plaid: {
        ...defaultSettings().plaid,
        clientId: 'client_full_value_9876',
        secrets: {
          sandbox: CANARIES.plaidSandboxSecret,
          production: CANARIES.plaidProductionSecret,
        },
        verifiedAt: { sandbox: '2026-12-04T18:00:00Z', production: null },
      },
      password: {
        algo: 'scrypt',
        N: 32768,
        r: 8,
        p: 1,
        salt: CANARIES.passwordSalt,
        hash: CANARIES.passwordHash,
        changedAt: 1796400000,
      },
      unexpectedSecretField: CANARIES.appPassword,
    };
    fs.writeFileSync(store.path, JSON.stringify(rawWithExtras), { mode: 0o600 });

    const view = store.publicView();
    assert.equal(view.plaid.hasClientId, true);
    assert.equal(view.plaid.clientIdHint, '9876');
    assert.equal(view.plaid.keys.sandbox.saved, true);
    assert.equal(view.plaid.keys.production.saved, true);
    assert.equal(view.password.set, true);
    assert.equal(view.password.changedAt, 1796400000);
    assert.equal(view.unexpectedSecretField, undefined);

    assertNoCanaries(view, {
      markers: [
        CANARIES.plaidSandboxSecret,
        CANARIES.plaidProductionSecret,
        CANARIES.passwordHash,
        CANARIES.passwordSalt,
        CANARIES.appPassword,
        'client_full_value_9876',
      ],
      label: 'store.publicView()',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- D2 & D3: Precedence table in resolveConfig and loadConfig wrapper -------

test('resolveConfig D2 precedence: Plaid group (env wins when both keys set; PLAID_ENV and PLAID_CONNECTION_LIMIT ignored otherwise)', () => {
  const appSettings = defaultSettings();
  appSettings.mode = 'real';
  appSettings.plaid.clientId = 'app-client-1234';
  appSettings.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
  appSettings.plaid.secrets.production = CANARIES.plaidProductionSecret;
  appSettings.plaid.verifiedAt.production = '2026-12-04T18:00:00Z';
  appSettings.plaid.liveSince = '2026-12-04T18:05:00Z';
  appSettings.plaid.plan = 'paid';

  // 1. Both keys in env -> env wins completely; PLAID_ENV & PLAID_CONNECTION_LIMIT apply.
  const fromEnv = resolveConfig(
    {
      PLAID_CLIENT_ID: 'env-client',
      PLAID_SECRET: 'env-secret',
      PLAID_ENV: 'sandbox',
      PLAID_CONNECTION_LIMIT: '7',
    },
    appSettings
  );
  assert.equal(fromEnv.sources.plaid, 'environment');
  assert.equal(fromEnv.plaid.clientId, 'env-client');
  assert.equal(fromEnv.plaid.secret, 'env-secret');
  assert.equal(fromEnv.plaid.env, 'sandbox');
  assert.equal(fromEnv.plaid.connectionLimit, 7);
  assert.equal(fromEnv.mode, 'sandbox');

  // 2. No keys in env -> settings.json wins; PLAID_ENV and PLAID_CONNECTION_LIMIT are BOTH ignored!
  const fromAppPaid = resolveConfig(
    {
      PLAID_ENV: 'sandbox',
      PLAID_CONNECTION_LIMIT: '10',
    },
    appSettings
  );
  assert.equal(fromAppPaid.sources.plaid, 'app');
  assert.equal(fromAppPaid.mode, 'real');
  assert.equal(fromAppPaid.plaid.env, 'production');
  assert.equal(fromAppPaid.plaid.enabled, true);
  assert.equal(fromAppPaid.plaid.clientId, 'app-client-1234');
  assert.equal(fromAppPaid.plaid.connectionLimit, 0, 'paid plan removes app limit even when PLAID_CONNECTION_LIMIT=10 in env');

  // 3. Even invalid PLAID_ENV / PLAID_CONNECTION_LIMIT are ignored without env keys.
  const ignoredInvalid = resolveConfig(
    { PLAID_ENV: 'garbage', PLAID_CONNECTION_LIMIT: 'not-a-number' },
    { ...appSettings, plaid: { ...appSettings.plaid, plan: 'trial' } }
  );
  assert.equal(ignoredInvalid.plaid.env, 'production');
  assert.equal(ignoredInvalid.plaid.connectionLimit, 10);

  // 4. Real mode without liveSince keeps Plaid off even if Sandbox/Production secrets exist (D4).
  const notLiveYet = resolveConfig(
    {},
    {
      ...appSettings,
      plaid: { ...appSettings.plaid, liveSince: null, plan: null },
    }
  );
  assert.equal(notLiveYet.mode, 'real');
  assert.equal(notLiveYet.plaid.env, 'production');
  assert.equal(notLiveYet.plaid.enabled, false);
  assert.equal(notLiveYet.plaid.connectionLimit, 10);

  // 5. Sandbox mode uses sandbox secret and sandbox database.
  const inSandbox = resolveConfig({}, { ...appSettings, mode: 'sandbox' });
  assert.equal(inSandbox.mode, 'sandbox');
  assert.equal(inSandbox.plaid.env, 'sandbox');
  assert.equal(inSandbox.plaid.enabled, true);
  assert.equal(inSandbox.plaid.secret, CANARIES.plaidSandboxSecret);
  assert.match(inSandbox.databasePath, /finance-sandbox\.db$/);
});

test('resolveConfig D2 precedence: password, publicUrl, redirectUri, and linkMode groups', () => {
  const s = defaultSettings();
  s.password = { algo: 'scrypt', N: 32768, r: 8, p: 1, salt: CANARIES.passwordSalt, hash: CANARIES.passwordHash, changedAt: 1700000000 };
  s.web.publicUrl = 'https://app-url.example.com';
  s.plaid.redirectUri = 'https://app-url.example.com/';
  s.plaid.linkMode = 'hosted';

  // App-managed when env vars are absent.
  const fromApp = resolveConfig({}, s);
  assert.equal(fromApp.sources.password, 'app');
  assert.equal(fromApp.web.hasPassword, true);
  assert.equal(fromApp.web.password, undefined);
  assert.equal(fromApp.web.passwordHash.hash, CANARIES.passwordHash);
  assert.equal(fromApp.sources.publicUrl, 'app');
  assert.equal(fromApp.web.enabled, true);
  assert.equal(fromApp.web.publicUrl, 'https://app-url.example.com');
  assert.ok(fromApp.allowedHosts.includes('app-url.example.com'));
  assert.equal(fromApp.sources.redirectUri, 'app');
  assert.equal(fromApp.plaid.redirectUri, 'https://app-url.example.com/');
  assert.equal(fromApp.sources.linkMode, 'app');
  assert.equal(fromApp.plaid.linkMode, 'hosted');

  // Environment wins per group independently.
  const fromEnv = resolveConfig(
    {
      APP_PASSWORD: 'env-password-1234',
      WEB_PUBLIC_URL: 'https://env-url.example.com/',
      PLAID_REDIRECT_URI: 'https://env-url.example.com/oauth',
      PLAID_LINK_MODE: 'embedded',
    },
    s
  );
  assert.equal(fromEnv.sources.password, 'environment');
  assert.equal(fromEnv.web.password, 'env-password-1234');
  assert.equal(fromEnv.web.passwordHash, undefined);
  assert.equal(fromEnv.sources.publicUrl, 'environment');
  assert.equal(fromEnv.web.publicUrl, 'https://env-url.example.com');
  assert.ok(fromEnv.allowedHosts.includes('env-url.example.com'));
  assert.equal(fromEnv.sources.redirectUri, 'environment');
  assert.equal(fromEnv.plaid.redirectUri, 'https://env-url.example.com/oauth');
  assert.equal(fromEnv.sources.linkMode, 'environment');
  assert.equal(fromEnv.plaid.linkMode, 'embedded');

  // Invalid PLAID_LINK_MODE is rejected.
  assert.throws(() => resolveConfig({ PLAID_LINK_MODE: 'popup' }, s), /PLAID_LINK_MODE/);
});

test('loadConfig wrapper reads settings.json from explicit dataDir and skips it when loadDotenv is false', () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);
    store.update((s) => {
      s.plaid.linkMode = 'hosted';
    });

    const withDir = loadConfig({}, { loadDotenv: false, dataDir: dir });
    assert.equal(withDir.plaid.linkMode, 'hosted');
    assert.equal(withDir.sources.linkMode, 'app');

    const withoutDir = loadConfig({}, { loadDotenv: false });
    assert.equal(withoutDir.plaid.linkMode, 'auto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- D10: Same-origin check --------------------------------------------------

test('D10 same-origin check refuses cross-origin POSTs and allows same-origin and configured public origins', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({
    db,
    plaid: createFakePlaid({ env: 'sandbox' }),
    allowedHosts: ['finance.example.com'],
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const post = (headers) =>
    fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: '{}',
    });

  try {
    // Neither header (CLI / tests): allowed.
    assert.equal((await post({})).status, 200);
    // Same-origin Sec-Fetch-Site and matching Origin: allowed.
    assert.equal((await post({ 'Sec-Fetch-Site': 'same-origin', Origin: `http://127.0.0.1:${port}` })).status, 200);
    assert.equal((await post({ 'Sec-Fetch-Site': 'none' })).status, 200);
    // Configured non-loopback public origin (e.g. behind a reverse proxy): allowed.
    assert.equal((await post({ 'Sec-Fetch-Site': 'same-origin', Origin: 'https://finance.example.com' })).status, 200);

    // Cross-site Sec-Fetch-Site: refused with 403.
    assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await post({ 'Sec-Fetch-Site': 'same-site' })).status, 403);

    // Mismatched Origin host or port: refused with 403.
    assert.equal((await post({ Origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await post({ Origin: `http://127.0.0.1:${port + 1}` })).status, 403);
    assert.equal((await post({ Origin: 'null' })).status, 403);

    // GET requests are not blocked by cross-site headers.
    const getRes = await fetch(`${base}/api/status`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(getRes.status, 200);
  } finally {
    server.close();
  }
});

// --- D9: Step-up helper requireRecentSignIn ----------------------------------

test('D9 requireRecentSignIn: remote session older than 15 minutes gets 403 REAUTH_REQUIRED, fresh remote and local pass', async () => {
  const db = openDatabase(':memory:');
  let clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
  let publicPort;
  const webLogin = createWebLogin({
    db,
    password: 'long-step-up-password',
    publicPort: () => publicPort,
    now: () => clockMs,
  });

  // Mount a test-only route via createApp's optional route group mechanism (D12).
  const testRouteGroup = (app) => {
    app.post('/api/test-step-up', requireRecentSignIn(webLogin), (req, res) => {
      res.json({ ok: true });
    });
  };
  const app = createApp({
    db,
    plaid: createFakePlaid({ env: 'sandbox' }),
    webLogin,
    routes: [testRouteGroup],
  });

  const listen = () => new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const local = await listen();
  const remote = await listen();
  publicPort = remote.address().port;
  const localBase = `http://127.0.0.1:${local.address().port}`;
  const remoteBase = `http://127.0.0.1:${publicPort}`;

  try {
    // 1. Local request is exempt even without signing in.
    const localRes = await fetch(`${localBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(localRes.status, 200);
    assert.deepEqual(await localRes.json(), { ok: true });

    // 2. Remote sign-in creates a fresh session -> allowed within 15 minutes.
    const loginRes = await fetch(`${remoteBase}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'long-step-up-password' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    clockMs += 14 * 60 * 1000;
    const freshRes = await fetch(`${remoteBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    assert.equal(freshRes.status, 200);

    // 3. Past 15 minutes -> still signed in for normal routes, but 403 REAUTH_REQUIRED on step-up.
    clockMs += 2 * 60 * 1000; // now 16 minutes since sign-in
    const statusStillOk = await fetch(`${remoteBase}/api/status`, { headers: { Cookie: cookie } });
    assert.equal(statusStillOk.status, 200);

    const staleRes = await fetch(`${remoteBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    assert.equal(staleRes.status, 403);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.code, 'REAUTH_REQUIRED');

    // 4. Signing in again refreshes the session and allows the step-up route.
    const relogin = await fetch(`${remoteBase}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'long-step-up-password' }),
    });
    const freshCookie = relogin.headers.get('set-cookie').split(';')[0];
    const retryRes = await fetch(`${remoteBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: freshCookie },
      body: '{}',
    });
    assert.equal(retryRes.status, 200);
  } finally {
    local.close();
    remote.close();
  }
});

// --- D6 rule 7, rule 8 & D12 capabilities ------------------------------------

test('D6 rule 8 & rule 7: malformed JSON returns generic 400 without logging body; PlaidApiError carries request_id', async () => {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'sandbox' });
  plaid.errors.createLinkToken = [new PlaidApiError('INVALID_INPUT', 'bad input', 'INVALID_REQUEST', 'req-abc-123')];

  const app = createApp({ db, plaid });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Malformed JSON carrying a canary secret must return generic 400 and not log the body.
    const { result: badRes, logs } = await captureLogs(() =>
      fetch(`${base}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: `{"secret":"${CANARIES.plaidProductionSecret}"`,
      })
    );
    assert.equal(badRes.status, 400);
    const bodyText = await badRes.text();
    assert.deepEqual(JSON.parse(bodyText), { error: 'Invalid JSON request body.' });
    assertNoCanaries(bodyText, { markers: [CANARIES.plaidProductionSecret], label: 'malformed JSON response' });
    assertNoCanaries(logs.join('\n'), { markers: [CANARIES.plaidProductionSecret], label: 'malformed JSON logs' });
    assert.ok(logs.some((l) => l.includes('SyntaxError')), 'logs error type only');

    // PlaidApiError carries request_id.
    const errRes = await fetch(`${base}/api/link/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(errRes.status, 502);
    const errBody = await errRes.json();
    assert.equal(errBody.code, 'INVALID_INPUT');
    assert.equal(errBody.request_id, 'req-abc-123');

    // /api/status reports capabilities (all false by default).
    const st = await (await fetch(`${base}/api/status`)).json();
    assert.deepEqual(st.capabilities, {
      plaidSetup: false,
      linkSessions: false,
      password: false,
      diagnostics: false,
      backups: false,
    });
  } finally {
    server.close();
  }

  // Optional route groups passed to createApp are mounted and reflected in /api/status capabilities.
  const appWithRoutes = createApp({
    db,
    plaid: createFakePlaid({ env: 'sandbox' }),
    routes: [
      {
        name: 'plaidSetup',
        register(a) {
          a.get('/api/test-optional', (req, res) => res.json({ mounted: true }));
        },
      },
    ],
  });
  const srv2 = await new Promise((resolve) => {
    const s = appWithRoutes.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base2 = `http://127.0.0.1:${srv2.address().port}`;
  try {
    assert.deepEqual(await (await fetch(`${base2}/api/test-optional`)).json(), { mounted: true });
    const st2 = await (await fetch(`${base2}/api/status`)).json();
    assert.equal(st2.capabilities.plaidSetup, true);
    assert.equal(st2.capabilities.linkSessions, false);
  } finally {
    srv2.close();
  }
});

// --- D6 rule 1 / Invariant I3: Import-boundary enforcement -------------------

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const IMPORT_RE =
  /(?:\b(?:import|export)\s+[^'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\))/g;

/**
 * Scans every JS file under `srcDir` and returns any unauthorized file that
 * imports `settings/store.js` or directly reads `settings.json`.
 * Allowed files (architecture D6 rule 1): `src/runtime.js`, `src/config.js`,
 * and anything inside `src/settings/`.
 */
function findSettingsStoreViolations(srcDir) {
  const storePath = path.resolve(srcDir, 'settings', 'store.js');
  const allowed = new Set([
    path.resolve(srcDir, 'runtime.js'),
    path.resolve(srcDir, 'config.js'),
  ]);
  const settingsDir = path.resolve(srcDir, 'settings') + path.sep;
  const violations = [];

  for (const file of listJsFiles(srcDir)) {
    const abs = path.resolve(file);
    if (allowed.has(abs) || abs.startsWith(settingsDir)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    for (const match of text.matchAll(IMPORT_RE)) {
      const spec = match[1] || match[2] || match[3];
      if (!spec || !spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(abs), spec);
      if (target === storePath || `${target}.js` === storePath) {
        violations.push({ file: path.relative(srcDir, abs), specifier: spec });
      }
    }
    if (/['"`][^'"`]*settings\.json['"`]/.test(text)) {
      violations.push({ file: path.relative(srcDir, abs), specifier: 'settings.json' });
    }
  }
  return violations;
}

test('D6 import boundary (Invariant I3): only runtime.js, config.js, and src/settings/ may import the settings store', () => {
  assert.deepEqual(findSettingsStoreViolations(SRC_DIR), []);

  // Prove the check fails if another module imports the store.
  const tmpSrc = mkTmpDir('pfd-boundary-');
  try {
    fs.mkdirSync(path.join(tmpSrc, 'settings'), { recursive: true });
    fs.mkdirSync(path.join(tmpSrc, 'services'), { recursive: true });
    fs.writeFileSync(path.join(tmpSrc, 'settings', 'store.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmpSrc, 'config.js'), "import { x } from './settings/store.js';\nexport default x;\n");
    fs.writeFileSync(path.join(tmpSrc, 'services', 'rogue.js'), "import { x } from '../settings/store.js';\nexport default x;\n");

    const violations = findSettingsStoreViolations(tmpSrc);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, path.join('services', 'rogue.js'));
  } finally {
    fs.rmSync(tmpSrc, { recursive: true, force: true });
  }
});

// --- D6 / Invariant I1: Canary test over current endpoints -------------------

test('D6 canary test (Invariant I1): planted secrets never appear in any response, header, or log line', async () => {
  const db = openDatabase(':memory:');
  db.prepare(
    `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
     VALUES ('plaid', 'sandbox', 'item-canary', ?, 'Canary Bank')`
  ).run(CANARIES.accessToken);

  const webLogin = createWebLogin({ db, password: CANARIES.appPassword, always: false });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'sandbox' }), webLogin });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await exerciseEndpoints(
      base,
      [
        { method: 'GET', path: '/api/status' },
        { method: 'GET', path: '/api/accounts' },
        { method: 'GET', path: '/api/overview' },
        { method: 'GET', path: '/api/meta' },
        { method: 'GET', path: '/api/session' },
        { method: 'POST', path: '/api/sync', body: {} },
        { method: 'POST', path: '/api/sync', rawBody: `{"bad":"${CANARIES.plaidSandboxSecret}"` },
        { method: 'POST', path: '/login', body: { password: CANARIES.appPassword } },
      ],
      { markers: Object.values(CANARIES) }
    );
  } finally {
    server.close();
  }
});

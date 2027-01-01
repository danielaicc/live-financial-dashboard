import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { loadConfig } from '../src/config.js';
import { createWebLogin, requireRecentSignIn } from '../src/webAuth.js';
import { PlaidApiError, createPlaidClient } from '../src/plaid/client.js';
import {
  SETTINGS_FILENAME,
  SettingsFileError,
  clientFingerprint,
  createSettingsStore,
  defaultSettings,
} from '../src/settings/store.js';
import { resolveConfig } from '../src/settings/resolve.js';
import { createFakePlaid } from './fake-plaid.js';
import { CANARIES, assertNoCanaries, captureLogs, listRegisteredRoutes, runFullCanarySweep } from './canary.js';
import { correctionRouteCases } from './corrections-canary.js';
import { goalRouteCases } from './goals-canary.js';
import { peopleRouteCases } from './people-canary.js';
import { folderRouteCases } from './folders-canary.js';
import { bankFeedRouteCases, createCanaryBankFeed, FEED_SECRET } from './bank-feeds-canary.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function mkTmpDir(prefix = 'pfd-settings-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawRequest(port, { method = 'GET', reqPath = '/api/status', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// --- D1 & D6: Settings store -------------------------------------------------

test('settings store: read returns defaults without creating a file; update fsyncs and writes atomically with 0600, and accepts BOM', () => {
  const dir = mkTmpDir();
  const dataDir = path.join(dir, 'data');
  try {
    const store = createSettingsStore(dataDir);
    assert.equal(fs.existsSync(store.path), false);
    const initial = store.read();
    assert.equal(initial.version, 1);
    assert.equal(initial.mode, 'real');
    assert.equal(fs.existsSync(store.path), false, 'read() must not create settings.json');

    let fsyncCalls = 0;
    const origFsync = fs.fsyncSync;
    fs.fsyncSync = (...args) => {
      fsyncCalls += 1;
      return origFsync(...args);
    };
    let saved;
    try {
      saved = store.update((s) => {
        s.plaid.clientId = 'client-demo-1234';
        s.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
        s.plaid.verifiedAt.sandbox = '2026-12-04T18:00:00Z';
        s.plaid.products.sandbox.transactions = 'ok';
        s.plaid.products.sandbox.liabilities = 'ok';
      });
    } finally {
      fs.fsyncSync = origFsync;
    }
    assert.equal(fsyncCalls, 1, 'update() must fsync the temporary file before renaming');
    assert.equal(saved.plaid.clientId, 'client-demo-1234');
    assert.equal(fs.existsSync(store.path), true);

    const firstStat = fs.statSync(store.path);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(firstStat.mode & 0o777, 0o600);
    }

    // Second update must atomically replace via rename (new inode on POSIX).
    store.update((s) => {
      s.plaid.plan = 'trial';
    });
    const secondStat = fs.statSync(store.path);
    if (process.platform !== 'win32') {
      assert.notEqual(secondStat.ino, firstStat.ino, 'atomic rename must replace the file with a new inode');
    }

    // No temp files left behind.
    assert.deepEqual(fs.readdirSync(dataDir), [SETTINGS_FILENAME]);

    // UTF-8 BOM (as written by Windows Notepad) is accepted cleanly.
    const raw = fs.readFileSync(store.path, 'utf8');
    fs.writeFileSync(store.path, `\uFEFF${raw}`, { mode: 0o600 });
    const reread = store.read();
    assert.equal(reread.plaid.secrets.sandbox, CANARIES.plaidSandboxSecret);
    assert.equal(reread.plaid.plan, 'trial');
    assert.equal(clientFingerprint('client-demo-1234').length, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings store: stale-temp cleanup removes only old exact-pattern regular files and leaves fresh or neighbour files untouched', () => {
  const dir = mkTmpDir();
  const dataDir = path.join(dir, 'data');
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);

    // Matching name that is a directory (sorts before oldStale): must survive and not abort cleanup.
    const matchingDir = path.join(dataDir, '.settings.json.11111.fedcba987654.tmp');
    fs.mkdirSync(matchingDir);
    fs.utimesSync(matchingDir, tenMinAgo, tenMinAgo);

    // Old regular file matching the exact store pattern: MUST be deleted.
    const oldStale = path.join(dataDir, '.settings.json.99999.abcdef123456.tmp');
    fs.writeFileSync(oldStale, '{"crashed":true}', { mode: 0o600 });
    fs.utimesSync(oldStale, tenMinAgo, tenMinAgo);

    // Fresh regular file matching the exact store pattern (another process mid-save): MUST survive.
    const freshTmp = path.join(dataDir, '.settings.json.88888.0123456789ab.tmp');
    fs.writeFileSync(freshTmp, '{"saving":true}', { mode: 0o600 });

    // Neighbour files (even when old): MUST all survive.
    const survivors = [
      path.join(dataDir, '.settings.json.backup.tmp'),
      path.join(dataDir, '.settings.json.tmp'),
      path.join(dataDir, 'other.tmp'),
      path.join(dataDir, 'finance-production.db-wal'),
    ];
    for (const file of survivors) {
      fs.writeFileSync(file, 'keep', { mode: 0o600 });
      fs.utimesSync(file, tenMinAgo, tenMinAgo);
    }

    createSettingsStore(dataDir);

    assert.equal(fs.existsSync(oldStale), false, 'old exact-pattern temp file must be removed');
    assert.equal(fs.existsSync(freshTmp), true, 'fresh temp file from an active save must survive');
    assert.equal(fs.existsSync(matchingDir), true, 'directory with matching name must survive');
    for (const file of survivors) {
      assert.equal(fs.existsSync(file), true, `${path.basename(file)} must survive`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings store: corrupt, wrong-typed, or bad-enum settings stop startup, leave file untouched, and give D1 recovery action', () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);

    const badPayloads = [
      ['invalid JSON', '{ not valid json !!!'],
      ['non-object JSON', '[]'],
      ['missing version', JSON.stringify({ mode: 'real' })],
      ['unsupported version', JSON.stringify({ version: 99 })],
      ['wrong container type', JSON.stringify({ version: 1, plaid: 'bad' })],
      ['number secret', JSON.stringify({ version: 1, plaid: { secrets: { sandbox: 12345 } } })],
      ['plain-text password', JSON.stringify({ version: 1, password: 'my-secret-password' })],
      ['password without hash', JSON.stringify({ version: 1, password: { algo: 'scrypt', salt: 'abc' } })],
      ['password without salt', JSON.stringify({ version: 1, password: { algo: 'scrypt', hash: 'abc' } })],
      ['string counter', JSON.stringify({ version: 1, counters: { productionConnections: { abcdef123456: '3' } } })],
      ['fractional counter', JSON.stringify({ version: 1, counters: { productionConnections: { abcdef123456: 1.5 } } })],
      ['negative counter', JSON.stringify({ version: 1, counters: { productionConnections: { abcdef123456: -1 } } })],
      ['invalid mode', JSON.stringify({ version: 1, mode: 'demo' })],
      ['invalid linkMode', JSON.stringify({ version: 1, plaid: { linkMode: 'popup' } })],
    ];

    for (const [label, content] of badPayloads) {
      fs.writeFileSync(store.path, content, { mode: 0o600 });
      assert.throws(
        () => store.read(),
        (err) => {
          assert.ok(err instanceof SettingsFileError, `${label}: expected SettingsFileError`);
          assert.doesNotMatch(err.message, /backup/i, `${label}: must not tell user to restore from a backup`);
          assert.match(err.message, /move/i, `${label}: must tell user to move the file out of the data folder`);
          if (label === 'missing version') {
            assert.match(err.message, /damaged/i, 'missing version should report damaged rather than unsupported version');
          }
          return true;
        }
      );
      assert.throws(() => loadConfig({}, { loadDotenv: false, dataDir: dir }), SettingsFileError);
      assert.equal(fs.readFileSync(store.path, 'utf8'), content, `${label}: file must be left untouched`);
    }

    // Valid file, then update() with bad enum is refused immediately before writing.
    fs.rmSync(store.path, { force: true });
    store.update((s) => {
      s.mode = 'real';
    });
    assert.throws(
      () =>
        store.update((s) => {
          s.mode = 'demo';
        }),
      SettingsFileError
    );
    assert.throws(
      () =>
        store.update((s) => {
          s.plaid.linkMode = 'popup';
        }),
      SettingsFileError
    );
    assert.equal(store.read().mode, 'real');
    assert.equal(store.read().plaid.linkMode, 'auto');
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

  // 2. No keys in env -> settings.json wins; PLAID_ENV and PLAID_CONNECTION_LIMIT are BOTH ignored.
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

  // 4. Real mode without liveSince keeps Plaid off even if Production secret exists (D4).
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

  // 6. demo mode is not accepted before PR-13.
  assert.throws(() => resolveConfig({}, { ...appSettings, mode: 'demo' }), /Invalid mode/);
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

  // Invalid values report the right source name (env vs settings.json).
  assert.throws(() => resolveConfig({ PLAID_LINK_MODE: 'popup' }, s), /PLAID_LINK_MODE/);
  assert.throws(() => resolveConfig({}, { ...s, plaid: { ...s.plaid, linkMode: 'popup' } }), /settings\.json/);
  assert.throws(() => resolveConfig({}, { ...s, web: { publicUrl: 'http://plain.example.com' } }), /settings\.json/);
});

test('loadConfig wrapper reads settings.json from explicit dataDir and skips it when loadDotenv is false', () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);
    store.update((s) => {
      s.plaid.linkMode = 'hosted';
    });

    // Explicit dataDir reads settings.json from that folder.
    const withDir = loadConfig({}, { loadDotenv: false, dataDir: dir });
    assert.equal(withDir.plaid.linkMode, 'hosted');
    assert.equal(withDir.sources.linkMode, 'app');

    // Even when DATABASE_PATH points into the folder containing settings.json,
    // passing loadDotenv: false without dataDir skips reading settings.json (D3).
    const skipped = loadConfig({ DATABASE_PATH: path.join(dir, 'finance-production.db') }, { loadDotenv: false });
    assert.equal(skipped.plaid.linkMode, 'auto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- D10: Same-origin check --------------------------------------------------

test('D10 same-origin check refuses cross-origin POSTs, keeps OPTIONS as 415, handles ::1 and mixed-case allowedHosts', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({
    db,
    plaid: createFakePlaid({ env: 'sandbox' }),
    allowedHosts: ['Finance.Example.COM'],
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
    // Mixed-case allowedHosts entry is matched case-insensitively on both Host and Origin.
    assert.equal((await post({ 'Sec-Fetch-Site': 'same-origin', Origin: 'https://finance.example.com' })).status, 200);
    assert.equal((await rawRequest(port, { headers: { Host: 'finance.example.com' } })).status, 200);
    assert.equal((await rawRequest(port, { headers: { Host: 'FINANCE.EXAMPLE.COM' } })).status, 200);

    // IPv6 loopback ([::1] and [::1]:port) is accepted as local.
    assert.equal((await rawRequest(port, { headers: { Host: '[::1]' } })).status, 200);
    const v6Post = await rawRequest(port, {
      method: 'POST',
      reqPath: '/api/sync',
      headers: {
        Host: `[::1]:${port}`,
        Origin: `http://[::1]:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(v6Post.status, 200);

    // Cross-site Sec-Fetch-Site: refused with 403 and host-name hint.
    const crossSite = await post({ 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(crossSite.status, 403);
    const errMsg = (await crossSite.json()).error;
    assert.match(errMsg, /WEB_PUBLIC_URL/);
    assert.match(errMsg, /host name to ALLOWED_HOSTS/);
    assert.equal((await post({ 'Sec-Fetch-Site': 'same-site' })).status, 403);

    // Mismatched Origin host or port: refused with 403.
    assert.equal((await post({ Origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await post({ Origin: `http://127.0.0.1:${port + 1}` })).status, 403);
    assert.equal((await post({ Origin: 'null' })).status, 403);

    // Existing JSON-only rule for OPTIONS is preserved (415, same as main).
    const optRes = await fetch(`${base}/api/sync`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 415);

    // GET requests are not blocked by cross-site headers.
    const getRes = await fetch(`${base}/api/status`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(getRes.status, 200);
  } finally {
    server.close();
  }
});

// --- D9: Step-up helper requireRecentSignIn ----------------------------------

test('D9 requireRecentSignIn: exact 15:00 boundary passes, 15:01 gets 403 REAUTH_REQUIRED, local is exempt', async () => {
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

    // 2. Remote sign-in creates a fresh session.
    const loginRes = await fetch(`${remoteBase}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'long-step-up-password' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Exactly 15:00 (900 seconds): still allowed.
    clockMs += 15 * 60 * 1000;
    const atBoundary = await fetch(`${remoteBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    assert.equal(atBoundary.status, 200);

    // 15:01 (901 seconds): normal routes still signed in, step-up returns 403 REAUTH_REQUIRED.
    clockMs += 1000;
    const statusStillOk = await fetch(`${remoteBase}/api/status`, { headers: { Cookie: cookie } });
    assert.equal(statusStillOk.status, 200);

    const pastBoundary = await fetch(`${remoteBase}/api/test-step-up`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: '{}',
    });
    assert.equal(pastBoundary.status, 403);
    assert.equal((await pastBoundary.json()).code, 'REAUTH_REQUIRED');

    // Signing in again refreshes the session and allows the step-up route.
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

test('D6 rule 8 & rule 7: malformed JSON logs ONLY the error type; real createPlaidClient propagates request_id', async () => {
  const db = openDatabase(':memory:');
  // Drive request_id through the REAL createPlaidClient's error conversion.
  const realClient = createPlaidClient({
    enabled: true,
    clientId: 'client-test',
    secret: CANARIES.plaidSandboxSecret,
    env: 'sandbox',
    adapter: async (config) => {
      const err = new Error(`Request failed with status code 400 (secret=${config.headers['PLAID-SECRET']})`);
      err.config = config;
      err.response = {
        status: 400,
        config,
        data: {
          error_code: 'INVALID_INPUT',
          error_message: 'bad input',
          error_type: 'INVALID_REQUEST',
          request_id: 'req-real-456',
        },
      };
      throw err;
    },
  });

  await assert.rejects(
    () => realClient.createLinkToken(),
    (err) => err instanceof PlaidApiError && err.code === 'INVALID_INPUT' && err.request_id === 'req-real-456'
  );

  const { createLinkSessionRoutes, createLinkSessionsService } = await import('../src/services/linkSessions.js');
  const linkSessions = createLinkSessionsService({ db, plaid: realClient, environment: 'sandbox', autoPoll: false, error: () => {} });
  const app = createApp({ db, plaid: realClient, routes: [createLinkSessionRoutes({ linkSessions })] });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Malformed JSON carrying a canary secret must return generic 400 and log ONLY "SyntaxError".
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
    assert.deepEqual(logs, ['[error] SyntaxError'], 'must log ONLY the error type, never the message or body');

    // PlaidApiError via real client carries request_id and never leaks the secret.
    const errRes = await fetch(`${base}/api/link/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(errRes.status, 502);
    const errBody = await errRes.json();
    assert.equal(errBody.code, 'INVALID_INPUT');
    assert.equal(errBody.request_id, 'req-real-456');
    assertNoCanaries(errBody, { markers: [CANARIES.plaidSandboxSecret], label: 'PlaidApiError response' });

    // /api/status reports capabilities (all false by default).
    const st = await (await fetch(`${base}/api/status`)).json();
    assert.deepEqual(st.capabilities, {
      plaidSetup: false,
      linkSessions: false,
      password: false,
      diagnostics: false,
      folders: false,
      backups: false,
      bankFeeds: false,
      mcpSetup: false,
      realEstateSetup: false,
      inAppUpdates: false,
      sampleData: false,
    });
  } finally {
    linkSessions.retire();
    server.close();
  }

  // Optional route groups (functions) + explicit capabilities option (D12).
  const appWithRoutes = createApp({
    db,
    plaid: createFakePlaid({ env: 'sandbox' }),
    routes: [
      (a) => {
        a.get('/api/test-optional', (req, res) => res.json({ mounted: true }));
      },
    ],
    capabilities: { plaidSetup: true },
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

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'new',
  'else',
  'do',
]);
const DIV_PRECEDING_PUNCT = new Set([')', ']']);

// Main's original static/dynamic import regex, kept as a second pass so the
// upgraded scanner can never regress below what `main` catches.
const LEGACY_IMPORT_RE =
  /(?:\b(?:import|export)\s+[^'"`]*?\bfrom\s*['"`]([^'"`]+)['"`]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|\brequire\s*\(\s*['"`]([^'"`]+)['"`]\s*\))/g;

/**
 * Linear-time JS token scanner for import-boundary checks.
 * Handles line (`//`) and block (`/* ... *\/`) comments, regular-expression
 * literals (including quotes inside `/["']/`), quoted strings, and template
 * literals with nested `${...}` expressions.
 */
function scanJsTokens(text) {
  const tokens = [];
  const n = text.length;
  const templateBraceStack = [];
  let i = 0;

  const readTemplateSegment = (startIdx) => {
    let j = startIdx;
    let val = '';
    while (j < n && text[j] !== '`') {
      if (text[j] === '\\' && j + 1 < n) {
        val += text[j + 1];
        j += 2;
        continue;
      }
      if (text[j] === '$' && text[j + 1] === '{') {
        tokens.push({ type: 'string', value: `${val}\${x}` });
        templateBraceStack.push(0);
        return j + 2;
      }
      val += text[j];
      j += 1;
    }
    tokens.push({ type: 'string', value: val });
    return j < n ? j + 1 : n;
  };

  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/') {
      if (text[i + 1] === '/') {
        i += 2;
        while (i < n && text[i] !== '\n') i += 1;
        continue;
      }
      if (text[i + 1] === '*') {
        i += 2;
        while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      const prev = tokens[tokens.length - 1];
      const startsRegex =
        !prev ||
        (prev.type === 'punct' && !DIV_PRECEDING_PUNCT.has(prev.value)) ||
        (prev.type === 'ident' && REGEX_PRECEDING_KEYWORDS.has(prev.value));
      if (startsRegex) {
        let j = i + 1;
        let inClass = false;
        while (j < n && text[j] !== '\n') {
          if (text[j] === '\\' && j + 1 < n) {
            j += 2;
            continue;
          }
          if (text[j] === '[') {
            inClass = true;
          } else if (text[j] === ']' && inClass) {
            inClass = false;
          } else if (text[j] === '/' && !inClass) {
            j += 1;
            while (j < n && ((text[j] >= 'a' && text[j] <= 'z') || (text[j] >= 'A' && text[j] <= 'Z'))) {
              j += 1;
            }
            break;
          }
          j += 1;
        }
        tokens.push({ type: 'regex' });
        i = j;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let val = '';
      while (j < n && text[j] !== quote) {
        if (text[j] === '\\' && j + 1 < n) {
          val += text[j + 1];
          j += 2;
          continue;
        }
        val += text[j];
        j += 1;
      }
      tokens.push({ type: 'string', value: val });
      i = j < n ? j + 1 : n;
      continue;
    }
    if (ch === '`') {
      i = readTemplateSegment(i + 1);
      continue;
    }
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop();
        i = readTemplateSegment(i + 1);
        continue;
      }
      templateBraceStack[templateBraceStack.length - 1] -= 1;
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      let j = i + 1;
      while (
        j < n &&
        ((text[j] >= 'a' && text[j] <= 'z') ||
          (text[j] >= 'A' && text[j] <= 'Z') ||
          (text[j] >= '0' && text[j] <= '9') ||
          text[j] === '_' ||
          text[j] === '$')
      ) {
        j += 1;
      }
      tokens.push({ type: 'ident', value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < n && ((text[j] >= '0' && text[j] <= '9') || text[j] === '.' || text[j] === '_')) {
        j += 1;
      }
      tokens.push({ type: 'number', value: text.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

/**
 * Scans every JS file under `srcDir` and returns any unauthorized file that
 * imports ANY file under `src/settings/` (preventing re-export bypasses,
 * multi-line imports, comments containing semicolons/quotes, side-effect imports,
 * imports after regular expressions with quotes, imports inside template
 * expressions, dynamic imports with built-up paths, or back-quoted paths) or
 * directly references `settings.json`.
 * Allowed files (architecture D6 rule 1): `src/runtime.js`, `src/config.js`,
 * and anything inside `src/settings/`.
 */
function findSettingsBoundaryViolations(srcDir) {
  const allowed = new Set([
    path.resolve(srcDir, 'runtime.js'),
    path.resolve(srcDir, 'config.js'),
  ]);
  const settingsDir = path.resolve(srcDir, 'settings');
  const settingsPrefix = settingsDir + path.sep;
  const violations = [];

  const pointsIntoSettings = (fromFile, spec) => {
    if (!spec || !spec.startsWith('.')) return false;
    // Strip template interpolations after the prefix so `../settings/${x}` still resolves inside settings/.
    const cleaned = spec.replace(/\$\{[^}]*\}/g, 'x');
    const target = path.resolve(path.dirname(fromFile), cleaned);
    return target === settingsDir || target.startsWith(settingsPrefix);
  };

  for (const file of listJsFiles(srcDir)) {
    const abs = path.resolve(file);
    if (allowed.has(abs) || abs.startsWith(settingsPrefix)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const rel = path.relative(srcDir, abs);
    const tokens = scanJsTokens(text);
    let flagged = false;
    let hasDynamicImport = false;

    for (let i = 0; i < tokens.length && !flagged; i += 1) {
      const tok = tokens[i];
      if (tok.type !== 'ident') continue;

      // Dynamic import(...) or require(...)
      if ((tok.value === 'import' || tok.value === 'require') && tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(') {
        hasDynamicImport = true;
        let depth = 0;
        const parts = [];
        for (let j = i + 1; j < tokens.length; j += 1) {
          if (tokens[j].type === 'punct' && tokens[j].value === '(') depth += 1;
          else if (tokens[j].type === 'punct' && tokens[j].value === ')') {
            depth -= 1;
            if (depth === 0) break;
          } else if (tokens[j].type === 'string') {
            parts.push(tokens[j].value);
          }
        }
        const joined = parts.join('');
        const pathJoined = parts.length ? path.join(...parts) : '';
        if (
          parts.some((p) => pointsIntoSettings(abs, p)) ||
          pointsIntoSettings(abs, joined) ||
          (pathJoined.startsWith('.') && pointsIntoSettings(abs, pathJoined))
        ) {
          violations.push({ file: rel, specifier: parts.join(' + ') });
          flagged = true;
        }
        continue;
      }

      // Side-effect import: `import '../settings/store.js';`
      if (tok.value === 'import' && tokens[i + 1]?.type === 'string') {
        if (pointsIntoSettings(abs, tokens[i + 1].value)) {
          violations.push({ file: rel, specifier: tokens[i + 1].value });
          flagged = true;
        }
        continue;
      }

      // Static import / re-export: `import ... from '...'` or `export ... from '...'`
      if (tok.value === 'import' || tok.value === 'export') {
        let j = i + 1;
        for (; j < tokens.length; j += 1) {
          const cur = tokens[j];
          if (cur.type === 'punct' && (cur.value === ';' || cur.value === '=' || cur.value === '(')) break;
          if (cur.type === 'ident' && (cur.value === 'import' || cur.value === 'export')) {
            j -= 1;
            break;
          }
          if (cur.type === 'ident' && cur.value === 'from' && tokens[j + 1]?.type === 'string') {
            if (pointsIntoSettings(abs, tokens[j + 1].value)) {
              violations.push({ file: rel, specifier: tokens[j + 1].value });
              flagged = true;
            }
            j += 1;
            break;
          }
        }
        i = j;
      }
    }

    if (!flagged && hasDynamicImport) {
      // Catch a built-up path stored in a variable before dynamic import(var),
      // e.g. `const base = '../settings/'; import(base + 'store.js');`.
      for (const tok of tokens) {
        if (tok.type === 'string' && pointsIntoSettings(abs, tok.value)) {
          violations.push({ file: rel, specifier: tok.value });
          flagged = true;
          break;
        }
      }
    }

    if (!flagged) {
      // Belt-and-suspenders pass using main's original pattern check.
      for (const match of text.matchAll(LEGACY_IMPORT_RE)) {
        const spec = match[1] || match[2] || match[3];
        if (pointsIntoSettings(abs, spec)) {
          violations.push({ file: rel, specifier: spec });
          flagged = true;
          break;
        }
      }
    }

    if (
      tokens.some((tok) => tok.type === 'string' && tok.value.includes('settings.json')) ||
      /['"`][^'"`]*settings\.json['"`]/.test(text)
    ) {
      violations.push({ file: rel, specifier: 'settings.json' });
    }
  }
  return violations;
}

test('D6 import boundary (Invariant I3): no module outside runtime.js, config.js, and src/settings/ may import anything under src/settings/', () => {
  assert.deepEqual(findSettingsBoundaryViolations(SRC_DIR), []);

  // Prove the check catches: direct store import, re-export inside src/settings/,
  // back-quoted import(), multi-line import (including comments with `;` and `'`),
  // side-effect import, imports after regex literals containing quotes, imports
  // inside template `${...}` expressions, and dynamic import() with built-up paths.
  const tmpSrc = mkTmpDir('pfd-boundary-');
  try {
    fs.mkdirSync(path.join(tmpSrc, 'settings'), { recursive: true });
    fs.mkdirSync(path.join(tmpSrc, 'services'), { recursive: true });
    fs.mkdirSync(path.join(tmpSrc, 'plaid'), { recursive: true });
    fs.writeFileSync(path.join(tmpSrc, 'settings', 'store.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmpSrc, 'settings', 'reexport.js'), "export { x } from './store.js';\n");
    fs.writeFileSync(path.join(tmpSrc, 'config.js'), "import { x } from './settings/store.js';\nexport default x;\n");
    fs.writeFileSync(path.join(tmpSrc, 'services', 'direct.js'), "import { x } from '../settings/store.js';\nexport default x;\n");
    fs.writeFileSync(path.join(tmpSrc, 'services', 'via-reexport.js'), "import { x } from '../settings/reexport.js';\nexport default x;\n");
    fs.writeFileSync(path.join(tmpSrc, 'services', 'backtick.js'), 'export const load = () => import(`../settings/store.js`);\n');
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'multiline.js'),
      "import {\n  x,\n} from\n  '../settings/store.js';\nexport default x;\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'multiline-semicolon-comment.js'),
      "import {\n  x, // the store; don't bypass D6\n} from '../settings/store.js';\nexport default x;\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'side-effect.js'),
      "import '../settings/store.js';\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'after-quoted-regex.js'),
      "const RE = /[\x22\x27]?([a-z0-9_]+)[\x22\x27]?/gi;\nconst Q = /\x27/;\nimport { x } from '../settings/store.js';\nexport default [RE, Q, x];\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'template-expr-import.js'),
      "export const load = async () => `${await import('../settings/store.js')}`;\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'built-concat.js'),
      "export const load = (f) => import('../settings/' + f);\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'built-var.js'),
      "const base = '../settings/';\nexport const load = () => import(base + 'store.js');\n"
    );
    fs.writeFileSync(
      path.join(tmpSrc, 'plaid', 'built-join.js'),
      "import path from 'node:path';\nexport const load = () => import(path.join('..', 'settings', 'store.js'));\n"
    );

    const violations = findSettingsBoundaryViolations(tmpSrc);
    const files = violations.map((v) => v.file).sort();
    assert.deepEqual(files, [
      path.join('plaid', 'after-quoted-regex.js'),
      path.join('plaid', 'built-concat.js'),
      path.join('plaid', 'built-join.js'),
      path.join('plaid', 'built-var.js'),
      path.join('plaid', 'multiline-semicolon-comment.js'),
      path.join('plaid', 'multiline.js'),
      path.join('plaid', 'side-effect.js'),
      path.join('plaid', 'template-expr-import.js'),
      path.join('services', 'backtick.js'),
      path.join('services', 'direct.js'),
      path.join('services', 'via-reexport.js'),
    ]);
  } finally {
    fs.rmSync(tmpSrc, { recursive: true, force: true });
  }
});

// --- D6 / Invariant I1: Full canary sweep over every registered route --------

test('D6 canary test (Invariant I1): every registered route exercised signed out, signed in, and failing through createRuntime with real Plaid client and planted settings.json', async () => {
  const dir = mkTmpDir('pfd-canary-');
  try {
    // Plant real settings.json with both Plaid secrets and password hash/salt.
    const store = createSettingsStore(dir);
    store.update((s) => {
      s.mode = 'real';
      s.plaid.clientId = 'client-canary-9999';
      s.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
      s.plaid.secrets.production = CANARIES.plaidProductionSecret;
      s.plaid.verifiedAt.production = '2026-12-04T18:00:00Z';
      s.plaid.liveSince = '2026-12-04T18:05:00Z';
      s.updates.githubToken = CANARIES.githubUpdateToken;
      s.updates.deployRepo = 'canary-user/personal-finance-dashboard';
      s.updates.verifiedAt = '2026-12-04T18:00:00Z';
      s.password = {
        algo: 'scrypt',
        N: 32768,
        r: 8,
        p: 1,
        salt: CANARIES.passwordSalt,
        hash: CANARIES.passwordHash,
        changedAt: 1796400000,
      };
    });

    // Real createPlaidClient with only the network adapter replaced by one that rejects
    // with a raw axios/SDK-style error carrying PLAID-SECRET in its headers.
    const failingAdapter = async (reqConfig) => {
      const rawErr = new Error(
        `Network error while sending secret=${reqConfig.headers['PLAID-SECRET']}`
      );
      rawErr.config = reqConfig;
      rawErr.response = {
        status: 500,
        config: reqConfig,
        data: {
          error_code: 'INTERNAL_SERVER_ERROR',
          error_message: 'Plaid failed',
          error_type: 'API_ERROR',
          request_id: 'req-canary-1',
        },
      };
      throw rawErr;
    };

    const failingUpdateFetch = async (_url, init) => {
      throw new Error(`GitHub connection refused with header ${init?.headers?.Authorization || ''}`);
    };

    // Build through createRuntime the way src/server.js does (D6), so every
    // optional route group (including PR-06 Plaid setup routes) is mounted and swept.
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        REQUIRE_LOGIN: 'true',
        APP_PASSWORD: CANARIES.appPassword,
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      inDocker: false,
      loadDotenv: false,
      dataDir: dir,
      bankFeedProvider: createCanaryBankFeed(),
      plaidFactory: (cfg) => createPlaidClient({ ...cfg, adapter: failingAdapter }),
      updateFetch: failingUpdateFetch,
    });

    try {
      const addrs = await runtime.start();
      assert.equal(runtime.current.config.plaid.enabled, true);
      assert.equal(runtime.current.config.plaid.secret, CANARIES.plaidProductionSecret);

      const connId = runtime.current.db
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
           VALUES ('plaid', 'production', 'item-canary', ?, 'Canary Bank')`
        )
        .run(CANARIES.accessToken).lastInsertRowid;

      const base = `http://127.0.0.1:${addrs.main.port}`;
      const loginRes = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: CANARIES.appPassword }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie').split(';')[0];

      const { routeCount } = await runFullCanarySweep({
        app: runtime.current.app,
        base,
        cookie,
        markers: [
          CANARIES.plaidSandboxSecret,
          CANARIES.plaidProductionSecret,
          CANARIES.appPassword,
          CANARIES.passwordHash,
          CANARIES.passwordSalt,
          CANARIES.accessToken,
          CANARIES.publicToken,
          CANARIES.rentcastApiKey,
          CANARIES.githubUpdateToken,
          FEED_SECRET,
        ],
        routeCases: {
          'GET /api/budget': { expectedStatus: 200 },
          'GET /api/briefing': { expectedStatus: 200 },
          ...goalRouteCases(runtime.current.db),
          'POST /api/budget': { expectedStatus: 200, body: { changes: [{ category: 'FOOD_AND_DRINK', amount: '400' }] }, failBody: { changes: [] } },
          ...correctionRouteCases(runtime.current.db),
          ...peopleRouteCases(runtime.current.db),
          ...folderRouteCases(),
          ...bankFeedRouteCases(() => runtime.current.db),
          'POST /login': { body: { password: CANARIES.appPassword }, failBody: { password: 'wrong-password' } },
          'GET /api/ui-settings/:key': { params: { key: 'overview-layout' } },
          'POST /api/ui-settings/:key': { params: { key: 'overview-layout' }, body: { value: { a: 1 } } },
          'GET /api/plaid/help/:code': { params: { code: 'ITEM_LOGIN_REQUIRED' } },
          'POST /api/setup/plaid/keys': {
            body: { clientId: 'client-canary-9999', secret: CANARIES.plaidSandboxSecret, expect: 'sandbox' },
            failBody: { clientId: 'client-canary-9999', secret: CANARIES.plaidProductionSecret, expect: 'invalid' },
          },
          'POST /api/setup/plaid/self-test': { body: {} },
          'POST /api/setup/plaid/plan': { body: { plan: 'trial' }, failBody: { plan: 'bogus' } },
          'POST /api/setup/plaid/go-live': {
            body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: true },
            failBody: { plan: 'trial', backup: 'made', understoodLifetimeLimit: false },
          },
          'POST /api/setup/plaid/mode': { body: { mode: 'real' }, failBody: { mode: 'invalid' } },
          'POST /api/setup/plaid/remove': {
            body: { which: 'sandbox', confirm: true },
            failBody: { which: 'sandbox', confirm: false },
          },
          'POST /api/setup/plaid/advanced': {
            body: { linkMode: 'auto', redirectUri: null },
            failBody: { redirectUri: 'http://not-https.example.com' },
          },
          'POST /api/backups': { body: {} },
          'GET /api/diagnostics': {},
          'GET /api/diagnostics/bundle.txt': {},
          'POST /api/link/sessions': { body: { acknowledgedSlot: true }, failBody: {} },
          'GET /api/link/sessions': {},
          'GET /api/link/sessions/:id': { params: { id: 'canary-missing-id' } },
          'POST /api/link/sessions/:id/check': { params: { id: 'canary-missing-id' }, body: {} },
          'POST /api/link/sessions/:id/complete': {
            params: { id: 'canary-missing-id' },
            body: { publicToken: CANARIES.publicToken, attemptId: 'att-canary-1' },
          },
          'POST /api/link/sessions/:id/cancel': { params: { id: 'canary-missing-id' }, body: {} },
          'GET /api/setup/password': {},
          'POST /api/setup/password': {
            body: { currentPassword: CANARIES.appPassword, newPassword: 'canary-new-password-1234' },
            failBody: { newPassword: 'short' },
          },
          'GET /api/backups': {},
          'POST /api/backups/download': {
            body: { passphrase: 'canary-backup-passphrase-12' },
            failBody: { passphrase: 'short' },
          },
          'POST /api/backups/inspect': {
            body: { localFilename: 'canary-missing.db' },
            failBody: {},
          },
          'POST /api/backups/restore': {
            body: { localFilename: 'canary-missing.db', confirm: true },
            failBody: { localFilename: 'canary-missing.db', confirm: false },
          },
          'GET /api/credit-profile': {},
          'POST /api/credit-profile/scores': {
            body: { as_of_date: '2026-12-03', score: 742, bureau: 'experian', model: 'fico_8' },
            failBody: { as_of_date: '2026-12-03', score: 900, bureau: 'experian' },
          },
          'POST /api/credit-profile/scores/:id/update': {
            params: { id: 999999 },
            body: { score: 745 },
            failBody: { score: 200 },
          },
          'POST /api/credit-profile/scores/:id/delete': { params: { id: 999999 }, body: {} },
          'POST /api/credit-profile/factors': {
            body: { as_of_date: '2026-12-03', bureau: 'transunion', on_time_payment_pct: 99.5 },
            failBody: { as_of_date: '2026-12-03', bureau: 'transunion', on_time_payment_pct: 150 },
          },
          'POST /api/credit-profile/factors/:id/update': {
            params: { id: 999999 },
            body: { hard_inquiries_2y: 1 },
            failBody: { hard_inquiries_2y: -1 },
          },
          'POST /api/credit-profile/factors/:id/delete': { params: { id: 999999 }, body: {} },
          'GET /api/balance-history': {},
          'GET /api/spending-pace': {},
          'GET /api/properties': {},
          'GET /api/properties/address-suggest': {},
          'POST /api/properties': { body: { address_line1: '100 Main St', city: 'Austin', state: 'TX', postal_code: '78704' }, failBody: {} },
          'POST /api/properties/:id/update': { params: { id: '999999' }, body: {} },
          'POST /api/properties/:id/valuations': { params: { id: '999999' }, body: {} },
          'POST /api/properties/:id/valuations/:valId/delete': { params: { id: '999999', valId: '999999' }, body: {} },
          'POST /api/properties/:id/refresh': { params: { id: '999999' }, body: {} },
          'POST /api/properties/:id/delete': { params: { id: '999999' }, body: {} },
          'GET /api/setup/rentcast': {},
          'POST /api/setup/rentcast/key': { body: { apiKey: CANARIES.rentcastApiKey }, failBody: { apiKey: '' } },
          'POST /api/setup/rentcast/settings': { body: { monthlyCap: 40, autoRefresh: true }, failBody: { monthlyCap: 99 } },
          'POST /api/setup/rentcast/remove': { body: { confirm: true }, failBody: { confirm: false } },
          'GET /api/mcp/status': {},
          'POST /api/mcp/settings': {
            body: { enabled: false },
            failBody: { publicUrl: 'http://insecure.example.com' },
          },
          'POST /api/mcp/tokens': {
            body: { name: 'Canary Swept Token' },
            failBody: { name: '' },
          },
          'POST /api/mcp/tokens/:id/revoke': {
            params: { id: 'tok_missing_canary' },
            body: {},
          },
          'POST /api/mcp/clients/:clientId/revoke': {
            params: { clientId: 'client_missing_canary' },
            body: {},
          },
          'POST /api/accounts/:id/hidden': {
            params: { id: 999999 },
            body: { hidden: true },
            failBody: { hidden: 'yes' },
          },
          'POST /api/connections/:id/nickname': {
            params: { id: 999999 },
            body: { nickname: 'Test Bank' },
            failBody: { nickname: 'x'.repeat(61) },
          },
          'POST /api/connections/:id/remove': {
            params: { id: 999999 },
            body: { keepHistory: true },
          },
          'POST /api/cards/payoff-plan': {
            body: { monthlyBudget: 400, extraDelta: 50 },
            failBody: { monthlyBudget: -50 },
          },
          'POST /api/mcp/clients/revoke-all': {
            body: {},
          },
          'GET /api/updates/status': {},
          'POST /api/updates/github': {
            body: { deployRepo: 'canary-user/personal-finance-dashboard', githubToken: CANARIES.githubUpdateToken },
            failBody: { deployRepo: 'invalid-repo', githubToken: '' },
          },
          'POST /api/updates/github/remove': {
            body: { confirm: true },
            failBody: { confirm: false },
          },
          'POST /api/updates/apply': {
            body: { confirm: true },
            failBody: { confirm: false },
          },
        },
      });
      assert.equal(routeCount, 157, `expected exact count of registered web routes (got ${routeCount})`);
    } finally {
      await runtime.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('D6 listRegisteredRoutes walks root-mounted express.Router() and throws on uninspectable path-mounted layers', () => {
  const okApp = express();
  okApp.get('/direct', (req, res) => res.end());
  const r1 = express.Router();
  r1.get('/from-router', (req, res) => res.end());
  const r2 = express.Router();
  r2.post('/nested-router', (req, res) => res.end());
  r1.use(r2);
  okApp.use(r1);

  assert.deepEqual(listRegisteredRoutes(okApp), [
    { method: 'GET', path: '/direct' },
    { method: 'GET', path: '/from-router' },
    { method: 'POST', path: '/nested-router' },
  ]);

  // Prefix-mounted router cannot expose its mount path in Express 5 -> must throw.
  const prefixedRouterApp = express();
  const sub = express.Router();
  sub.get('/hidden', (req, res) => res.end());
  prefixedRouterApp.use('/api/sub', sub);
  assert.throws(() => listRegisteredRoutes(prefixedRouterApp), /cannot inspect path-mounted layer/i);

  // Path-mounted handler -> must throw.
  const pathHandlerApp = express();
  pathHandlerApp.use('/api/secret', (req, res) => res.json({ leaked: true }));
  assert.throws(() => listRegisteredRoutes(pathHandlerApp), /cannot inspect path-mounted layer/i);

  // Mounted sub-app -> must throw.
  const parentApp = express();
  const childApp = express();
  childApp.get('/child', (req, res) => res.end());
  parentApp.use(childApp);
  assert.throws(() => listRegisteredRoutes(parentApp), /mounted sub-application/i);

  // Non-string (RegExp) route path -> must throw.
  const regexApp = express();
  regexApp.get(/\/api\/secret/, (req, res) => res.end());
  assert.throws(() => listRegisteredRoutes(regexApp), /non-string route path/i);
});

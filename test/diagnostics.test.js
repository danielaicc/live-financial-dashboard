import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { createPlaidClient } from '../src/plaid/client.js';
import { createSettingsStore } from '../src/settings/store.js';
import { addFileAccount } from '../src/services/accounts.js';
import { saveGroup } from '../src/services/accountSettings.js';
import { addManualEntry, addRepayment } from '../src/services/manualEntries.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import {
  buildDiagnostics,
  classifyDatabaseLocation,
  detectInDocker,
  formatSupportBundle,
  sanitizeErrorCode,
} from '../src/diagnostics/index.js';
import { createFakePlaid } from './fake-plaid.js';
import { CANARIES, assertNoCanaries, createSucceedingPlaidAdapter, runFullCanarySweep } from './canary.js';

function mkTmpDir(prefix = 'pfd-diag-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// --- Unit tests: database location classification (never leaks paths) --------

test('PR-11: classifyDatabaseLocation categorizes locations without ever emitting paths or usernames', () => {
  const cases = [
    {
      name: 'in-memory',
      dbPath: ':memory:',
      opts: {},
      wantKind: 'in_memory',
      forbidden: [':memory:'],
    },
    {
      name: 'OneDrive via Windows env var',
      dbPath: 'C:\\Users\\AliceSecret\\OneDrive\\Finance\\data\\finance-production.db',
      opts: {
        platform: 'win32',
        env: { OneDrive: 'C:\\Users\\AliceSecret\\OneDrive' },
        homeDir: 'C:\\Users\\AliceSecret',
        rootDir: 'C:\\Users\\AliceSecret\\OneDrive\\Finance',
        tmpDir: 'C:\\Users\\AliceSecret\\AppData\\Local\\Temp',
      },
      wantKind: 'cloud_synced_folder',
      wantLabelIncludes: 'OneDrive',
      forbidden: ['AliceSecret', 'C:\\', 'Finance'],
    },
    {
      name: 'iCloud Drive on macOS',
      dbPath: '/Users/bob_private/Library/Mobile Documents/com~apple~CloudDocs/Finances/data/finance-production.db',
      opts: {
        platform: 'darwin',
        env: {},
        homeDir: '/Users/bob_private',
        rootDir: '/Users/bob_private/Library/Mobile Documents/com~apple~CloudDocs/Finances',
        tmpDir: '/var/folders/xx/yy/T',
      },
      wantKind: 'cloud_synced_folder',
      wantLabelIncludes: 'iCloud Drive',
      forbidden: ['bob_private', 'Mobile Documents', 'Finances'],
    },
    {
      name: 'Dropbox folder on Linux',
      dbPath: '/home/carol_99/Dropbox/dashboard/data/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/home/carol_99',
        rootDir: '/home/carol_99/Dropbox/dashboard',
        tmpDir: '/tmp',
      },
      wantKind: 'cloud_synced_folder',
      wantLabelIncludes: 'Dropbox',
      forbidden: ['carol_99', '/home/'],
    },
    {
      name: 'Google Drive folder on macOS',
      dbPath: '/Users/dave_x/Library/CloudStorage/GoogleDrive-dave@example.com/My Drive/app/data/finance.db',
      opts: {
        platform: 'darwin',
        env: {},
        homeDir: '/Users/dave_x',
        rootDir: '/Users/dave_x/Library/CloudStorage/GoogleDrive-dave@example.com/My Drive/app',
        tmpDir: '/tmp',
      },
      wantKind: 'cloud_synced_folder',
      wantLabelIncludes: 'Google Drive',
      forbidden: ['dave_x', 'dave@example.com'],
    },
    {
      name: 'username named Dropbox does not false-positive as cloud-synced',
      dbPath: '/Users/Dropbox/personal-finance/data/finance-production.db',
      opts: {
        platform: 'darwin',
        env: {},
        homeDir: '/Users/Dropbox',
        rootDir: '/Users/Dropbox/personal-finance',
        tmpDir: '/tmp',
      },
      wantKind: 'app_data_folder',
      forbidden: ['/Users/', 'Dropbox', 'personal-finance'],
    },
    {
      name: 'Windows shared folder C:\\Users\\Public',
      dbPath: 'C:\\Users\\Public\\Finance\\data\\finance-production.db',
      opts: {
        platform: 'win32',
        env: {},
        homeDir: 'C:\\Users\\ErinPrivate',
        rootDir: 'C:\\Users\\Public\\Finance',
        tmpDir: 'C:\\Users\\ErinPrivate\\AppData\\Local\\Temp',
      },
      wantKind: 'shared_folder',
      forbidden: ['ErinPrivate', 'Public', 'C:\\'],
    },
    {
      name: 'Windows UNC network share',
      dbPath: '\\\\fileserver.home.local\\shared\\finance\\data\\finance-production.db',
      opts: {
        platform: 'win32',
        env: {},
        homeDir: 'C:\\Users\\FrankPrivate',
        rootDir: '\\\\fileserver.home.local\\shared\\finance',
        tmpDir: 'C:\\Temp',
      },
      wantKind: 'shared_folder',
      forbidden: ['fileserver.home.local', 'FrankPrivate'],
    },
    {
      name: 'macOS /Users/Shared folder',
      dbPath: '/Users/Shared/Finance/data/finance-production.db',
      opts: {
        platform: 'darwin',
        env: {},
        homeDir: '/Users/grace_me',
        rootDir: '/Users/Shared/Finance',
        tmpDir: '/tmp',
      },
      wantKind: 'shared_folder',
      forbidden: ['grace_me', '/Users/Shared'],
    },
    {
      name: 'temporary folder',
      dbPath: '/tmp/pfd-secret-user-dir/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/home/helen',
        rootDir: '/home/helen/finance',
        tmpDir: '/tmp',
      },
      wantKind: 'temp_folder',
      forbidden: ['pfd-secret-user-dir', '/tmp', 'helen'],
    },
    {
      name: 'default app data folder inside home',
      dbPath: '/home/ivan_private/live-financial-dashboard/data/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/home/ivan_private',
        rootDir: '/home/ivan_private/live-financial-dashboard',
        tmpDir: '/tmp',
      },
      wantKind: 'app_data_folder',
      forbidden: ['ivan_private', 'live-financial-dashboard'],
    },
    {
      name: 'custom folder inside personal home',
      dbPath: '/home/judy_private/vault/custom.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/home/judy_private',
        rootDir: '/home/judy_private/live-financial-dashboard',
        tmpDir: '/tmp',
        hasCustomDatabasePath: true,
      },
      wantKind: 'home_folder',
      wantCustomPath: true,
      forbidden: ['judy_private', 'vault', 'custom.db'],
    },
    {
      name: 'custom folder outside home (e.g. Docker /data or Render /var/data)',
      dbPath: '/var/data/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/root',
        rootDir: '/app',
        tmpDir: '/tmp',
        hasCustomDatabasePath: true,
      },
      wantKind: 'custom_folder',
      wantCustomPath: true,
      forbidden: ['/var/data', 'finance-production.db'],
    },
  ];

  for (const tc of cases) {
    const out = classifyDatabaseLocation(tc.dbPath, tc.opts);
    assert.equal(out.locationKind, tc.wantKind, tc.name);
    if (tc.wantLabelIncludes) {
      assert.ok(out.locationLabel.includes(tc.wantLabelIncludes), `${tc.name}: label should mention ${tc.wantLabelIncludes}`);
    }
    if (tc.wantCustomPath !== undefined) {
      assert.equal(out.customPath, tc.wantCustomPath, tc.name);
    }
    const serialized = JSON.stringify(out);
    for (const bad of tc.forbidden) {
      assert.ok(!serialized.includes(bad), `${tc.name}: leaked "${bad}" in ${serialized}`);
    }
  }
});

// --- Unit tests: error code sanitization & strict allow-list -----------------

test('PR-11: sanitizeErrorCode allows structured codes only and rejects free-text bank messages', () => {
  assert.equal(sanitizeErrorCode('ITEM_LOGIN_REQUIRED'), 'ITEM_LOGIN_REQUIRED');
  assert.equal(sanitizeErrorCode('INSTITUTION_DOWN'), 'INSTITUTION_DOWN');
  assert.equal(sanitizeErrorCode('HTTP_500'), 'HTTP_500');
  assert.equal(sanitizeErrorCode('  NO_ACCOUNTS  '), 'NO_ACCOUNTS');

  // Must reject free-text messages, paths, URLs, amounts, lowercase, and oversized strings.
  assert.equal(sanitizeErrorCode('Your login at Chase Checking 1234 failed'), null);
  assert.equal(sanitizeErrorCode('Balance $4,321.99 exceeded'), null);
  assert.equal(sanitizeErrorCode('/Users/alice/data/finance.db'), null);
  assert.equal(sanitizeErrorCode('https://my-laptop.ts.net'), null);
  assert.equal(sanitizeErrorCode('item_login_required'), null);
  assert.equal(sanitizeErrorCode('A'.repeat(65)), null);
  assert.equal(sanitizeErrorCode(''), null);
  assert.equal(sanitizeErrorCode(null), null);
});

test('PR-11: buildDiagnostics ignores unexpected fields and reports Node, Docker, and cloud hosts accurately', () => {
  const fixedNow = () => Date.parse('2026-12-04T18:30:00Z');

  const nodeDiag = buildDiagnostics({
    version: '1.2.3',
    nodeVersion: 'v22.14.0',
    platform: 'darwin',
    cloudHost: null,
    inDocker: false,
    database: { locationKind: 'app_data_folder', locationLabel: 'INJECTED_PATH /Users/alice', customPath: false },
    mode: 'real',
    environment: 'production',
    // Attempted extraneous / secret fields must be ignored.
    secret: CANARIES.plaidProductionSecret,
    password: CANARIES.appPassword,
    publicUrl: 'https://private-home.example.com',
    now: fixedNow,
  });

  assert.equal(nodeDiag.runtime.host, 'Node');
  assert.equal(nodeDiag.runtime.platform, 'macOS');
  assert.equal(nodeDiag.database.locationLabel, 'Default app data folder');
  assert.equal(nodeDiag.generatedAt, '2026-12-04T18:30:00Z');
  assert.equal(nodeDiag.bundleText, formatSupportBundle(nodeDiag));
  assertNoCanaries(nodeDiag, {
    markers: [CANARIES.plaidProductionSecret, CANARIES.appPassword, 'INJECTED_PATH', '/Users/alice', 'private-home.example.com'],
    label: 'buildDiagnostics output',
  });

  const dockerDiag = buildDiagnostics({ version: '1.2.3', inDocker: true, cloudHost: null, now: fixedNow });
  assert.equal(dockerDiag.runtime.host, 'Docker');
  assert.ok(dockerDiag.bundleText.includes('How it is run: Docker'));

  const renderDiag = buildDiagnostics({ version: '1.2.3', inDocker: true, cloudHost: 'Render', now: fixedNow });
  assert.equal(renderDiag.runtime.host, 'Render');
  assert.ok(renderDiag.bundleText.includes('How it is run: Render (Docker)'));

  const railwayDiag = buildDiagnostics({ version: '1.2.3', inDocker: false, cloudHost: 'Railway', now: fixedNow });
  assert.equal(railwayDiag.runtime.host, 'Railway');

  const flyDiag = buildDiagnostics({ version: '1.2.3', inDocker: true, cloudHost: 'Fly.io', now: fixedNow });
  assert.equal(flyDiag.runtime.host, 'Fly.io');

  assert.equal(detectInDocker({ env: { DOCKER: '1' }, existsSync: () => false }), true);
  assert.equal(detectInDocker({ env: {}, existsSync: (p) => p === '/.dockerenv' }), true);
  assert.equal(detectInDocker({ env: {}, existsSync: () => false }), false);
});

// --- Runtime integration: API, bundle equality, mode switch, remote auth -----

test('PR-11: runtime wires GET /api/diagnostics and GET /api/diagnostics/bundle.txt with identical text, no-store, mode updates, and remote auth', async () => {
  const dir = mkTmpDir('pfd-diag-rt-');
  const fixedNowMs = Date.parse('2026-12-04T19:00:00Z');
  try {
    // Direct createApp (live demo path, D12) does not enable diagnostics capability.
    const directDb = openDatabase(':memory:');
    const directApp = createApp({ db: directDb, plaid: createFakePlaid() });
    const directServer = await new Promise((resolve) => {
      const s = directApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const st = await (await fetch(`http://127.0.0.1:${directServer.address().port}/api/status`)).json();
      assert.equal(st.capabilities.diagnostics, false);
    } finally {
      directServer.close();
      directDb.close();
    }

    const store = createSettingsStore(dir);
    store.update((s) => {
      s.mode = 'real';
      s.plaid.clientId = 'client-test-1234';
      s.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
      s.plaid.verifiedAt.sandbox = '2026-12-04T18:00:00Z';
      s.plaid.secrets.production = CANARIES.plaidProductionSecret;
      s.plaid.verifiedAt.production = '2026-12-04T18:05:00Z';
      s.plaid.plan = 'trial';
      s.plaid.liveSince = '2026-12-04T18:10:00Z';
      s.plaid.linkMode = 'hosted';
    });

    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        REQUIRE_LOGIN: 'true',
        APP_PASSWORD: CANARIES.appPassword,
        RENDER: 'true',
        RENDER_EXTERNAL_HOSTNAME: 'my-private-app.onrender.com',
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      loadDotenv: false,
      dataDir: dir,
      inDocker: true,
      pkg: { version: '0.9.5', repo: 'danielaicc/live-financial-dashboard' },
      now: () => fixedNowMs,
      createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });

    await runtime.start();
    const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

    try {
      // Signed-out requests must be refused with 401 when sign-in is required.
      const unauthJson = await fetch(`${base}/api/diagnostics`);
      assert.equal(unauthJson.status, 401);
      const unauthTxt = await fetch(`${base}/api/diagnostics/bundle.txt`);
      assert.equal(unauthTxt.status, 401);

      // Sign in.
      const loginRes = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: CANARIES.appPassword }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie').split(';')[0];

      // Seed connections across statuses and sync runs in the production DB.
      const db = runtime.current.db;
      const c1 = Number(
        db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_synced_at)
             VALUES ('plaid', 'production', 'item-1', 'tok-1', 'Secret First Bank', 'active', '2026-12-04 18:15:00')`
          )
          .run().lastInsertRowid
      );
      const c2 = Number(
        db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code, last_error_message)
             VALUES ('plaid', 'production', 'item-2', 'tok-2', 'Secret Second Bank', 'needs_reauth', 'ITEM_LOGIN_REQUIRED', 'Bank said secret message')`
          )
          .run().lastInsertRowid
      );
      const c3 = Number(
        db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code, last_error_message)
             VALUES ('plaid', 'production', 'item-3', 'tok-3', 'Secret Third Bank', 'error', 'INSTITUTION_DOWN', 'Internal bank note for Checking 9999')`
          )
          .run().lastInsertRowid
      );
      db.prepare(
        `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code, error_message)
         VALUES (?, '2026-12-04 18:14:00', '2026-12-04 18:15:00', 'ok', NULL, NULL)`
      ).run(c1);
      db.prepare(
        `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code, error_message)
         VALUES (?, '2026-12-04 18:20:00', '2026-12-04 18:21:00', 'error', 'INSTITUTION_DOWN', 'Bank free text error should never leak')`
      ).run(c3);
      assert.ok(c2 > 0);

      // /api/status advertises capabilities.diagnostics = true.
      const statusRes = await fetch(`${base}/api/status`, { headers: { Cookie: cookie } });
      assert.equal(statusRes.status, 200);
      const st = await statusRes.json();
      assert.equal(st.capabilities.diagnostics, true);

      // GET /api/diagnostics returns allow-listed JSON with Cache-Control: no-store.
      const diagRes = await fetch(`${base}/api/diagnostics`, { headers: { Cookie: cookie } });
      assert.equal(diagRes.status, 200);
      assert.equal(diagRes.headers.get('cache-control'), 'no-store');
      const diag = await diagRes.json();

      assert.equal(diag.version, '0.9.5');
      assert.equal(diag.runtime.host, 'Render');
      assert.equal(diag.runtime.cloudHost, 'Render');
      assert.equal(diag.runtime.inDocker, true);
      assert.equal(diag.database.locationKind, 'temp_folder');
      assert.equal(diag.mode, 'real');
      assert.equal(diag.environment, 'production');
      assert.equal(diag.plaidEnabled, true);
      assert.equal(diag.linkMode, 'hosted');
      assert.equal(diag.plan, 'trial');
      assert.deepEqual(diag.sources, {
        plaid: 'app',
        password: 'environment',
        publicUrl: 'app',
        redirectUri: 'app',
        linkMode: 'app',
      });
      assert.deepEqual(diag.keys, {
        clientIdSaved: true,
        sandboxSaved: true,
        sandboxVerified: true,
        productionSaved: true,
        productionVerified: true,
        realBanksActive: true,
      });
      assert.equal(diag.passwordSet, true);
      assert.deepEqual(diag.connections, { total: 3, active: 1, needsReauth: 1, error: 1 });
      assert.deepEqual(diag.sync, {
        lastSyncAt: '2026-12-04T18:21:00Z',
        lastSyncResult: 'error',
        lastErrorCode: 'INSTITUTION_DOWN',
      });

      // GET /api/diagnostics/bundle.txt matches diag.bundleText byte-for-byte.
      const txtRes = await fetch(`${base}/api/diagnostics/bundle.txt`, { headers: { Cookie: cookie } });
      assert.equal(txtRes.status, 200);
      assert.equal(txtRes.headers.get('cache-control'), 'no-store');
      assert.match(txtRes.headers.get('content-type') || '', /^text\/plain/i);
      assert.match(txtRes.headers.get('content-disposition') || '', /attachment;\s*filename="finance-dashboard-diagnostics\.txt"/i);
      const bundleTxt = await txtRes.text();
      assert.equal(bundleTxt, diag.bundleText, 'Copy (bundleText) and Download (bundle.txt) must produce identical text');

      // Plain-text readability checks.
      assert.ok(bundleTxt.includes('Personal Finance Dashboard — Support Bundle'));
      assert.ok(bundleTxt.includes('Version: 0.9.5'));
      assert.ok(bundleTxt.includes('How it is run: Render (Docker)'));
      assert.ok(bundleTxt.includes('Mode: real'));
      assert.ok(bundleTxt.includes('Total: 3'));
      assert.ok(bundleTxt.includes('Last error code: INSTITUTION_DOWN'));
      assert.ok(!bundleTxt.includes('my-private-app.onrender.com'));
      assert.ok(!bundleTxt.includes('Secret First Bank'));
      assert.ok(!bundleTxt.includes('Bank free text error should never leak'));

      // Switching mode to sandbox updates diagnostics after reload (and isolates connection counts).
      store.update((s) => {
        s.mode = 'sandbox';
      });
      await runtime.reload();

      const sbDiagRes = await fetch(`${base}/api/diagnostics`, { headers: { Cookie: cookie } });
      assert.equal(sbDiagRes.status, 200);
      const sbDiag = await sbDiagRes.json();
      assert.equal(sbDiag.mode, 'sandbox');
      assert.equal(sbDiag.environment, 'sandbox');
      assert.deepEqual(sbDiag.connections, { total: 0, active: 0, needsReauth: 0, error: 0 });
      assert.equal(sbDiag.sync.lastSyncResult, 'never');
      assert.equal(sbDiag.sync.lastErrorCode, null);
    } finally {
      await runtime.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Full PR-11 Canary & Redaction Sweep through createRuntime (I1, I2, D6) --

test('PR-11 canary & redaction proof (Invariant I1, I2, D6): planted secrets, tokens, bank/account names, merchant, amounts, free-text bank errors, user paths, and device addresses never leak', async () => {
  const userPathCanary = 'CANARY_USER_ALICE_8821';
  const dir = mkTmpDir(`pfd-${userPathCanary}-`);

  const plantedPrivateMarkers = {
    plaidClientId: 'CANARY_PLAID_CLIENT_ID_9900',
    plaidSandboxSecret: CANARIES.plaidSandboxSecret,
    plaidProductionSecret: CANARIES.plaidProductionSecret,
    appPassword: CANARIES.appPassword,
    passwordHash: CANARIES.passwordHash,
    passwordSalt: CANARIES.passwordSalt,
    accessToken: CANARIES.accessToken,
    exchangedAccessToken: CANARIES.exchangedAccessToken,
    publicToken: CANARIES.publicToken,
    linkToken: CANARIES.linkToken,
    hostedLinkUrl: CANARIES.hostedLinkUrl,
    itemId: CANARIES.itemId,
    bankName: 'CANARY_BANK_FIRST_CITIZENS',
    accountName: 'CANARY_ACCOUNT_PLATINUM_CHECKING',
    officialName: 'CANARY_OFFICIAL_NAME_5533',
    accountMask: '8472',
    merchantName: 'CANARY_MERCHANT_BLUE_BOTTLE',
    txDescription: 'CANARY_TX_DESC_COFFEE_SHOP',
    txAmountDollars: '4321.99',
    txAmountCents: '432199',
    balanceDollars: '98765.43',
    balanceCents: '9876543',
    loanPerson: 'CANARY_LOAN_PERSON_MORGAN',
    loanDesc: 'CANARY_LOAN_CAR_REPAIR',
    bankErrMessage: 'CANARY_BANK_ERR_MSG_7711',
    syncErrMessage: 'CANARY_SYNC_ERR_MSG_6622',
    userPathCanary,
    webPublicHost: 'canary-device-4412.example.com',
    mcpPublicHost: 'canary-mcp-5513.example.com',
    redirectHost: 'canary-redirect-6614.example.com',
    allowedHost: 'canary-allowed-7715.example.com',
    renderHost: 'canary-render-8816.onrender.com',
  };

  try {
    const store = createSettingsStore(dir);
    store.update((s) => {
      s.mode = 'real';
      s.plaid.clientId = plantedPrivateMarkers.plaidClientId;
      s.plaid.secrets.sandbox = plantedPrivateMarkers.plaidSandboxSecret;
      s.plaid.secrets.production = plantedPrivateMarkers.plaidProductionSecret;
      s.plaid.verifiedAt.production = '2026-12-04T18:00:00Z';
      s.plaid.liveSince = '2026-12-04T18:05:00Z';
      s.plaid.redirectUri = `https://${plantedPrivateMarkers.redirectHost}/oauth`;
      s.password = {
        algo: 'scrypt',
        N: 32768,
        r: 8,
        p: 1,
        salt: plantedPrivateMarkers.passwordSalt,
        hash: plantedPrivateMarkers.passwordHash,
        changedAt: 1796400000,
      };
    });

    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        REQUIRE_LOGIN: 'true',
        APP_PASSWORD: plantedPrivateMarkers.appPassword,
        WEB_PUBLIC_URL: `https://${plantedPrivateMarkers.webPublicHost}`,
        WEB_PUBLIC_PORT: '0',
        MCP_ENABLED: 'false',
        MCP_PUBLIC_URL: `https://${plantedPrivateMarkers.mcpPublicHost}`,
        ALLOWED_HOSTS: plantedPrivateMarkers.allowedHost,
        RENDER: 'true',
        RENDER_EXTERNAL_HOSTNAME: plantedPrivateMarkers.renderHost,
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      loadDotenv: false,
      dataDir: dir,
      createPlaid: (cfg) => createPlaidClient({ ...cfg, adapter: createSucceedingPlaidAdapter() }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });

    await runtime.start();
    const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

    try {
      const db = runtime.current.db;

      // Plant connection, account, balance, transaction, sync run with free-text errors, and manual entry.
      const connId = Number(
        db
          .prepare(
            `INSERT INTO connections (
               provider, environment, provider_item_id, access_token,
               institution_id, institution_name, status, last_error_code, last_error_message
             )
             VALUES ('plaid', 'production', 'item-existing-canary', ?, 'ins_canary', ?, 'needs_reauth', 'ITEM_LOGIN_REQUIRED', ?)`
          )
          .run(
            plantedPrivateMarkers.accessToken,
            plantedPrivateMarkers.bankName,
            `Bank failure: ${plantedPrivateMarkers.bankErrMessage} on account ${plantedPrivateMarkers.accountMask}`
          ).lastInsertRowid
      );

      const acctId = Number(
        db
          .prepare(
            `INSERT INTO accounts (
               connection_id, provider_account_id, name, official_name, mask,
               type, subtype, kind, currency
             )
             VALUES (?, 'acc-planted-1', ?, ?, ?, 'depository', 'checking', 'asset', 'USD')`
          )
          .run(
            connId,
            plantedPrivateMarkers.accountName,
            plantedPrivateMarkers.officialName,
            plantedPrivateMarkers.accountMask
          ).lastInsertRowid
      );

      db.prepare(
        `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, currency)
         VALUES (?, '2026-12-04', 9876543, 9876543, 'USD')`
      ).run(acctId);

      db.prepare(
        `INSERT INTO transactions (
           account_id, source, provider_transaction_id, date, amount_cents,
           currency, description, merchant_name, category_primary
         )
         VALUES (?, 'plaid', 'tx-planted-1', '2026-12-03', -432199, 'USD', ?, ?, 'FOOD_AND_DRINK')`
      ).run(acctId, plantedPrivateMarkers.txDescription, plantedPrivateMarkers.merchantName);

      db.prepare(
        `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code, error_message)
         VALUES (?, '2026-12-04 18:10:00', '2026-12-04 18:11:00', 'error', 'INSTITUTION_DOWN', ?)`
      ).run(connId, `Free text bank error: ${plantedPrivateMarkers.syncErrMessage} $${plantedPrivateMarkers.txAmountDollars}`);

      // Seed records so every route in the full 39-route canary sweep succeeds.
      const manualEntry = addManualEntry(db, {
        type: 'loan',
        date: '2026-12-01',
        amount: 7654.32,
        counterparty: plantedPrivateMarkers.loanPerson,
        description: plantedPrivateMarkers.loanDesc,
      });
      const manualEntryWithRepayment = addRepayment(db, manualEntry.id, {
        date: '2026-12-02',
        amount: 50,
        notes: 'Seeded repayment',
      });
      const seededRepaymentId = manualEntryWithRepayment.repayments[0].id;
      const manualEntryToDelete = addManualEntry(db, {
        type: 'gift',
        date: '2026-12-01',
        amount: 40,
        counterparty: 'Sam',
        description: 'Delete me in canary sweep',
      });
      const fileAccountId = addFileAccount(db, { name: 'File Checking', kind: 'checking', institution: 'File Bank' });
      const fileAccountToDeleteId = addFileAccount(db, { name: 'Delete File Checking', kind: 'checking', institution: 'File Bank' });
      const group = saveGroup(db, { name: 'Canary Group', accountIds: [fileAccountId] });
      const groupToDelete = saveGroup(db, { name: 'Delete Group', accountIds: [fileAccountId] });
      const seedCsv = 'Date,Description,Amount\n2026-11-15,SEEDED COFFEE,-4.25\n';
      const seedParsed = readFile({ filename: 'seed.csv', content: seedCsv });
      const seedPlan = planImport(db, { accountId: fileAccountId, parsed: seedParsed });
      const seededImport = commitImport(db, { filename: 'seed.csv', content: seedCsv, parsed: seedParsed, plan: seedPlan });

      const loginRes = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: plantedPrivateMarkers.appPassword }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie').split(';')[0];

      // 1. Check diagnostics JSON, plain-text bundle, and served page assets against EVERY planted marker.
      const allPrivateValues = Object.values(plantedPrivateMarkers);
      for (const reqPath of ['/api/diagnostics', '/api/diagnostics/bundle.txt', '/', '/app.js']) {
        const res = await fetch(`${base}${reqPath}`, { headers: { Cookie: cookie } });
        assert.equal(res.status, 200, `${reqPath} should return 200`);
        const body = await res.text();
        const headers = JSON.stringify(Object.fromEntries(res.headers.entries()));
        assertNoCanaries(body, { markers: allPrivateValues, label: `${reqPath} response body` });
        assertNoCanaries(headers, { markers: allPrivateValues, label: `${reqPath} response headers` });
      }

      // 2. Full 39-route canary sweep through createRuntime (signed out, signed in succeeding, and failing).
      const secretMarkers = [
        CANARIES.plaidSandboxSecret,
        CANARIES.plaidProductionSecret,
        CANARIES.appPassword,
        CANARIES.passwordHash,
        CANARIES.passwordSalt,
        CANARIES.accessToken,
        CANARIES.exchangedAccessToken,
        CANARIES.publicToken,
        CANARIES.linkToken,
        CANARIES.hostedLinkUrl,
        CANARIES.itemId,
      ];

      const { routeCount } = await runFullCanarySweep({
        app: runtime.current.app,
        base,
        cookie,
        markers: secretMarkers,
        requireExpectedStatus: true,
        routeCases: {
          'GET /healthz': { expectedStatus: 200 },
          'GET /api/session': { expectedStatus: 200 },
          'POST /login': {
            expectedStatus: 200,
            body: { password: CANARIES.appPassword },
            failBody: { password: 'wrong-password' },
          },
          'POST /logout': { expectedStatus: 200 },
          'GET /api/status': { expectedStatus: 200 },
          'POST /api/link/token': {
            expectedStatus: 200,
            body: {},
            failBody: { connectionId: 999999 },
            allowInResponse: [CANARIES.linkToken],
          },
          'POST /api/link/exchange': {
            expectedStatus: 200,
            body: { publicToken: CANARIES.publicToken },
            failBody: { publicToken: '' },
          },
          'POST /api/link/repaired': {
            expectedStatus: 200,
            body: { connectionId: connId },
            failBody: { connectionId: 999999 },
          },
          'GET /api/version': { expectedStatus: 200 },
          'POST /api/sync': { expectedStatus: 200, body: {} },
          'GET /api/accounts': { expectedStatus: 200 },
          'GET /api/transactions': { expectedStatus: 200 },
          'GET /api/manual-entries': { expectedStatus: 200 },
          'GET /api/manual-entries/:id': {
            expectedStatus: 200,
            params: { id: manualEntry.id },
            failParams: { id: 999999 },
          },
          'POST /api/manual-entries': {
            expectedStatus: 201,
            body: { type: 'gift', date: '2026-12-03', amount: 25, counterparty: 'Jordan', description: 'Canary gift' },
            failBody: { type: 'invalid' },
          },
          'POST /api/manual-entries/:id/update': {
            expectedStatus: 200,
            params: { id: manualEntry.id },
            body: { notes: 'Updated canary note' },
            failParams: { id: 999999 },
            failBody: { amount: -10 },
          },
          'POST /api/manual-entries/:id/delete': {
            expectedStatus: 200,
            params: { id: manualEntryToDelete.id },
            failParams: { id: 999999 },
          },
          'POST /api/manual-entries/:id/repayments': {
            expectedStatus: 201,
            params: { id: manualEntry.id },
            body: { date: '2026-12-03', amount: 10 },
            failParams: { id: 999999 },
            failBody: { amount: -5 },
          },
          'POST /api/manual-entries/repayments/:repaymentId/delete': {
            expectedStatus: 200,
            params: { repaymentId: seededRepaymentId },
            failParams: { repaymentId: 999999 },
          },
          'GET /api/overview': { expectedStatus: 200, query: '?month=2026-12' },
          'GET /api/report': { expectedStatus: 200, query: '?from=2026-11-01&to=2026-12-31' },
          'GET /api/report.csv': { expectedStatus: 200, query: '?from=2026-11-01&to=2026-12-31' },
          'GET /api/interest': { expectedStatus: 200 },
          'GET /api/ui-settings/:key': { expectedStatus: 200, params: { key: 'overview-layout' } },
          'POST /api/ui-settings/:key': {
            expectedStatus: 200,
            params: { key: 'overview-layout' },
            body: { value: { order: ['balance'] } },
            failParams: { key: 'bad key with spaces!' },
          },
          'GET /api/meta': { expectedStatus: 200 },
          'POST /api/accounts': {
            expectedStatus: 201,
            body: { name: 'Canary Savings', kind: 'savings', institution: 'Canary Local Bank' },
            failBody: { name: '' },
          },
          'POST /api/accounts/:id/balance': {
            expectedStatus: 200,
            params: { id: fileAccountId },
            body: { balance: 125.5 },
            failParams: { id: 999999 },
            failBody: { balance: 'not-a-number' },
          },
          'POST /api/accounts/:id/delete': {
            expectedStatus: 200,
            params: { id: fileAccountToDeleteId },
            failParams: { id: 999999 },
          },
          'POST /api/accounts/:id/nickname': {
            expectedStatus: 200,
            params: { id: fileAccountId },
            body: { nickname: 'Main Checking' },
            failParams: { id: 999999 },
          },
          'POST /api/groups': {
            expectedStatus: 201,
            body: { name: 'New Canary Group', accountIds: [fileAccountId] },
            failBody: { name: '' },
          },
          'POST /api/groups/:id/update': {
            expectedStatus: 200,
            params: { id: group.id },
            body: { name: 'Renamed Canary Group', accountIds: [fileAccountId] },
            failParams: { id: 999999 },
            failBody: { name: '' },
          },
          'POST /api/groups/:id/delete': {
            expectedStatus: 200,
            params: { id: groupToDelete.id },
            failParams: { id: 999999 },
          },
          'POST /api/import/preview': {
            expectedStatus: 200,
            body: {
              filename: 'preview.csv',
              content: 'Date,Description,Amount\n2026-11-20,PREVIEW CAFE,-6.50\n',
              accountId: fileAccountId,
            },
            failBody: { filename: 'empty.csv', content: '' },
          },
          'POST /api/import/commit': {
            expectedStatus: 200,
            body: {
              filename: 'commit.csv',
              content: 'Date,Description,Amount\n2026-11-21,COMMIT BAKERY,-9.00\n',
              accountId: fileAccountId,
            },
            failBody: { filename: 'empty.csv', content: '' },
          },
          'GET /api/imports': { expectedStatus: 200 },
          'POST /api/imports/:id/undo': {
            expectedStatus: 200,
            params: { id: seededImport.batch_id },
            failParams: { id: 999999 },
          },
          'GET /api/diagnostics': { expectedStatus: 200 },
          'GET /api/diagnostics/bundle.txt': { expectedStatus: 200 },
        },
      });
      assert.equal(routeCount, 39, `expected exact count of registered routes via runtime (got ${routeCount})`);
    } finally {
      await runtime.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

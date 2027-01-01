import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupDatabase, openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { createPlaidClient } from '../src/plaid/client.js';
import { EXPLAINED_ERROR_CODES } from '../src/plaid/errors.js';
import { createSettingsStore } from '../src/settings/store.js';
import { addFileAccount } from '../src/services/accounts.js';
import { addHolding } from '../src/services/investments.js';
import { saveGroup } from '../src/services/accountSettings.js';
import { addManualEntry, addRepayment } from '../src/services/manualEntries.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import { addPropertyValuation, createProperty } from '../src/services/properties.js';
import { createFakePropertyProvider } from '../src/properties/fake.js';
import express from 'express';
import {
  KNOWN_ERROR_CODES,
  buildDiagnostics,
  classifyDatabaseLocation,
  createDiagnosticsRoutes,
  createDiagnosticsService,
  detectInDocker,
  formatSupportBundle,
  readDatabaseDiagnostics,
  sanitizeErrorCode,
} from '../src/diagnostics/index.js';
import { createFakePlaid } from './fake-plaid.js';
import {
  CANARIES,
  assertNoCanaries,
  captureLogs,
  createSucceedingPlaidAdapter,
  runFullCanarySweep,
} from './canary.js';
import { correctionRouteCases } from './corrections-canary.js';
import { goalRouteCases } from './goals-canary.js';
import { peopleRouteCases } from './people-canary.js';
import { folderRouteCases } from './folders-canary.js';
import { bankFeedRouteCases, createCanaryBankFeed, FEED_SECRET } from './bank-feeds-canary.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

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
      name: 'user named after sync service outside /home or /Users does not false-positive',
      dbPath: '/srv/dropbox/personal-finance/data/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/srv/dropbox',
        rootDir: '/srv/dropbox/personal-finance',
        tmpDir: '/tmp',
      },
      wantKind: 'app_data_folder',
      forbidden: ['/srv/', 'dropbox', 'personal-finance'],
    },
    {
      name: 'ordinary folder named My Drive outside Google Drive is not cloud-synced',
      dbPath: '/home/alice_p/My Drive/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/home/alice_p',
        rootDir: '/home/alice_p/app',
        tmpDir: '/tmp',
      },
      wantKind: 'home_folder',
      forbidden: ['alice_p', 'My Drive'],
    },
    {
      name: 'Windows extended-length local path \\\\?\\C:\\... is not mislabeled as shared',
      dbPath: '\\\\?\\C:\\Users\\AliceLong\\Finance\\data\\finance-production.db',
      opts: {
        platform: 'win32',
        env: {},
        homeDir: 'C:\\Users\\AliceLong',
        rootDir: 'C:\\Users\\AliceLong\\Finance',
        tmpDir: 'C:\\Users\\AliceLong\\AppData\\Local\\Temp',
      },
      wantKind: 'app_data_folder',
      forbidden: ['AliceLong', 'C:\\', 'Finance'],
    },
    {
      name: 'temp folder equal to home folder does not mark home as temporary',
      dbPath: '/home/kyle_me/vault/finance-production.db',
      opts: {
        platform: 'linux',
        env: {},
        homeDir: '/home/kyle_me',
        rootDir: '/home/kyle_me/app',
        tmpDir: '/home/kyle_me',
      },
      wantKind: 'home_folder',
      forbidden: ['kyle_me', 'vault'],
    },
    {
      name: 'symlink resolving into cloud-synced folder is classified as cloud-synced',
      dbPath: '/home/lena_me/app/data/finance-production.db',
      opts: {
        platform: process.platform,
        env: {},
        homeDir: '/home/lena_me',
        rootDir: '/home/lena_me/app',
        tmpDir: '/tmp',
        realpathSync: (p) => (p.replace(/\\/g, '/') === '/home/lena_me/app/data' ? '/home/lena_me/Dropbox/synced-data' : p),
      },
      wantKind: 'cloud_synced_folder',
      wantLabelIncludes: 'Dropbox',
      forbidden: ['lena_me', 'synced-data'],
    },
    {
      name: 'macOS /var/folders symlink resolving to /private/var/folders stays temp_folder',
      dbPath: '/var/folders/q2/xx/T/pfd-temp-dir/finance-production.db',
      opts: {
        platform: process.platform,
        env: {},
        homeDir: '/Users/macuser',
        rootDir: '/Users/macuser/app',
        tmpDir: '/var/folders/q2/xx/T',
        realpathSync: (p) => {
          const norm = p.replace(/\\/g, '/');
          return norm.startsWith('/var/folders/') ? `/private${norm}` : p;
        },
      },
      wantKind: 'temp_folder',
      forbidden: ['macuser', 'pfd-temp-dir', '/private/var'],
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

// --- Unit tests: error code allow-list (Item 1) ------------------------------

test('PR-11 (Item 1): sanitizeErrorCode allows only fixed KNOWN_ERROR_CODES and replaces any other non-empty value with Other', () => {
  assert.ok(KNOWN_ERROR_CODES.has('ITEM_LOGIN_REQUIRED'));
  assert.ok(KNOWN_ERROR_CODES.has('PLAID_UNREACHABLE'));

  assert.equal(sanitizeErrorCode('ITEM_LOGIN_REQUIRED'), 'ITEM_LOGIN_REQUIRED');
  assert.equal(sanitizeErrorCode('INSTITUTION_DOWN'), 'INSTITUTION_DOWN');
  assert.equal(sanitizeErrorCode('PLAID_UNREACHABLE'), 'PLAID_UNREACHABLE');
  assert.equal(sanitizeErrorCode('  NO_ACCOUNTS  '), 'NO_ACCOUNTS');

  // Unlisted uppercase-underscore strings that look like codes MUST become 'Other' (never echoed).
  assert.equal(sanitizeErrorCode('FIRST_PLATYPUS_BANK'), 'Other');
  assert.equal(sanitizeErrorCode('ACCT_7391'), 'Other');
  assert.equal(sanitizeErrorCode('OWES_8123_47'), 'Other');
  assert.equal(sanitizeErrorCode('THIS_IS_A_PRIVATE_SENTENCE_IN_CAPITALS_AND_UNDERSCORES_61CHAR'), 'Other');
  assert.equal(sanitizeErrorCode('HTTP_500'), 'Other');

  // Free-text bank messages, amounts, paths, and URLs also collapse to 'Other'.
  assert.equal(sanitizeErrorCode('Your login at Chase Checking 1234 failed'), 'Other');
  assert.equal(sanitizeErrorCode('Balance $4,321.99 exceeded'), 'Other');
  assert.equal(sanitizeErrorCode('/Users/alice/data/finance.db'), 'Other');
  assert.equal(sanitizeErrorCode('https://my-laptop.ts.net'), 'Other');
  assert.equal(sanitizeErrorCode('A'.repeat(65)), 'Other');

  // Empty / missing returns null.
  assert.equal(sanitizeErrorCode(''), null);
  assert.equal(sanitizeErrorCode('   '), null);
  assert.equal(sanitizeErrorCode(null), null);
  assert.equal(sanitizeErrorCode(undefined), null);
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
      assert.equal(diag.remoteAccessConfigured, false, 'REQUIRE_LOGIN=true on localhost without public URL is not remote access');
      assert.equal(diag.database.readable, true);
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

      // Plain-text readability & unified label checks (Item 5).
      assert.ok(bundleTxt.includes('Personal Finance Dashboard — Support Bundle'));
      assert.ok(bundleTxt.includes('Version: 0.9.5'));
      assert.ok(bundleTxt.includes('How it is run: Render (Docker)'));
      assert.ok(bundleTxt.includes('Database status: Readable'));
      assert.ok(bundleTxt.includes('Mode: Real accounts'));
      assert.ok(bundleTxt.includes('How Plaid opens: Hosted Link'));
      assert.ok(bundleTxt.includes('Total: 3'));
      assert.ok(bundleTxt.includes('Working: 1'));
      assert.ok(bundleTxt.includes('Needs sign-in: 1'));
      assert.ok(bundleTxt.includes('Failed: 1'));
      assert.ok(bundleTxt.includes('Last error code: INSTITUTION_DOWN'));
      assert.ok(bundleTxt.includes('Remote access set up: No'));
      assert.ok(bundleTxt.includes('AI apps turned on: No'));
      assert.ok(!bundleTxt.includes('(temp_folder)'));
      assert.ok(!bundleTxt.includes('OAuth'));
      assert.ok(!bundleTxt.includes('MCP'));
      assert.ok(!bundleTxt.includes('my-private-app.onrender.com'));
      assert.ok(!bundleTxt.includes('Secret First Bank'));
      assert.ok(!bundleTxt.includes('Bank free text error should never leak'));

      // Item 2: key answers are read per request even when reload is a no-op (e.g. changing Sandbox key in real mode).
      store.update((s) => {
        s.plaid.secrets.sandbox = null;
        s.plaid.verifiedAt.sandbox = null;
      });
      await runtime.reload();
      const afterClearSb = await (await fetch(`${base}/api/diagnostics`, { headers: { Cookie: cookie } })).json();
      assert.equal(afterClearSb.keys.sandboxSaved, false, 'clearing Sandbox key in real mode must reflect immediately');
      assert.equal(afterClearSb.keys.sandboxVerified, false);

      store.update((s) => {
        s.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
        s.plaid.verifiedAt.sandbox = '2026-12-04T19:01:00Z';
      });
      await runtime.reload();
      const afterVerifySb = await (await fetch(`${base}/api/diagnostics`, { headers: { Cookie: cookie } })).json();
      assert.equal(afterVerifySb.keys.sandboxSaved, true, 'saving Sandbox key in real mode must reflect immediately');
      assert.equal(afterVerifySb.keys.sandboxVerified, true);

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
      assert.equal(sbDiag.database.readable, true);
      assert.deepEqual(sbDiag.connections, { total: 0, active: 0, needsReauth: 0, error: 0 });
      assert.equal(sbDiag.sync.lastSyncResult, 'never');
      assert.equal(sbDiag.sync.lastErrorCode, null);

      // Removing Production key while in practice mode reflects immediately even when reload is a no-op.
      store.update((s) => {
        s.plaid.secrets.production = null;
        s.plaid.verifiedAt.production = null;
        s.plaid.liveSince = null;
      });
      await runtime.reload();
      const afterRemoveProd = await (await fetch(`${base}/api/diagnostics`, { headers: { Cookie: cookie } })).json();
      assert.equal(afterRemoveProd.keys.productionSaved, false);
      assert.equal(afterRemoveProd.keys.productionVerified, false);
      assert.equal(afterRemoveProd.keys.realBanksActive, false);
    } finally {
      await runtime.stop();
    }

    // Item 3: on a local runtime with its DB handle closed, /api/status returns 500 while
    // /api/diagnostics and /api/diagnostics/bundle.txt still return 200 reporting unreadable (never empty).
    const localRt = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      now: () => fixedNowMs,
      createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    await localRt.start();
    const localBase = `http://127.0.0.1:${localRt.addresses().main.port}`;
    try {
      localRt.current.db.close();
      const stClosed = await fetch(`${localBase}/api/status`);
      assert.equal(stClosed.status, 500);

      const unreadableRes = await fetch(`${localBase}/api/diagnostics`);
      assert.equal(unreadableRes.status, 200);
      const unreadable = await unreadableRes.json();
      assert.equal(unreadable.database.readable, false);
      assert.equal(unreadable.connections.total, null);
      assert.equal(unreadable.sync.lastSyncResult, 'unreadable');
      assert.ok(unreadable.bundleText.includes('Database status: Could not read database'));
      assert.ok(unreadable.bundleText.includes('Status: Could not read database'));
      assert.ok(!unreadable.bundleText.includes('Total: 0'));
      assert.ok(!/database connection is not open/i.test(unreadable.bundleText), 'must never echo raw SQLite error message');

      const unreadableTxt = await (await fetch(`${localBase}/api/diagnostics/bundle.txt`)).text();
      assert.equal(unreadableTxt, unreadable.bundleText);
    } finally {
      await localRt.stop();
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
    githubUpdateToken: CANARIES.githubUpdateToken,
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
      s.updates.githubToken = plantedPrivateMarkers.githubUpdateToken;
      s.updates.deployRepo = 'canary-user/personal-finance-dashboard';
      s.updates.verifiedAt = '2026-12-04T18:00:00Z';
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
      CANARIES.githubUpdateToken,
      FEED_SECRET,
    ];

    const { logs } = await captureLogs(async () => {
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
      inDocker: false,
      loadDotenv: false,
      dataDir: dir,
      bankFeedProvider: createCanaryBankFeed(),
      createPlaid: (cfg) => createPlaidClient({ ...cfg, adapter: createSucceedingPlaidAdapter() }),
      propertyProvider: createFakePropertyProvider(),
      updateFetch: async (url) => {
        if (String(url).includes('/repos/canary-user/personal-finance-dashboard')) {
          return Response.json({
            full_name: 'canary-user/personal-finance-dashboard',
            default_branch: 'main',
            fork: true,
            permissions: { push: true },
          });
        }
        return Response.json({ message: 'Not Found' }, { status: 404 });
      },
      log: (...args) => console.log(...args),
      warn: (...args) => console.warn(...args),
      error: (...args) => console.error(...args),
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
      const seededProperty = createProperty(db, {
        name: 'Diag Canary Home',
        address_line1: '100 Diag Way',
        city: 'Austin',
        state: 'TX',
        postal_code: '78704',
        initial_value_cents: 45000000,
      }, { environment: 'production' });
      const seededValuation = addPropertyValuation(db, seededProperty.id, {
        source: 'zillow',
        value_cents: 45500000,
      }, { environment: 'production' });
      const seededPropertyToDelete = createProperty(db, {
        name: 'Diag Delete Home',
        address_line1: '200 Delete Way',
        city: 'Austin',
        state: 'TX',
        postal_code: '78704',
      }, { environment: 'production' });
      runtime.store.update((s) => {
        s.rentcast.apiKey = CANARIES.rentcastApiKey;
        s.rentcast.verifiedAt = '2026-12-04T18:00:00Z';
      });
      const seedCsv = 'Date,Description,Amount\n2026-11-15,SEEDED COFFEE,-4.25\n';
      const seedParsed = readFile({ filename: 'seed.csv', content: seedCsv });
      const seedPlan = planImport(db, { accountId: fileAccountId, parsed: seedParsed });
      const seededImport = commitImport(db, { filename: 'seed.csv', content: seedCsv, parsed: seedParsed, plan: seedPlan });
      const seededLinkSessionId = 'canary-link-session-1';
      db.prepare(
        `INSERT INTO link_sessions
           (id, environment, kind, connection_id, add_products, link_token, hosted_url, public_token, status, created_at, expires_at)
         VALUES (?, 'production', 'update', ?, '', ?, ?, ?, 'pending', '2026-12-04T12:00:00Z', '2099-01-01T00:00:00Z')`
      ).run(seededLinkSessionId, connId, CANARIES.linkToken, CANARIES.hostedLinkUrl, CANARIES.publicToken);
      const seededBackupFilename = path.basename(
        backupDatabase(db, runtime.current.config.databasePath, 'canary', { manual: true })
      );
      const seededLoanId = Number(
        db.prepare(`INSERT INTO accounts (name, type, subtype, kind) VALUES ('Seed loan', 'loan', 'auto', 'liability')`).run().lastInsertRowid
      );
      const seededInvestmentId = addFileAccount(db, { name: 'Seed IRA', kind: 'investment' });
      const seededHoldings = ['Seed fund', 'Seed fund to delete'].map((name) =>
        addHolding(db, 'production', { account_id: seededInvestmentId, name, value: '100' }));
      const seededPaymentId = Number(
        db.prepare(`INSERT INTO scheduled_payments (name, amount_cents, frequency, first_date) VALUES ('Seed', 1000, 'monthly', '2026-12-05')`).run().lastInsertRowid
      );
      const paymentToDeleteId = Number(
        db.prepare(`INSERT INTO scheduled_payments (name, amount_cents, frequency, first_date) VALUES ('Delete', 1000, 'monthly', '2026-12-05')`).run().lastInsertRowid
      );
      const seededScoreId = Number(
        db.prepare(`INSERT INTO credit_scores (as_of_date, score, bureau, model, source) VALUES ('2026-12-01', 735, 'experian', 'fico_8', 'Seed')`).run().lastInsertRowid
      );
      const scoreToDeleteId = Number(
        db.prepare(`INSERT INTO credit_scores (as_of_date, score, bureau, model, source) VALUES ('2026-11-01', 720, 'equifax', 'vantagescore_3', 'Delete')`).run().lastInsertRowid
      );
      const seededFactorsId = Number(
        db.prepare(`INSERT INTO credit_factors (as_of_date, bureau, on_time_payment_pct, hard_inquiries_2y, derogatory_marks) VALUES ('2026-12-01', 'experian', 99, 1, 0)`).run().lastInsertRowid
      );
      const factorsToDeleteId = Number(
        db.prepare(`INSERT INTO credit_factors (as_of_date, bureau, on_time_payment_pct, hard_inquiries_2y, derogatory_marks) VALUES ('2026-11-01', 'equifax', 98, 2, 0)`).run().lastInsertRowid
      );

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

      // 2. Full route canary sweep through createRuntime (signed out, signed in succeeding, and failing).
      const connToRemoveId = Number(
        db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_id, institution_name)
             VALUES ('plaid', 'production', 'item-diag-remove-1', 'access-diag-remove-1', 'ins_4', 'Disposable Bank')`
          )
          .run().lastInsertRowid
      );
      const { routeCount } = await runFullCanarySweep({
        app: runtime.current.app,
        base,
        cookie,
        markers: secretMarkers,
        requireExpectedStatus: true,
        routeCases: {
          'GET /api/budget': { expectedStatus: 200 },
          'GET /api/briefing': { expectedStatus: 200 },
          ...goalRouteCases(db),
          'POST /api/budget': { expectedStatus: 200, body: { changes: [{ category: 'FOOD_AND_DRINK', amount: '400' }] }, failBody: { changes: [] } },
          ...correctionRouteCases(db),
          ...peopleRouteCases(db),
          ...folderRouteCases(),
          ...bankFeedRouteCases(() => runtime.current.db),
          'GET /healthz': { expectedStatus: 200 },
          'GET /api/session': { expectedStatus: 200 },
          'POST /login': {
            expectedStatus: 200,
            body: { password: CANARIES.appPassword },
            failBody: { password: 'wrong-password' },
          },
          'POST /logout': { expectedStatus: 200 },
          'GET /api/status': { expectedStatus: 200 },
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
          'POST /api/sample-data/start': { expectedStatus: 200, body: {} },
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
          'POST /api/accounts/:id/hidden': {
            expectedStatus: 200,
            params: { id: fileAccountId },
            body: { hidden: false },
            failParams: { id: 999999 },
            failBody: { hidden: 'yes' },
          },
          'POST /api/connections/:id/nickname': {
            expectedStatus: 200,
            params: { id: connId },
            body: { nickname: 'Renamed Diag Bank' },
            failParams: { id: 999999 },
            failBody: { nickname: 'x'.repeat(61) },
          },
          'POST /api/connections/:id/remove': {
            expectedStatus: 200,
            params: { id: connToRemoveId },
            body: { keepHistory: true },
            failParams: { id: 999999 },
          },
          'POST /api/cards/payoff-plan': {
            expectedStatus: 200,
            body: { monthlyBudget: 400, extraDelta: 50 },
            failBody: { monthlyBudget: -50 },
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
          // PR-06 Plaid setup routes (all 10)
          'GET /api/setup/plaid': { expectedStatus: 200 },
          'GET /api/plaid/help/:code': { expectedStatus: 200, params: { code: 'ITEM_LOGIN_REQUIRED' } },
          'POST /api/backups': { expectedStatus: 200, body: {} },
          'POST /api/setup/plaid/advanced': {
            expectedStatus: 200,
            body: { linkMode: 'hosted', redirectUri: 'https://dash.example.com/' },
            failBody: { redirectUri: 'http://insecure.example.com/' },
          },
          'POST /api/setup/plaid/plan': {
            expectedStatus: 200,
            body: { plan: 'trial' },
            failBody: { plan: 'bogus' },
          },
          'POST /api/setup/plaid/keys': {
            expectedStatus: 200,
            body: {
              clientId: plantedPrivateMarkers.plaidClientId,
              secret: plantedPrivateMarkers.plaidSandboxSecret,
              expect: 'sandbox',
            },
            failBody: {
              clientId: plantedPrivateMarkers.plaidClientId,
              secret: plantedPrivateMarkers.plaidProductionSecret,
              expect: 'invalid',
            },
          },
          'POST /api/setup/plaid/self-test': { expectedStatus: 200, body: {} },
          'POST /api/setup/plaid/go-live': {
            expectedStatus: 200,
            body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: true },
            failBody: { plan: 'trial', backup: 'made', understoodLifetimeLimit: false },
          },
          'POST /api/setup/plaid/mode': {
            expectedStatus: 200,
            body: { mode: 'real' },
            failBody: { mode: 'invalid' },
          },
          'POST /api/setup/plaid/remove': {
            expectedStatus: 200,
            body: { which: 'sandbox', confirm: true },
            failBody: { which: 'sandbox', confirm: false },
          },
          // PR-08 Link session routes (all 6)
          'POST /api/link/sessions': {
            expectedStatus: 200,
            body: { connectionId: connId },
            failBody: { connectionId: 999999 },
            allowInResponse: [CANARIES.linkToken, CANARIES.hostedLinkUrl],
          },
          'GET /api/link/sessions': { expectedStatus: 200 },
          'GET /api/link/sessions/:id': {
            expectedStatus: 200,
            params: { id: seededLinkSessionId },
            failParams: { id: 'nonexistent-session-id' },
          },
          'POST /api/link/sessions/:id/check': {
            expectedStatus: 200,
            params: { id: seededLinkSessionId },
            body: {},
            failParams: { id: 'nonexistent-session-id' },
          },
          'POST /api/link/sessions/:id/complete': {
            expectedStatus: 200,
            params: { id: seededLinkSessionId },
            body: {},
            failParams: { id: 'nonexistent-session-id' },
          },
          'POST /api/link/sessions/:id/cancel': {
            expectedStatus: 200,
            params: { id: seededLinkSessionId },
            body: {},
            failParams: { id: 'nonexistent-session-id' },
          },
          // PR-10 In-app password routes (2)
          'GET /api/setup/password': { expectedStatus: 200 },
          'POST /api/setup/password': {
            expectedStatus: 409,
            cannotSucceedReason:
              'APP_PASSWORD is set in env for this sweep (app-managed 200 change is swept in test/password.test.js)',
            body: { currentPassword: CANARIES.appPassword, newPassword: 'canary-new-password-1234' },
            failBody: { newPassword: 'short' },
          },
          // PR-12 Encrypted backup & restore routes (4)
          'GET /api/backups': { expectedStatus: 200 },
          'POST /api/backups/download': {
            expectedStatus: 200,
            body: { passphrase: 'canary-backup-passphrase-12' },
            failBody: { passphrase: 'short' },
          },
          'POST /api/backups/inspect': {
            expectedStatus: 200,
            body: { localFilename: seededBackupFilename },
            failBody: { localFilename: 'missing-canary.db' },
          },
          'POST /api/backups/restore': {
            expectedStatus: 200,
            body: { localFilename: seededBackupFilename, confirm: true },
            failBody: { localFilename: seededBackupFilename, confirm: false },
          },
          // Loan payoff routes (3)
          'GET /api/loans': { expectedStatus: 200, query: '?extra=100' },
          'POST /api/loans': {
            expectedStatus: 201,
            body: { kind: 'car_loan', name: 'Canary loan', balance: '9000', rate: '5', payment: '200' },
            failBody: { kind: 'car_loan', name: 'Canary loan', balance: '' },
          },
          'POST /api/loans/:id/update': {
            expectedStatus: 200,
            params: { id: seededLoanId },
            body: { rate: '5', payment: '200' },
            failParams: { id: 999999 },
            failBody: { rate: 'x' },
          },
          // Investments routes (8)
          'GET /api/investments': { expectedStatus: 200 },
          'POST /api/investments/holdings': {
            expectedStatus: 201,
            body: { new_account: 'Canary IRA', symbol: 'VTI', shares: '1', price: '100' },
            failBody: { new_account: 'Canary IRA', symbol: 'VTI' },
          },
          'POST /api/investments/holdings/:id/update': {
            expectedStatus: 200,
            params: { id: seededHoldings[0] },
            body: { name: 'Seed fund', value: '100' },
            failParams: { id: 999999 },
            failBody: { name: '' },
          },
          'POST /api/investments/holdings/:id/delete': { expectedStatus: 200, params: { id: seededHoldings[1] }, failParams: { id: 999999 }, body: {} },
          'POST /api/investments/accounts/:id/prices': {
            expectedStatus: 200,
            params: { id: seededInvestmentId },
            body: { prices: [{ id: seededHoldings[0], value: '120' }] },
            failParams: { id: 999999 },
            failBody: { prices: 'x' },
          },
          'POST /api/investments/accounts/:id/use-total': { expectedStatus: 200, params: { id: seededInvestmentId }, failParams: { id: 999999 }, body: {} },
          'POST /api/import/holdings/preview': { expectedStatus: 200, body: { content: 'Symbol,Shares,Price\nVTI,1,100\n' }, failBody: { content: '' } },
          'POST /api/import/holdings/save': {
            expectedStatus: 200,
            body: { content: 'Symbol,Shares,Price\nVTI,1,100\n', accounts: [{ key: '', account_id: 'new', name: 'Canary filed IRA' }] },
            failBody: { content: '', accounts: [] },
          },
          // Needs attention routes (4)
          'GET /api/attention': { expectedStatus: 200 },
          'POST /api/attention/put-away': { expectedStatus: 200, body: { key: 'bank|1|', snooze: true }, failBody: { key: 'nope' } },
          'POST /api/attention/restore': { expectedStatus: 200, body: {} },
          'POST /api/attention/settings': { expectedStatus: 200, body: { off: [], low_balance: '100' }, failBody: { off: ['nope'] } },
          // Upcoming payments routes (6)
          'GET /api/upcoming': { expectedStatus: 200, query: '?month=2026-12' },
          'GET /api/payday': { expectedStatus: 200, query: '?amount=25' },
          'POST /api/upcoming/scheduled': {
            expectedStatus: 201,
            body: { name: 'Canary bill', amount: '10', frequency: 'monthly', first_date: '2026-12-05' },
            failBody: { name: '', amount: '10', frequency: 'monthly', first_date: '2026-12-05' },
          },
          'POST /api/upcoming/scheduled/:id/update': {
            expectedStatus: 200,
            params: { id: seededPaymentId },
            body: { name: 'Canary bill', amount: '12', frequency: 'monthly', first_date: '2026-12-05' },
            failParams: { id: 999999 },
            failBody: { name: '' },
          },
          'POST /api/upcoming/scheduled/:id/delete': {
            expectedStatus: 200,
            params: { id: paymentToDeleteId },
            body: {},
            failParams: { id: 999999 },
          },
          'POST /api/upcoming/hide': { expectedStatus: 200, body: { key: 'out|CANARY', name: 'Canary' }, failBody: {} },
          'POST /api/upcoming/unhide': { expectedStatus: 200, body: { key: 'out|CANARY' } },
          // Issue #74 Credit profile routes (7)
          'GET /api/credit-profile': { expectedStatus: 200 },
          'POST /api/credit-profile/scores': {
            expectedStatus: 201,
            body: { as_of_date: '2026-12-03', score: 742, bureau: 'experian', model: 'fico_8', source: 'Canary' },
            failBody: { as_of_date: '2026-12-03', score: 900, bureau: 'experian', model: 'fico_8' },
          },
          'POST /api/credit-profile/scores/:id/update': {
            expectedStatus: 200,
            params: { id: seededScoreId },
            body: { score: 745 },
            failParams: { id: 999999 },
            failBody: { score: 200 },
          },
          'POST /api/credit-profile/scores/:id/delete': {
            expectedStatus: 200,
            params: { id: scoreToDeleteId },
            body: {},
            failParams: { id: 999999 },
          },
          'POST /api/credit-profile/factors': {
            expectedStatus: 201,
            body: { as_of_date: '2026-12-03', bureau: 'transunion', on_time_payment_pct: 99.5, hard_inquiries_2y: 1, derogatory_marks: 0 },
            failBody: { as_of_date: '2026-12-03', bureau: 'transunion', on_time_payment_pct: 150 },
          },
          'POST /api/credit-profile/factors/:id/update': {
            expectedStatus: 200,
            params: { id: seededFactorsId },
            body: { hard_inquiries_2y: 2 },
            failParams: { id: 999999 },
            failBody: { hard_inquiries_2y: -1 },
          },
          'POST /api/credit-profile/factors/:id/delete': {
            expectedStatus: 200,
            params: { id: factorsToDeleteId },
            body: {},
            failParams: { id: 999999 },
          },
          // #20 + #73 Balance history, real estate properties & RentCast setup routes (13)
          'GET /api/balance-history': { expectedStatus: 200 },
          'GET /api/spending-pace': { expectedStatus: 200 },
          'GET /api/properties': { expectedStatus: 200 },
          'GET /api/properties/address-suggest': { expectedStatus: 200 },
          'POST /api/properties': {
            expectedStatus: 201,
            body: {
              name: 'Diag Sweep Home',
              address_line1: '300 Diag Rd',
              city: 'Austin',
              state: 'TX',
              postal_code: '78704',
            },
            failBody: { address_line1: '' },
          },
          'POST /api/properties/:id/update': {
            expectedStatus: 200,
            params: { id: seededProperty.id },
            body: { beds: 4 },
            failBody: { estimate_strategy: 'bogus' },
          },
          'POST /api/properties/:id/valuations': {
            expectedStatus: 201,
            params: { id: seededProperty.id },
            body: { source: 'redfin', value: '460000' },
            failBody: { source: 'bogus', value: -1 },
          },
          'POST /api/properties/:id/valuations/:valId/delete': {
            expectedStatus: 200,
            params: { id: seededProperty.id, valId: seededValuation.valuation_id },
            body: {},
          },
          'POST /api/properties/:id/refresh': {
            expectedStatus: 200,
            params: { id: seededProperty.id },
            body: {},
          },
          'POST /api/properties/:id/delete': {
            expectedStatus: 200,
            params: { id: seededPropertyToDelete.id },
            body: {},
          },
          'GET /api/setup/rentcast': { expectedStatus: 200 },
          'POST /api/setup/rentcast/key': {
            expectedStatus: 200,
            body: { apiKey: CANARIES.rentcastApiKey },
            failBody: { apiKey: '' },
          },
          'POST /api/setup/rentcast/settings': {
            expectedStatus: 200,
            body: { monthlyCap: 40, autoRefresh: true },
            failBody: { monthlyCap: 99 },
          },
          'POST /api/setup/rentcast/remove': {
            expectedStatus: 200,
            body: { confirm: true },
            failBody: { confirm: false },
          },
          // Issue #26 / #76 AI Agent (MCP) setup routes (6)
          'GET /api/mcp/status': { expectedStatus: 200 },
          'POST /api/mcp/settings': {
            expectedStatus: 200,
            body: { enabled: false },
            failBody: { publicUrl: 'http://insecure.example.com' },
          },
          'POST /api/mcp/tokens': {
            expectedStatus: 201,
            body: { name: 'Diagnostics Canary Token' },
            failBody: { name: '' },
          },
          'POST /api/mcp/tokens/:id/revoke': {
            expectedStatus: 404,
            cannotSucceedReason: 'revoking a missing token id returns 404 (200 path swept in canary.test.js and mcp-main-port.test.js)',
            params: { id: 'tok_missing_diag' },
            body: {},
          },
          'POST /api/mcp/clients/:clientId/revoke': {
            expectedStatus: 404,
            cannotSucceedReason: 'revoking a missing client id returns 404 (200 path swept in canary.test.js and mcp-main-port.test.js)',
            params: { clientId: 'client_missing_diag' },
            body: {},
          },
          'POST /api/mcp/clients/revoke-all': {
            expectedStatus: 200,
            body: {},
          },
          // In-app 1-click update routes (4)
          'GET /api/updates/status': { expectedStatus: 200 },
          'POST /api/updates/github': {
            expectedStatus: 200,
            body: { deployRepo: 'canary-user/personal-finance-dashboard', githubToken: CANARIES.githubUpdateToken },
            failBody: { deployRepo: 'invalid-repo', githubToken: '' },
          },
          'POST /api/updates/github/remove': {
            expectedStatus: 200,
            body: { confirm: true },
            failBody: { confirm: false },
          },
          'POST /api/updates/apply': {
            expectedStatus: 200,
            body: { confirm: true },
            failBody: { confirm: false },
          },
        },
      });
      assert.equal(routeCount, 157, `expected exact count of registered routes via runtime (got ${routeCount})`);
    } finally {
      await runtime.stop();
    }
    });
    assert.ok(logs.length > 0, 'runtime startup and route logs must be captured');
    assertNoCanaries(logs.join('\n'), { markers: secretMarkers, label: 'runtime & sweep logs' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- Items 1, 4, 6: unlisted values in code columns, raw sync status, 500 headers ---

test('PR-11 (Items 1, 4, 6): unlisted code-column values and free text collapse to Other, raw sync status never passes through, and 500 bundle.txt has no download headers', async () => {
  // (a) Unlisted uppercase-underscore codes and free text in sync_runs.error_code and connections.last_error_code.
  const db = openDatabase(':memory:');
  try {
    const connId = Number(
      db
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code, last_error_message)
           VALUES ('plaid', 'production', 'item-unlisted-1', 'tok-1', 'First Platypus Bank', 'error', 'FIRST_PLATYPUS_BANK', 'Free text $8,123.47 message')`
        )
        .run().lastInsertRowid
    );

    // Connections fallback call site: unlisted code-shaped value -> 'Other', never echoed, and never falls back to free-text message!
    const fromConn = readDatabaseDiagnostics(db, 'production');
    assert.equal(fromConn.readable, true);
    assert.equal(fromConn.sync.lastErrorCode, 'Other');
    assert.ok(!JSON.stringify(fromConn).includes('FIRST_PLATYPUS_BANK'));
    assert.ok(!JSON.stringify(fromConn).includes('8,123.47'));

    // Also test non-code-shaped value in connections.last_error_code.
    db.prepare(`UPDATE connections SET last_error_code = 'Owes $8,123.47 on ACCT 7391' WHERE id = ?`).run(connId);
    const fromConnFree = readDatabaseDiagnostics(db, 'production');
    assert.equal(fromConnFree.sync.lastErrorCode, 'Other');
    assert.ok(!JSON.stringify(fromConnFree).includes('7391'));

    // sync_runs call site: unlisted code-shaped value + raw non-enum sync status!
    // Temporarily disable CHECK constraints via a minimal table in a fresh in-memory DB to verify readDatabaseDiagnostics rejects raw status strings.
    db.prepare(
      `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code, error_message)
       VALUES (?, '2026-12-04 18:10:00', '2026-12-04 18:11:00', 'error', 'OWES_8123_47', 'Secret sync text')`
    ).run(connId);
    const fromRun = readDatabaseDiagnostics(db, 'production');
    assert.equal(fromRun.sync.lastErrorCode, 'Other');
    assert.ok(!JSON.stringify(fromRun).includes('OWES_8123_47'));
    assert.ok(!JSON.stringify(fromRun).includes('Secret sync text'));
  } finally {
    db.close();
  }

  // Raw non-enum sync_runs.status must never pass through raw.
  const rawDb = openDatabase(':memory:');
  try {
    rawDb.exec('DROP TABLE sync_runs');
    rawDb.exec(`
      CREATE TABLE sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        error_code TEXT,
        error_message TEXT
      );
    `);
    const cid = Number(
      rawDb
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
           VALUES ('plaid', 'production', 'item-raw-1', 'tok-raw', 'Bank Raw', 'error')`
        )
        .run().lastInsertRowid
    );
    rawDb
      .prepare(
        `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code)
         VALUES (?, '2026-12-04 18:10:00', '2026-12-04 18:11:00', 'RAW_SECRET_STATUS_LEAK', 'ACCT_7391')`
      )
      .run(cid);
    const out = readDatabaseDiagnostics(rawDb, 'production');
    assert.equal(out.sync.lastSyncResult, 'error', 'raw unknown sync_runs.status must collapse to error');
    assert.equal(out.sync.lastErrorCode, 'Other');
    assert.ok(!JSON.stringify(out).includes('RAW_SECRET_STATUS_LEAK'));
    assert.ok(!JSON.stringify(out).includes('ACCT_7391'));
  } finally {
    rawDb.close();
  }

  // (b) Item 4: a 500 from GET /api/diagnostics/bundle.txt must NOT carry Content-Disposition attachment headers.
  const failApp = express();
  const failingService = createDiagnosticsService(() => {
    throw new Error('simulated diagnostics failure');
  });
  createDiagnosticsRoutes({ diagnosticsService: failingService })(failApp);
  failApp.use((err, req, res, _next) => {
    res.status(500).json({ error: 'Something went wrong.' });
  });
  const failServer = await new Promise((resolve) => {
    const s = failApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${failServer.address().port}/api/diagnostics/bundle.txt`);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('content-disposition'), null, '500 error must not include download attachment header');
    assert.match(res.headers.get('content-type') || '', /application\/json/i);
  } finally {
    failServer.close();
  }
});

// --- Item 6: Headless Chrome browser test with shared test/cdp-helper.js -----

test('PR-11 (Item 6, Browser): Copy, Download, and bundle.txt produce identical text; failed load disables Copy/Download cleanly; link & page absent without capability', { timeout: 30_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-diag-browser-');
  const fixedNowMs = Date.parse('2026-12-04T20:00:00Z');
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    pkg: { version: '1.1.0', repo: 'danielaicc/live-financial-dashboard' },
    now: () => fixedNowMs,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  // Also spin up a direct createApp server WITHOUT diagnostics capability (like the live demo).
  const noDiagDb = openDatabase(':memory:');
  const noDiagApp = createApp({ db: noDiagDb, plaid: createFakePlaid() });
  let noDiagServer = null;
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    await runtime.stop();
    noDiagServer?.close();
    noDiagDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  noDiagServer = await new Promise((resolve) => {
    const s = noDiagApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  cdp = await createCdpClient(chromePath, { prefix: 'pfd-diag-cdp-', signal: t.signal });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const noDiagBase = `http://127.0.0.1:${noDiagServer.address().port}`;

  // 1. Live runtime: navigate to Settings -> click Open diagnostics -> verify Copy === Download === bundle.txt.
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(`(() => { const s = document.getElementById('diagnostics-section'); return Boolean(s && !s.hidden); })()`);

  await cdp.evalJs(`document.querySelector('#diagnostics-section a[href="#/diagnostics"]').click()`);

  await cdp.waitFor(
    `(() => { const v = document.querySelector('.view[data-view="diagnostics"]'); const p = document.getElementById('dg-bundle'); return Boolean(v && !v.hidden && p && p.textContent.includes('Support Bundle')); })()`
  );

  // Focus should land on #dg-heading (not drop to BODY).
  const activeId = await cdp.evalJs(`document.activeElement?.id || document.activeElement?.tagName`);
  assert.equal(activeId, 'dg-heading', 'Open diagnostics must move focus to #dg-heading, not BODY');

  // Capture Copy text and Download Blob text in-page, and compare all three against GET /api/diagnostics/bundle.txt!
  const browserResult = await cdp.evalJs(`(async () => {
    let copiedText = null;
    let downloadedText = null;
    let downloadedFilename = null;

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        async writeText(text) {
          copiedText = text;
        },
      },
    });

    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    const blobMap = new Map();
    URL.createObjectURL = (blob) => {
      const u = origCreateObjectURL(blob);
      blobMap.set(u, blob);
      return u;
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function interceptedClick() {
      if (this.download && blobMap.has(this.href)) {
        downloadedFilename = this.download;
        return;
      }
      return origClick.call(this);
    };

    const preText = document.getElementById('dg-bundle').textContent;
    document.getElementById('dg-copy').click();
    await new Promise((r) => setTimeout(r, 30));

    const dlBtn = document.getElementById('dg-download');
    const prevAppend = document.body.append.bind(document.body);
    let capturedBlob = null;
    document.body.append = (...nodes) => {
      for (const n of nodes) {
        if (n && n.tagName === 'A' && n.download && blobMap.has(n.href)) {
          capturedBlob = blobMap.get(n.href);
          downloadedFilename = n.download;
        }
      }
      return prevAppend(...nodes);
    };
    dlBtn.click();
    document.body.append = prevAppend;
    HTMLAnchorElement.prototype.click = origClick;
    URL.createObjectURL = origCreateObjectURL;

    if (capturedBlob) {
      downloadedText = await capturedBlob.text();
    }
    return {
      preText,
      copiedText,
      downloadedText,
      downloadedFilename,
      copyDisabled: document.getElementById('dg-copy').disabled,
      downloadDisabled: document.getElementById('dg-download').disabled,
    };
  })()`);

  const serverBundleTxt = await (await fetch(`${base}/api/diagnostics/bundle.txt`)).text();
  assert.equal(browserResult.copyDisabled, false);
  assert.equal(browserResult.downloadDisabled, false);
  assert.equal(browserResult.downloadedFilename, 'finance-dashboard-diagnostics.txt');
  assert.equal(browserResult.preText, serverBundleTxt, 'displayed bundle must match bundle.txt');
  assert.equal(browserResult.copiedText, serverBundleTxt, 'Copy must produce identical text to bundle.txt');
  assert.equal(browserResult.downloadedText, serverBundleTxt, 'Download must produce identical text to bundle.txt');

  // 2. Item 4 & Issue #54: failed Refresh across HTTP 500, 200 HTML proxy login page, 200 {},
  // and offline network failure ("Failed to fetch") shows clean error, hides old rows, disables
  // Copy & Download, and throws zero uncaught errors or raw property-error toasts.
  const errCases = await cdp.evalJs(`(async () => {
    const runCase = async (mockFetch) => {
      const refreshBtn = document.getElementById('dg-refresh');
      // First ensure diagnostics is loaded with rows visible and Refresh idle.
      if (document.getElementById('dg-content').hidden || document.getElementById('dg-copy').disabled) {
        refreshBtn.click();
      }
      for (let i = 0; i < 60; i++) {
        if (!refreshBtn.disabled && !document.getElementById('dg-content').hidden && !document.getElementById('dg-copy').disabled) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const uncaught = [];
      const onReject = (e) => uncaught.push(String(e.reason));
      const onErr = (e) => uncaught.push(String(e.message || e.error));
      window.addEventListener('unhandledrejection', onReject);
      window.addEventListener('error', onErr);

      const origFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (String(input).includes('/api/diagnostics')) {
          return mockFetch();
        }
        return origFetch(input, init);
      };

      refreshBtn.click();
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 25));
        if (!refreshBtn.disabled) break;
      }

      window.fetch = origFetch;
      window.removeEventListener('unhandledrejection', onReject);
      window.removeEventListener('error', onErr);
      const toastText = Array.from(document.querySelectorAll('.toast, #toast, #msg')).map((el) => el.textContent).join(' ');
      return {
        errorHidden: document.getElementById('dg-error').hidden,
        errorText: document.getElementById('dg-error').textContent,
        contentHidden: document.getElementById('dg-content').hidden,
        copyDisabled: document.getElementById('dg-copy').disabled,
        downloadDisabled: document.getElementById('dg-download').disabled,
        toastText,
        uncaught,
      };
    };

    const http500 = await runCase(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'Diagnostics temporarily unavailable.' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    const html200 = await runCase(() =>
      Promise.resolve(
        new Response('<!doctype html><html><body>Sign in at proxy</body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        })
      )
    );
    const emptyObj200 = await runCase(() =>
      Promise.resolve(
        new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    const offlineErr = await runCase(() => Promise.reject(new TypeError('Failed to fetch')));
    return { http500, html200, emptyObj200, offlineErr };
  })()`);

  const FIXED_MSG = 'Could not load diagnostics right now. Try refreshing in a moment.';
  assert.equal(errCases.http500.errorHidden, false, 'error alert must be shown on failed Refresh');
  assert.match(errCases.http500.errorText, /unavailable/i);
  assert.equal(errCases.http500.contentHidden, true, 'empty panels must be hidden on failed load');
  assert.equal(errCases.http500.copyDisabled, true);
  assert.equal(errCases.http500.downloadDisabled, true);
  assert.deepEqual(errCases.http500.uncaught, []);

  for (const [name, st] of [
    ['200 HTML proxy page', errCases.html200],
    ['200 empty object {}', errCases.emptyObj200],
    ['network Failed to fetch', errCases.offlineErr],
  ]) {
    assert.equal(st.errorHidden, false, `${name}: error alert must be visible`);
    assert.equal(st.errorText, FIXED_MSG, `${name}: must show the fixed plain-language message`);
    assert.doesNotMatch(st.errorText, /Failed to fetch|cloudHost|Cannot read/i, `${name}: must not expose raw browser errors`);
    assert.doesNotMatch(st.toastText, /cloudHost|Cannot read/i, `${name}: must not show raw JS error toast`);
    assert.equal(st.contentHidden, true, `${name}: old diagnostic rows must be hidden`);
    assert.equal(st.copyDisabled, true, `${name}: Copy must be disabled`);
    assert.equal(st.downloadDisabled, true, `${name}: Download must be disabled`);
    assert.deepEqual(st.uncaught, [], `${name}: must not throw uncaught errors`);
  }

  // 3. Without capabilities.diagnostics (direct createApp / demo): link is absent and #/diagnostics is not shown.
  await cdp.send('Page.navigate', { url: `${noDiagBase}/#/settings` });
  await cdp.waitFor(`(() => { const v = document.querySelector('.view[data-view="settings"]'); return Boolean(v && !v.hidden); })()`);
  const noDiagSettings = await cdp.evalJs(`({ sectionHidden: document.getElementById('diagnostics-section').hidden })`);
  assert.equal(noDiagSettings.sectionHidden, true, 'diagnostics link section must be hidden without capability');

  await cdp.send('Page.navigate', { url: `${noDiagBase}/#/diagnostics` });
  await cdp.waitFor(`(() => { const ov = document.querySelector('.view[data-view="overview"]'); return Boolean(ov && !ov.hidden); })()`);
  const noDiagView = await cdp.evalJs(
    `({ diagHidden: document.querySelector('.view[data-view="diagnostics"]').hidden, overviewVisible: !document.querySelector('.view[data-view="overview"]').hidden })`
  );
  assert.equal(noDiagView.diagHidden, true, 'diagnostics view must stay hidden without capability');
  assert.equal(noDiagView.overviewVisible, true, 'navigating to #/diagnostics without capability falls back to overview');
});

// --- Issue #54: Diagnostics follow-up unit tests ---

test('PR-11 (#54): older failed sync run allow-list, exact unreadable Connections block, unlisted cloudHost, symlinked home/defaultData dirs, and KNOWN_ERROR_CODES completeness', () => {
  // 1. Older failed sync run path: latest run succeeded (error_code NULL), older run failed with an unlisted code -> 'Other'.
  const db = openDatabase(':memory:');
  try {
    const connId = Number(
      db
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
           VALUES ('plaid', 'production', 'item-older-err', 'tok-older', 'Older Err Bank', 'active')`
        )
        .run().lastInsertRowid
    );
    db.prepare(
      `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code, error_message)
       VALUES (?, '2026-12-04 17:00:00', '2026-12-04 17:01:00', 'error', 'UNLISTED_OLDER_CODE_999', 'Secret older msg'),
              (?, '2026-12-04 18:00:00', '2026-12-04 18:01:00', 'ok', NULL, NULL)`
    ).run(connId, connId);
    const out = readDatabaseDiagnostics(db, 'production');
    assert.equal(out.readable, true);
    assert.equal(out.sync.lastSyncResult, 'ok');
    assert.equal(out.sync.lastErrorCode, 'Other', 'older failed sync run with unlisted code must collapse to Other');
    assert.equal(JSON.stringify(out).includes('UNLISTED_OLDER_CODE_999'), false);
    assert.equal(JSON.stringify(out).includes('Secret older msg'), false);

    // Also verify PLAID_NOT_CONFIGURED is preserved (not collapsed to Other).
    db.prepare(
      `INSERT INTO sync_runs (connection_id, started_at, finished_at, status, error_code)
       VALUES (?, '2026-12-04 19:00:00', '2026-12-04 19:01:00', 'error', 'PLAID_NOT_CONFIGURED')`
    ).run(connId);
    const outNotConf = readDatabaseDiagnostics(db, 'production');
    assert.equal(outNotConf.sync.lastErrorCode, 'PLAID_NOT_CONFIGURED');
  } finally {
    db.close();
  }

  // 2. Unreadable DB bundle: Connections block is strictly the one "Could not read database" line (never Total: null etc.).
  const unreadableDiag = buildDiagnostics({
    db: null,
    databasePath: ':memory:',
    version: '1.1.0',
    now: () => Date.parse('2026-12-04T20:00:00Z'),
  });
  const connBlockMatch = unreadableDiag.bundleText.match(/\nConnections\n([\s\S]*?)\n\nLast sync\n/);
  assert.ok(connBlockMatch, 'bundle must contain a Connections section before Last sync');
  assert.equal(
    connBlockMatch[1],
    '  Status: Could not read database',
    `unreadable Connections block must be exactly one Status line (got:\n${connBlockMatch[1]})`
  );

  // 3. Unlisted cloudHost collapses to null and never appears in the rendered bundle.
  const evilCloudDiag = buildDiagnostics({
    db: null,
    databasePath: ':memory:',
    version: '1.1.0',
    cloudHost: 'SecretInternalCloudCorp',
    now: () => Date.parse('2026-12-04T20:00:00Z'),
  });
  assert.equal(evilCloudDiag.runtime.cloudHost, null);
  assert.equal(evilCloudDiag.bundleText.includes('SecretInternalCloudCorp'), false);
  assert.match(evilCloudDiag.bundleText, /How it is run: Node\n/);

  // 4. Symlink resolution for homeDir and defaultDataDir (works deterministically on Linux, macOS, and Windows).
  const isWin = process.platform === 'win32';
  const realHome = isWin ? 'C:\\RealUsers\\alice' : '/real/home/alice';
  const linkHome = isWin ? 'C:\\LinkUsers\\alice' : '/link/home/alice';
  const realApp = isWin ? 'C:\\RealApp' : '/real/app';
  const linkApp = isWin ? 'C:\\LinkApp' : '/link/app';
  const otherTmp = isWin ? 'C:\\OtherTmp' : '/other/tmp';
  const otherRoot = isWin ? 'C:\\OtherApp' : '/other/app';
  const otherHome = isWin ? 'C:\\OtherUsers\\alice' : '/other/home/alice';

  const homeSym = classifyDatabaseLocation(path.join(realHome, 'my-ledger', 'finance.db'), {
    platform: process.platform,
    homeDir: linkHome,
    tmpDir: otherTmp,
    rootDir: otherRoot,
    realpathSync: (p) => (p === linkHome ? realHome : p),
  });
  assert.equal(homeSym.locationKind, 'home_folder', 'homeDir symlink must be resolved via realpathSync');

  const dataSym = classifyDatabaseLocation(path.join(realApp, 'data', 'finance.db'), {
    platform: process.platform,
    homeDir: otherHome,
    tmpDir: otherTmp,
    rootDir: linkApp,
    realpathSync: (p) => (p === path.join(linkApp, 'data') ? path.join(realApp, 'data') : p),
  });
  assert.equal(dataSym.locationKind, 'app_data_folder', 'defaultDataDir symlink must be resolved via realpathSync');

  // 5. Every error code explained by src/plaid/errors.js (including PLAID_NOT_CONFIGURED) must be in KNOWN_ERROR_CODES.
  assert.equal(KNOWN_ERROR_CODES.has('PLAID_NOT_CONFIGURED'), true);
  assert.equal(sanitizeErrorCode('PLAID_NOT_CONFIGURED'), 'PLAID_NOT_CONFIGURED');
  const missingFromKnown = [...EXPLAINED_ERROR_CODES].filter((code) => !KNOWN_ERROR_CODES.has(code));
  assert.deepEqual(
    missingFromKnown,
    [],
    `every code in src/plaid/errors.js must be in KNOWN_ERROR_CODES (missing: ${missingFromKnown.join(', ')})`
  );
});


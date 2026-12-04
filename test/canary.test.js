import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createRuntime } from '../src/runtime.js';
import { createPlaidClient } from '../src/plaid/client.js';
import { createSettingsStore } from '../src/settings/store.js';
import { addFileAccount } from '../src/services/accounts.js';
import { saveGroup } from '../src/services/accountSettings.js';
import { addManualEntry, addRepayment } from '../src/services/manualEntries.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import {
  CANARIES,
  assertNoCanaries,
  captureLogs,
  createSucceedingPlaidAdapter,
  runFullCanarySweep,
} from './canary.js';

function mkTmpDir(prefix = 'pfd-canary-ok-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Before PR-06: captureLogs captures direct process.stdout.write and process.stderr.write in addition to console', async () => {
  const origStdout = process.stdout.write;
  const origStderr = process.stderr.write;
  let callbackCalled = false;

  const { logs } = await captureLogs(async () => {
    console.log('console-line');
    await new Promise((resolve) => {
      process.stdout.write(`stdout-line ${CANARIES.linkToken}\n`, () => {
        callbackCalled = true;
        resolve();
      });
    });
    process.stderr.write(Buffer.from(`stderr-raw ${CANARIES.plaidProductionSecret}\n`, 'utf8'));
  });

  assert.equal(process.stdout.write, origStdout, 'process.stdout.write must be restored');
  assert.equal(process.stderr.write, origStderr, 'process.stderr.write must be restored');
  assert.equal(callbackCalled, true, 'stream write callback must still be invoked');
  assert.ok(logs.some((line) => line.includes('[log] console-line')));
  assert.ok(logs.some((line) => line.includes('[stdout]') && line.includes(CANARIES.linkToken)));
  assert.ok(logs.some((line) => line.includes('[stderr]') && line.includes(CANARIES.plaidProductionSecret)));

  assert.throws(
    () => assertNoCanaries(logs.join('\n'), { markers: [CANARIES.linkToken, CANARIES.plaidProductionSecret], label: 'logs' }),
    /Canary leaked/
  );
});

test('Before PR-06: requireExpectedStatus enforces named expected statuses and reasons for non-2xx routes', async () => {
  const app = express();
  app.get('/ok', (req, res) => res.json({ ok: true }));
  app.get('/fail', (req, res) => res.status(503).json({ error: 'unavailable' }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Missing expectedStatus must fail.
    await assert.rejects(
      () => runFullCanarySweep({ app, base, requireExpectedStatus: true, routeCases: { 'GET /ok': { expectedStatus: 200 } } }),
      /requires an expectedStatus for GET \/fail/
    );
    // Non-2xx expectedStatus without cannotSucceedReason must fail.
    await assert.rejects(
      () =>
        runFullCanarySweep({
          app,
          base,
          requireExpectedStatus: true,
          routeCases: {
            'GET /ok': { expectedStatus: 200 },
            'GET /fail': { expectedStatus: 503 },
          },
        }),
      /must declare cannotSucceedReason/
    );
    // Named expectedStatus + cannotSucceedReason passes.
    const { routeCount } = await runFullCanarySweep({
      app,
      base,
      requireExpectedStatus: true,
      routeCases: {
        'GET /ok': { expectedStatus: 200 },
        'GET /fail': { expectedStatus: 503, cannotSucceedReason: 'test stub always returns 503' },
      },
    });
    assert.equal(routeCount, 2);
  } finally {
    server.close();
  }
});

test('Before PR-06 / PR-06 (D6): full canary sweep over succeeding responses through createRuntime with real IDs and Plaid setup routes', async () => {
  const dir = mkTmpDir();
  try {
    const store = createSettingsStore(dir);
    store.update((s) => {
      s.mode = 'real';
      s.plaid.clientId = 'client-canary-9999';
      s.plaid.secrets.sandbox = CANARIES.plaidSandboxSecret;
      s.plaid.secrets.production = CANARIES.plaidProductionSecret;
      s.plaid.verifiedAt.production = '2026-12-04T18:00:00Z';
      s.plaid.liveSince = '2026-12-04T18:05:00Z';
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

    const adapter = createSucceedingPlaidAdapter();
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        REQUIRE_LOGIN: 'true',
        APP_PASSWORD: CANARIES.appPassword,
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      loadDotenv: false,
      dataDir: dir,
      plaidFactory: (cfg) => createPlaidClient({ ...cfg, adapter }),
    });

    try {
      const addrs = await runtime.start();
      const db = runtime.current.db;

      // Seed an existing Plaid connection with a planted access token.
      const connId = Number(
        db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
             VALUES ('plaid', 'production', 'item-existing-canary', ?, 'Existing Canary Bank')`
          )
          .run(CANARIES.accessToken).lastInsertRowid
      );

      // Seed real records so every GET / POST / update / delete / undo route succeeds cleanly.
      const manualEntry = addManualEntry(db, {
        type: 'loan',
        date: '2026-12-01',
        amount: 200,
        counterparty: 'Alex',
        description: 'Seeded loan',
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
        description: 'Entry to delete in canary sweep',
      });

      const fileAccountId = addFileAccount(db, {
        name: 'Canary Checking',
        kind: 'checking',
        institution: 'Canary Local Bank',
      });
      const fileAccountToDeleteId = addFileAccount(db, {
        name: 'Delete Me Checking',
        kind: 'checking',
        institution: 'Canary Local Bank',
      });

      const group = saveGroup(db, { name: 'Canary Group', accountIds: [fileAccountId] });
      const groupToDelete = saveGroup(db, { name: 'Delete Me Group', accountIds: [fileAccountId] });

      const seedCsv = 'Date,Description,Amount\n2026-11-15,SEEDED COFFEE,-4.25\n';
      const seedParsed = readFile({ filename: 'seed.csv', content: seedCsv });
      const seedPlan = planImport(db, { accountId: fileAccountId, parsed: seedParsed });
      const seededImport = commitImport(db, { filename: 'seed.csv', content: seedCsv, parsed: seedParsed, plan: seedPlan });

      const base = `http://127.0.0.1:${addrs.main.port}`;
      const loginRes = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: CANARIES.appPassword }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie').split(';')[0];

      const markers = [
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

      // Every single registered route is given valid inputs and its exact expected 2xx status.
      const { routeCount } = await runFullCanarySweep({
        app: runtime.current.app,
        base,
        cookie,
        markers,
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
            // Embedded Link passes linkToken to the browser SDK on this route only;
            // linkToken is still forbidden in all logs, headers, and every other route.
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
          'GET /api/manual-entries/:id': { expectedStatus: 200, params: { id: manualEntry.id } },
          'POST /api/manual-entries': {
            expectedStatus: 201,
            body: {
              type: 'loan',
              date: '2026-12-03',
              amount: 75,
              counterparty: 'Jordan',
              description: 'Canary sweep loan',
            },
          },
          'POST /api/manual-entries/:id/update': {
            expectedStatus: 200,
            params: { id: manualEntry.id },
            body: { notes: 'Updated during canary sweep' },
          },
          'POST /api/manual-entries/:id/delete': {
            expectedStatus: 200,
            params: { id: manualEntryToDelete.id },
            body: {},
          },
          'POST /api/manual-entries/:id/repayments': {
            expectedStatus: 201,
            params: { id: manualEntry.id },
            body: { date: '2026-12-03', amount: 25 },
          },
          'POST /api/manual-entries/repayments/:repaymentId/delete': {
            expectedStatus: 200,
            params: { repaymentId: seededRepaymentId },
            body: {},
          },
          'GET /api/overview': { expectedStatus: 200 },
          'GET /api/report': { expectedStatus: 200 },
          'GET /api/report.csv': { expectedStatus: 200 },
          'GET /api/interest': { expectedStatus: 200 },
          'GET /api/ui-settings/:key': { expectedStatus: 200, params: { key: 'overview-layout' } },
          'POST /api/ui-settings/:key': {
            expectedStatus: 200,
            params: { key: 'overview-layout' },
            body: { value: { compact: true } },
          },
          'GET /api/meta': { expectedStatus: 200 },
          'POST /api/accounts': {
            expectedStatus: 201,
            body: { name: 'Canary Sweep Account', kind: 'checking', institution: 'Test Bank' },
          },
          'POST /api/accounts/:id/balance': {
            expectedStatus: 200,
            params: { id: fileAccountId },
            body: { balance: 1234.56 },
          },
          'POST /api/accounts/:id/delete': {
            expectedStatus: 200,
            params: { id: fileAccountToDeleteId },
            body: {},
          },
          'POST /api/accounts/:id/nickname': {
            expectedStatus: 200,
            params: { id: fileAccountId },
            body: { nickname: 'Main Checking' },
          },
          'POST /api/groups': {
            expectedStatus: 201,
            body: { name: 'Canary Sweep Group', accountIds: [fileAccountId] },
          },
          'POST /api/groups/:id/update': {
            expectedStatus: 200,
            params: { id: group.id },
            body: { name: 'Canary Group Updated', accountIds: [fileAccountId] },
          },
          'POST /api/groups/:id/delete': {
            expectedStatus: 200,
            params: { id: groupToDelete.id },
            body: {},
          },
          'POST /api/import/preview': {
            expectedStatus: 200,
            body: {
              filename: 'preview.csv',
              content: 'Date,Description,Amount\n2026-12-01,CORNER CAFE,-6.50\n',
              accountId: fileAccountId,
            },
          },
          'POST /api/import/commit': {
            expectedStatus: 200,
            body: {
              filename: 'commit.csv',
              content: 'Date,Description,Amount\n2026-12-02,CORNER BAKERY,-8.75\n',
              accountId: fileAccountId,
            },
          },
          'GET /api/imports': { expectedStatus: 200 },
          'POST /api/imports/:id/undo': {
            expectedStatus: 200,
            params: { id: seededImport.batch_id },
            body: {},
          },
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
            body: { clientId: 'client-canary-9999', secret: CANARIES.plaidSandboxSecret, expect: 'sandbox' },
            failBody: { clientId: 'client-canary-9999', secret: CANARIES.plaidProductionSecret, expect: 'invalid' },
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
          // PR-11 Diagnostics routes (2)
          'GET /api/diagnostics': { expectedStatus: 200 },
          'GET /api/diagnostics/bundle.txt': { expectedStatus: 200 },
        },
      });

      assert.equal(routeCount, 49, `expected all 49 routes to succeed and be checked (got ${routeCount})`);

      // Confirm POST /api/link/exchange genuinely saved the exchanged access token & item id in SQLite.
      const savedConn = runtime.current.db
        .prepare('SELECT access_token, provider_item_id FROM connections WHERE provider_item_id = ?')
        .get(CANARIES.itemId);
      assert.equal(savedConn?.access_token, CANARIES.exchangedAccessToken);
      assert.equal(savedConn?.provider_item_id, CANARIES.itemId);
    } finally {
      await runtime.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-06 (D6): setup error paths (400, 403, 409, 422, 429, 500 reload/rollback) never leak secrets, client IDs, or self-test tokens in responses or logs', async () => {
  const dir = mkTmpDir('pfd-canary-edge-');
  const plantedSecret = CANARIES.plaidProductionSecret;
  const plantedSandbox = CANARIES.plaidSandboxSecret;
  const plantedClientB = 'CANARY_CLIENT_ID_OTHER_ACCOUNT_77777';
  const plantedSelfTestAccessToken = 'CANARY_SELF_TEST_ACCESS_TOKEN_88888';
  const plantedSelfTestPublicToken = 'CANARY_SELF_TEST_PUBLIC_TOKEN_88888';
  const markers = [
    ...Object.values(CANARIES),
    plantedClientB,
    plantedSelfTestAccessToken,
    plantedSelfTestPublicToken,
  ];

  let clockMs = Date.UTC(2026, 11, 4, 14, 0, 0);
  const password = 'canary-remote-password-9876';
  let failSelfTestRead = false;
  let failReload = false;

  const { logs } = await captureLogs(async () => {
    const store = createSettingsStore(dir);
    store.update((s) => {
      s.mode = 'real';
      s.plaid.clientId = 'client-canary-orig-1111';
      s.plaid.secrets.sandbox = plantedSandbox;
      s.plaid.secrets.production = plantedSecret;
      s.plaid.verifiedAt.sandbox = '2026-12-04T12:00:00Z';
      s.plaid.verifiedAt.production = '2026-12-04T12:00:00Z';
      s.plaid.liveSince = '2026-12-04T12:05:00Z';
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
      plaidFactory: (cfg) => {
        const base = createSucceedingPlaidAdapter(cfg);
        return {
          ...base,
          async createSandboxPublicToken() {
            return { publicToken: plantedSelfTestPublicToken };
          },
          async exchangePublicToken() {
            return { accessToken: plantedSelfTestAccessToken, itemId: 'self-test-item-1' };
          },
          async getAccounts() {
            if (failSelfTestRead) {
              const err = new Error(`Failed reading ${plantedSelfTestAccessToken}`);
              err.code = 'INTERNAL_SERVER_ERROR';
              throw err;
            }
            return [];
          },
          async removeItem() {
            return { removed: true };
          },
        };
      },
      linkGuard: {
        async checkReloadAllowed() {
          if (failReload) {
            throw new Error(`Boom with ${plantedSecret}`);
          }
        },
      },
      log: (...args) => console.log(...args),
      warn: (...args) => console.warn(...args),
      error: (...args) => console.error(...args),
    });

    try {
      const addrs = await runtime.start();
      const remoteBase = `http://127.0.0.1:${addrs.public.port}`;

      // Seed a Production connection under the original clientId so client B triggers 409.
      runtime.current.db
        .prepare(
          `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, plaid_client)
           VALUES ('plaid', 'production', ?, ?, 'Canary Bank', 'origfp123456')`
        )
        .run(CANARIES.itemId, CANARIES.accessToken);

      const login = async () => {
        const r = await fetch(`${remoteBase}/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password }),
        });
        assert.equal(r.status, 200);
        return r.headers.get('set-cookie').split(';')[0];
      };

      const staleCookie = await login();
      clockMs += 20 * 60 * 1000;
      const freshCookie = await login();

      const post = async (reqPath, body, { cookie = freshCookie, label }) => {
        const res = await fetch(`${remoteBase}${reqPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookie,
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        assertNoCanaries(text, { markers, label });
        return { status: res.status, text };
      };

      // 1. 400 invalid input with planted secret & clientId
      const r400 = await post(
        '/api/setup/plaid/keys',
        { clientId: plantedClientB, secret: `${plantedSecret}\x00x`, expect: 'production' },
        { label: '400 invalid input' }
      );
      assert.equal(r400.status, 400);

      // 2. 403 REAUTH_REQUIRED with planted secret (using 20-min-old session)
      const r403 = await post(
        '/api/setup/plaid/keys',
        { clientId: plantedClientB, secret: plantedSecret, expect: 'production' },
        { cookie: staleCookie, label: '403 REAUTH_REQUIRED' }
      );
      assert.equal(r403.status, 403);

      // 3. 409 KEYS_BELONG_TO_ANOTHER_ACCOUNT with planted clientId B & secret
      const r409 = await post(
        '/api/setup/plaid/keys',
        { clientId: plantedClientB, secret: plantedSecret, expect: 'production' },
        { label: '409 KEYS_BELONG_TO_ANOTHER_ACCOUNT' }
      );
      assert.equal(r409.status, 409);

      // 4. 422 SELF_TEST_FAILED with planted self-test accessToken
      failSelfTestRead = true;
      const r422 = await post('/api/setup/plaid/self-test', {}, { label: '422 SELF_TEST_FAILED' });
      assert.equal(r422.status, 422);
      failSelfTestRead = false;

      // 5. 500 RELOAD_FAILED + rollback logs
      failReload = true;
      const r500 = await post('/api/setup/plaid/mode', { mode: 'sandbox' }, { label: '500 RELOAD_FAILED' });
      assert.equal(r500.status, 500);
      failReload = false;

      // 6. 429 rate limit with planted secret (exhaust remaining key-check attempts, then hit 429)
      let got429 = false;
      for (let i = 0; i < 8; i++) {
        const r = await post(
          '/api/setup/plaid/keys',
          { clientId: 'client-canary-orig-1111', secret: plantedSandbox, expect: 'sandbox' },
          { label: `429 attempt ${i + 1}` }
        );
        if (r.status === 429) {
          got429 = true;
          break;
        }
      }
      assert.equal(got429, true, 'must hit 429 rate limit');
    } finally {
      await runtime.stop();
    }
  });

  try {
    assertNoCanaries(logs.join('\n'), { markers, label: 'edge-case error & rollback logs' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


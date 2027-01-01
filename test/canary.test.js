import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { backupDatabase } from '../src/db/index.js';
import { createRuntime } from '../src/runtime.js';
import { createPlaidClient } from '../src/plaid/client.js';
import { createSettingsStore } from '../src/settings/store.js';
import { addFileAccount } from '../src/services/accounts.js';
import { addHolding } from '../src/services/investments.js';
import { saveGroup } from '../src/services/accountSettings.js';
import { addManualEntry, addRepayment } from '../src/services/manualEntries.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import { addPropertyValuation, createProperty } from '../src/services/properties.js';
import { createFakePropertyProvider } from '../src/properties/fake.js';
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
import { CANARY_BACKUP_PASSPHRASE, folderRouteCases } from './folders-canary.js';
import { bankFeedRouteCases, createCanaryBankFeed, FEED_SECRET } from './bank-feeds-canary.js';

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
      s.rentcast.apiKey = CANARIES.rentcastApiKey;
      s.rentcast.verifiedAt = '2026-12-04T18:00:00Z';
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
      s.mcp = {
        enabled: false,
        publicUrl: null,
        tokens: [
          {
            id: 'tok_canary_seed',
            name: 'Canary Seeded Token',
            hash: 'CANARY_MCP_TOKEN_HASH_77441122',
            createdAt: '2026-12-04T18:00:00Z',
          },
        ],
      };
    });

    let failExchange500 = false;
    const baseAdapter = createSucceedingPlaidAdapter();
    const adapter = async (reqConfig) => {
      if (failExchange500 && String(reqConfig.url || '').includes('/item/public_token/exchange')) {
        const err = new Error('Simulated temporary exchange outage');
        err.response = { status: 500, data: { error_type: 'API_ERROR', error_code: 'INTERNAL_SERVER_ERROR', error_message: 'temporary outage' } };
        throw err;
      }
      return baseAdapter(reqConfig);
    };
    const updateFetch = async (url) => {
      if (String(url).includes('/repos/canary-user/personal-finance-dashboard')) {
        return Response.json({
          full_name: 'canary-user/personal-finance-dashboard',
          default_branch: 'main',
          fork: true,
          permissions: { push: true },
        });
      }
      return Response.json({ message: 'Not Found' }, { status: 404 });
    };
    const runtime = createRuntime({
      env: {
        PORT: '0',
        HOST: '127.0.0.1',
        REQUIRE_LOGIN: 'true',
        APP_PASSWORD: CANARIES.appPassword,
        MCP_STANDALONE: 'false',
        SYNC_INTERVAL_HOURS: '0',
        UPDATE_CHECK: 'false',
      },
      inDocker: false,
      loadDotenv: false,
      dataDir: dir,
      bankFeedProvider: createCanaryBankFeed(),
      plaidFactory: (cfg) => createPlaidClient({ ...cfg, adapter }),
      propertyProvider: createFakePropertyProvider(),
      updateFetch,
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
      const connToRemoveId = Number(
        db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_id, institution_name)
             VALUES ('plaid', 'production', 'item-canary-remove-1', 'access-canary-remove-1', 'ins_4', 'Disposable Bank')`
          )
          .run().lastInsertRowid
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
      const seededLinkSessionId = 'canary-link-session-1';
      db.prepare(
        `INSERT INTO link_sessions
           (id, environment, kind, connection_id, add_products, link_token, hosted_url, public_token, status, created_at, expires_at)
         VALUES (?, 'production', 'update', ?, '', ?, ?, ?, 'pending', '2026-12-04T12:00:00Z', '2099-01-01T00:00:00Z')`
      ).run(seededLinkSessionId, connId, CANARIES.linkToken, CANARIES.hostedLinkUrl, CANARIES.publicToken);
      db.exec(
        `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
          client_id TEXT PRIMARY KEY,
          info_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`
      );
      db.prepare(
        `INSERT INTO mcp_oauth_clients (client_id, info_json) VALUES (?, ?)`
      ).run('client-canary-mcp-1', JSON.stringify({ client_id: 'client-canary-mcp-1', client_name: 'Canary Claude' }));
      const seededBackupFilename = path.basename(
        backupDatabase(db, runtime.current.config.databasePath, 'canary', { manual: true })
      );
      const seededProperty = createProperty(db, {
        name: 'Canary Home',
        address_line1: '100 Canary Way',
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
        name: 'Delete Me Home',
        address_line1: '200 Delete Ln',
        city: 'Austin',
        state: 'TX',
        postal_code: '78704',
      }, { environment: 'production' });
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
        CANARIES.rentcastApiKey,
        CANARIES.githubUpdateToken,
        FEED_SECRET,
        'CANARY_MCP_TOKEN_HASH_77441122',
        CANARY_BACKUP_PASSPHRASE,
      ];

      // Every single registered route is given valid inputs and its exact expected 2xx status.
      const { routeCount } = await runFullCanarySweep({
        app: runtime.current.app,
        base,
        cookie,
        markers,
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
          'POST /api/sample-data/start': { expectedStatus: 200, body: {} },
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
            body: { nickname: 'Renamed Canary Bank' },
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
          // PR-08 Link session routes (6)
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
          // #20 + #73 Balance history, real estate properties & RentCast setup routes (13)
          'GET /api/balance-history': { expectedStatus: 200 },
          'GET /api/spending-pace': { expectedStatus: 200 },
          'GET /api/properties': { expectedStatus: 200 },
          'GET /api/properties/address-suggest': { expectedStatus: 200 },
          'POST /api/properties': {
            expectedStatus: 201,
            body: {
              name: 'Sweep Home',
              address_line1: '300 Sweep Rd',
              city: 'Austin',
              state: 'TX',
              postal_code: '78704',
            },
            failBody: { address_line1: '' },
          },
          'POST /api/properties/:id/update': {
            expectedStatus: 200,
            params: { id: seededProperty.id },
            body: { beds: 4, baths: 3 },
            failBody: { estimate_strategy: 'bogus' },
          },
          'POST /api/properties/:id/valuations': {
            expectedStatus: 201,
            params: { id: seededProperty.id },
            body: { source: 'redfin', value: '460000' },
            failBody: { source: 'bogus', value: -5 },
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
            body: { enabled: true, publicUrl: 'https://mcp-canary.example.com' },
            failBody: { publicUrl: 'http://insecure.example.com' },
          },
          'POST /api/mcp/tokens': {
            expectedStatus: 201,
            body: { name: 'Canary Swept Token' },
            failBody: { name: '' },
          },
          'POST /api/mcp/tokens/:id/revoke': {
            expectedStatus: 200,
            params: { id: 'tok_canary_seed' },
            body: {},
            failParams: { id: 'tok_missing_canary' },
          },
          'POST /api/mcp/clients/:clientId/revoke': {
            expectedStatus: 200,
            params: { clientId: 'client-canary-mcp-1' },
            body: {},
            failParams: { clientId: 'client-missing-canary' },
          },
          'POST /api/mcp/clients/revoke-all': {
            expectedStatus: 200,
            body: { includeTokens: true },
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

      assert.equal(routeCount, 157, `expected all 157 routes to succeed and be checked (got ${routeCount})`);

      // Re-sign-in because runFullCanarySweep exercises POST /logout.
      const freshLogin = await fetch(`${base}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: CANARIES.appPassword }),
      });
      assert.equal(freshLogin.status, 200);
      const freshCookie = freshLogin.headers.get('set-cookie').split(';')[0];

      // Confirm POST /api/link/sessions + /complete genuinely saves the exchanged access token & item id
      // in SQLite without leaking any canary in the response.
      const newSessRes = await fetch(`${base}/api/link/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: freshCookie },
        body: JSON.stringify({ acknowledgedSlot: true }),
      });
      assert.equal(newSessRes.status, 200);
      const newSessText = await newSessRes.text();
      const newSess = JSON.parse(newSessText);
      assertNoCanaries(newSessText, {
        markers: markers.filter((m) => m !== CANARIES.linkToken && m !== CANARIES.hostedLinkUrl),
        label: 'POST /api/link/sessions (new)',
      });
      const completeNewRes = await fetch(`${base}/api/link/sessions/${newSess.sessionId}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: freshCookie },
        body: JSON.stringify({ publicToken: CANARIES.publicToken, attemptId: 'att-canary-new-1' }),
      });
      assert.equal(completeNewRes.status, 200);
      assertNoCanaries(await completeNewRes.text(), {
        markers,
        label: 'POST /api/link/sessions/:id/complete (new)',
      });

      const savedConn = runtime.current.db
        .prepare('SELECT access_token, provider_item_id FROM connections WHERE provider_item_id = ?')
        .get(CANARIES.itemId);
      assert.equal(savedConn?.access_token, CANARIES.exchangedAccessToken);
      assert.equal(savedConn?.provider_item_id, CANARIES.itemId);

      // PR-08: also sweep status, check, complete, and cancel on a `new` session
      // that actively holds a `public_token` (pending, saving: true) so leaking
      // public_token from describeRow turns the canary red on all four routes.
      failExchange500 = true;
      const savingSessionId = 'canary-saving-new-session';
      runtime.current.db
        .prepare(
          `INSERT INTO link_sessions
             (id, environment, kind, attempt_id, link_token, hosted_url, public_token, status, created_at, expires_at)
           VALUES (?, 'production', 'new', 'att-canary-saving', ?, ?, ?, 'pending', '2026-12-04T12:00:00Z', '2099-01-01T00:00:00Z')`
        )
        .run(savingSessionId, CANARIES.linkToken, CANARIES.hostedLinkUrl, CANARIES.publicToken);

      const savingChecks = [
        { method: 'GET', path: `/api/link/sessions/${savingSessionId}` },
        { method: 'POST', path: `/api/link/sessions/${savingSessionId}/check`, body: {} },
        { method: 'POST', path: `/api/link/sessions/${savingSessionId}/complete`, body: { publicToken: CANARIES.publicToken, attemptId: 'att-canary-saving' } },
        { method: 'POST', path: `/api/link/sessions/${savingSessionId}/cancel`, body: {} },
      ];
      for (const reqSpec of savingChecks) {
        const res = await fetch(`${base}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: {
            cookie: freshCookie,
            ...(reqSpec.body ? { 'content-type': 'application/json' } : {}),
          },
          body: reqSpec.body ? JSON.stringify(reqSpec.body) : undefined,
        });
        const text = await res.text();
        assert.equal(res.status, 200, `${reqSpec.method} ${reqSpec.path} should return 200`);
        assertNoCanaries(text, `${reqSpec.method} ${reqSpec.path} body`, markers);
        assertNoCanaries(JSON.stringify(Object.fromEntries(res.headers.entries())), `${reqSpec.method} ${reqSpec.path} headers`, markers);
        const parsed = JSON.parse(text);
        assert.equal(parsed.saving, true, `${reqSpec.method} ${reqSpec.path} must see saving: true while public_token is present`);
      }
      const stillHolding = runtime.current.db
        .prepare('SELECT public_token FROM link_sessions WHERE id = ?')
        .get(savingSessionId);
      assert.equal(stillHolding?.public_token, CANARIES.publicToken, 'public_token must still be on the row throughout the four-route sweep');
    } finally {
      await runtime.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-06 (D6): setup error paths (400, 403, 409, 422, 429, 500 reload/rollback, and late removeItemQuietly) never leak secrets, client IDs, or self-test tokens in responses or logs', { timeout: 25_000 }, async (t) => {
  const plantedSecret = CANARIES.plaidProductionSecret;
  const plantedSandbox = CANARIES.plaidSandboxSecret;
  const plantedClientB = 'CANARY_CLIENT_ID_OTHER_ACCOUNT_77777';
  const plantedSelfTestAccessToken = 'CANARY_SELF_TEST_ACCESS_TOKEN_88888';
  const plantedSelfTestPublicToken = 'CANARY_SELF_TEST_PUBLIC_TOKEN_88888';
  const plantedLateAccessToken = 'CANARY_LATE_SELF_TEST_TOKEN_99999';
  const markers = [
    ...Object.values(CANARIES),
    plantedClientB,
    plantedSelfTestAccessToken,
    plantedSelfTestPublicToken,
    plantedLateAccessToken,
  ];
  const password = 'canary-remote-password-9876';

  // Part A: pre-seeded runtime covering 400s, early 403/409, keys & self-test 422 SELF_TEST_FAILED,
  // keys & mode 500 RELOAD_FAILED, keys 429, and self-test 429.
  {
    const dir = mkTmpDir('pfd-canary-edge-a-');
    let clockMs = Date.UTC(2026, 11, 4, 14, 0, 0);
    let failSelfTestRead = false;
    let failReload = false;
    let runtime = null;

    t.after(async () => {
      if (runtime) await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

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

      runtime = createRuntime({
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
          const base = createPlaidClient({ ...cfg, adapter: createSucceedingPlaidAdapter() });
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

        // 1. 400 invalid secret, 400 bad client_id, and 400 client_id required for Sandbox
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: plantedClientB, secret: `${plantedSecret}\x00x`, expect: 'production' },
              { label: '400 invalid secret' }
            )
          ).status,
          400
        );
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: `${plantedClientB}\x00x`, secret: plantedSecret, expect: 'production' },
              { label: '400 bad client_id' }
            )
          ).status,
          400
        );
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: '', secret: plantedSandbox, expect: 'sandbox' },
              { label: '400 client_id required for sandbox' }
            )
          ).status,
          400
        );

        // 2. Early 403 REAUTH_REQUIRED with planted secret (using 20-min-old session)
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: plantedClientB, secret: plantedSecret, expect: 'production' },
              { cookie: staleCookie, label: '403 REAUTH_REQUIRED' }
            )
          ).status,
          403
        );

        // 3. Early 409 KEYS_BELONG_TO_ANOTHER_ACCOUNT with planted clientId B & secret
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: plantedClientB, secret: plantedSecret, expect: 'production' },
              { label: '409 KEYS_BELONG_TO_ANOTHER_ACCOUNT' }
            )
          ).status,
          409
        );

        // 4. 422 SELF_TEST_FAILED from BOTH POST /api/setup/plaid/self-test and POST /api/setup/plaid/keys
        failSelfTestRead = true;
        assert.equal(
          (await post('/api/setup/plaid/self-test', {}, { label: 'self-test 422 SELF_TEST_FAILED' })).status,
          422
        );
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: 'client-canary-orig-1111', secret: plantedSandbox, expect: 'sandbox' },
              { label: 'keys 422 SELF_TEST_FAILED' }
            )
          ).status,
          422
        );
        failSelfTestRead = false;

        // 5. 500 RELOAD_FAILED from BOTH POST /api/setup/plaid/keys and POST /api/setup/plaid/mode + rollback logs
        failReload = true;
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: plantedClientB, secret: plantedSecret, expect: 'production', confirm: 'REPLACE' },
              { label: 'keys 500 RELOAD_FAILED' }
            )
          ).status,
          500
        );
        assert.equal(
          (await post('/api/setup/plaid/mode', { mode: 'sandbox' }, { label: 'mode 500 RELOAD_FAILED' })).status,
          500
        );
        failReload = false;

        // 6. Self-test 429 rate limit (1 attempt already used above; exhaust remaining 5 then hit 429)
        let gotSelfTest429 = false;
        for (let i = 0; i < 8; i++) {
          const r = await post('/api/setup/plaid/self-test', {}, { label: `self-test 429 attempt ${i + 1}` });
          if (r.status === 429) {
            gotSelfTest429 = true;
            break;
          }
        }
        assert.equal(gotSelfTest429, true, 'must hit self-test 429 rate limit');

        // 7. Keys 429 rate limit with planted secret
        let gotKeys429 = false;
        for (let i = 0; i < 8; i++) {
          const r = await post(
            '/api/setup/plaid/keys',
            { clientId: 'client-canary-orig-1111', secret: plantedSandbox, expect: 'sandbox' },
            { label: `keys 429 attempt ${i + 1}` }
          );
          if (r.status === 429) {
            gotKeys429 = true;
            break;
          }
        }
        assert.equal(gotKeys429, true, 'must hit keys 429 rate limit');
      } finally {
        await runtime.stop();
        runtime = null;
      }
    });

    try {
      assertNoCanaries(logs.join('\n'), { markers, label: 'Part A edge-case error & rollback logs' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Part B: fresh runtime covering client_id-required-for-Production 400, overlapped in-queue
  // 403 REAUTH_REQUIRED, and overlapped in-queue 409 KEYS_BELONG_TO_ANOTHER_ACCOUNT.
  {
    const dir = mkTmpDir('pfd-canary-edge-b-');
    let clockMs = Date.UTC(2026, 11, 4, 15, 0, 0);
    let barrierMode = 'none';
    let barrierArrivals = 0;
    let releaseTwoBarrier = null;
    let twoBarrierGate = null;
    let holdSingleEntered = null;
    let releaseSingleGate = null;
    let singleGate = null;
    let runtime = null;

    t.after(async () => {
      releaseTwoBarrier?.();
      releaseSingleGate?.();
      if (runtime) await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const { logs } = await captureLogs(async () => {
      runtime = createRuntime({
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
          const base = createPlaidClient({ ...cfg, adapter: createSucceedingPlaidAdapter() });
          return {
            ...base,
            async createLinkToken(opts) {
              if (barrierMode === 'two') {
                barrierArrivals++;
                if (barrierArrivals >= 2) releaseTwoBarrier?.();
                await twoBarrierGate;
              } else if (barrierMode === 'single') {
                barrierMode = 'none';
                holdSingleEntered?.();
                await singleGate;
              }
              return base.createLinkToken(opts);
            },
            async createSandboxPublicToken() {
              return { publicToken: plantedSelfTestPublicToken };
            },
            async exchangePublicToken() {
              return { accessToken: plantedSelfTestAccessToken, itemId: 'self-test-item-b' };
            },
            async getAccounts() {
              return [];
            },
            async removeItem() {
              return { removed: true };
            },
          };
        },
        log: (...args) => console.log(...args),
        warn: (...args) => console.warn(...args),
        error: (...args) => console.error(...args),
      });

      try {
        const addrs = await runtime.start();
        const remoteBase = `http://127.0.0.1:${addrs.public.port}`;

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

        // 1. 400 client_id required for Production (when no client_id is saved yet)
        assert.equal(
          (
            await post(
              '/api/setup/plaid/keys',
              { clientId: '', secret: plantedSecret, expect: 'production' },
              { label: '400 client_id required for production' }
            )
          ).status,
          400
        );

        // 2. Overlapped in-queue 403 REAUTH_REQUIRED with planted secret & clientId
        barrierArrivals = 0;
        twoBarrierGate = new Promise((r) => {
          releaseTwoBarrier = r;
        });
        barrierMode = 'two';
        const [ovA, ovB] = await Promise.all([
          post(
            '/api/setup/plaid/keys',
            { clientId: 'client-canary-orig-1111', secret: plantedSandbox, expect: 'sandbox' },
            { cookie: staleCookie, label: 'overlapped in-queue 403 req A' }
          ),
          post(
            '/api/setup/plaid/keys',
            { clientId: plantedClientB, secret: plantedSandbox, expect: 'sandbox' },
            { cookie: staleCookie, label: 'overlapped in-queue 403 req B' }
          ),
        ]);
        barrierMode = 'none';
        assert.deepEqual([ovA.status, ovB.status].sort((x, y) => x - y), [200, 403]);

        // 3. Overlapped in-queue 409 KEYS_BELONG_TO_ANOTHER_ACCOUNT with planted clientId B & secret
        singleGate = new Promise((r) => {
          releaseSingleGate = r;
        });
        const enteredSingle = new Promise((r) => {
          holdSingleEntered = r;
        });
        barrierMode = 'single';
        const race409Promise = post(
          '/api/setup/plaid/keys',
          { clientId: plantedClientB, secret: plantedSecret, expect: 'production' },
          { cookie: freshCookie, label: 'overlapped in-queue 409' }
        );
        await enteredSingle;
        // Seed a Production bank under a different account while the save is inside verifyKeyPair.
        runtime.current.db
          .prepare(
            `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, plaid_client)
             VALUES ('plaid', 'production', ?, ?, 'Race Bank', 'origfp123456')`
          )
          .run(CANARIES.itemId, CANARIES.accessToken);
        releaseSingleGate();
        const race409Res = await race409Promise;
        assert.equal(race409Res.status, 409);
      } finally {
        releaseTwoBarrier?.();
        releaseSingleGate?.();
        await runtime.stop();
        runtime = null;
      }
    });

    try {
      assertNoCanaries(logs.join('\n'), { markers, label: 'Part B in-queue 403/409 logs' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Part C: late-settling self-test access token cleaned up via removeItemQuietly must never appear in logs.
  {
    const dir = mkTmpDir('pfd-canary-edge-c-');
    let lateRemoveDone = null;
    let runtime = null;

    t.after(async () => {
      if (runtime) await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const { logs } = await captureLogs(async () => {
      const store = createSettingsStore(dir);
      store.update((s) => {
        s.plaid.clientId = 'client-canary-orig-1111';
        s.plaid.secrets.sandbox = plantedSandbox;
      });

      runtime = createRuntime({
        env: {
          PORT: '0',
          HOST: '127.0.0.1',
          SYNC_INTERVAL_HOURS: '0',
          UPDATE_CHECK: 'false',
        },
        loadDotenv: false,
        dataDir: dir,
        selfTestTimeoutMs: 100,
        plaidFactory: (cfg) => {
          const base = createPlaidClient({ ...cfg, adapter: createSucceedingPlaidAdapter() });
          return {
            ...base,
            async createSandboxPublicToken() {
              return { publicToken: plantedSelfTestPublicToken };
            },
            async exchangePublicToken() {
              await new Promise((r) => setTimeout(r, 200));
              return { accessToken: plantedLateAccessToken, itemId: 'late-item-canary' };
            },
            async removeItem(tok) {
              if (tok === plantedLateAccessToken) {
                lateRemoveDone?.();
                throw new Error(`late remove failed for ${tok}`);
              }
              return { removed: true };
            },
          };
        },
        log: (...args) => console.log(...args),
        warn: (...args) => console.warn(...args),
        error: (...args) => console.error(...args),
      });

      try {
        const addrs = await runtime.start();
        const base = `http://127.0.0.1:${addrs.main.port}`;
        const lateRemovePromise = new Promise((r) => {
          lateRemoveDone = r;
        });
        const res = await fetch(`${base}/api/setup/plaid/self-test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const text = await res.text();
        assert.equal(res.status, 422);
        assertNoCanaries(text, { markers, label: 'late self-test timeout 422' });
        await lateRemovePromise;
        // Let any post-removeItem microtask / error logging settle before ending captureLogs.
        await new Promise((r) => setTimeout(r, 40));
      } finally {
        await runtime.stop();
        runtime = null;
      }
    });

    try {
      assertNoCanaries(logs.join('\n'), { markers, label: 'Part C late removeItemQuietly logs' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});


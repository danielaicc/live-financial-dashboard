import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { applyDoMigrations, createDoDatabase, rewriteNamedParams } from '../cloudflare/sqlite-do-adapter.js';
import { createPlaidClient, PlaidApiError } from '../cloudflare/plaid-fetch.js';
import { openDatabase } from '../src/db/index.js';
import { createRuntime } from '../src/runtime.js';
import { createSettingsStore } from '../src/settings/store.js';
import {
  BACKUP_MAGIC,
  createBackupsService,
  encryptBackupBuffer,
} from '../src/services/backups.js';
import { PORTABLE_TABLES, decryptBackupEnvelope } from '../src/services/backupPortable.js';
import { createFakeSimpleFin, FEED_SECRET, feedAccount, feedTxn, SETUP_TOKEN } from './fake-simplefin.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const ORIGIN = 'https://my-dashboard.example.workers.dev';
const PASSWORD = 'correct-horse-battery-staple';

function loadMigrations() {
  const dir = path.join(ROOT, 'src/db/migrations');
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: fs.readFileSync(path.join(dir, name), 'utf8') }));
}

/**
 * In-memory fake mimicking Cloudflare Durable Object SQLite storage:
 * `ctx.storage.sql.exec(sql, ...bindings)` + `ctx.storage.transactionSync(fn)`.
 */
function createFakeDoStorage() {
  const raw = new Database(':memory:');
  const wrapCursor = (rows, columnNames, rowsWritten = 0) => ({
    columnNames,
    rowsWritten,
    rowsRead: rows.length,
    toArray() {
      return rows;
    },
    *raw() {
      for (const r of rows) {
        yield columnNames.map((c) => r[c]);
      }
    },
    [Symbol.iterator]() {
      return rows[Symbol.iterator]();
    },
  });

  const sql = {
    exec(query, ...bindings) {
      const trimmed = query.trim();
      if (/^(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(trimmed)) {
        throw new Error(`Transaction control statement not allowed in DO sql.exec: ${trimmed}`);
      }
      if (/\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?["'`\[]?_cf_/i.test(trimmed)) {
        throw new Error('not authorized: SQLITE_AUTH');
      }
      const hasMultiple =
        trimmed.includes(';') &&
        trimmed
          .split(';')
          .map((s) => s.trim())
          .filter(Boolean).length > 1;
      if (hasMultiple && bindings.length === 0) {
        raw.exec(query);
        return wrapCursor([], [], 0);
      }
      let stmt;
      try {
        stmt = raw.prepare(query);
      } catch (err) {
        if (bindings.length === 0) {
          raw.exec(query);
          return wrapCursor([], [], 0);
        }
        throw err;
      }
      if (stmt.reader) {
        const cols = stmt.columns().map((c) => c.name);
        const rows = stmt.all(...bindings);
        return wrapCursor(rows, cols, 0);
      }
      const info = stmt.run(...bindings);
      return wrapCursor([], [], info.changes);
    },
  };

  let scheduledAlarm = null;

  return {
    raw,
    sql,
    transactionSync(fn) {
      return raw.transaction(fn)();
    },
    async getAlarm() {
      return scheduledAlarm;
    },
    async setAlarm(ts) {
      scheduledAlarm = ts instanceof Date ? ts.getTime() : Number(ts);
    },
    async deleteAlarm() {
      scheduledAlarm = null;
    },
    async deleteAll() {
      const names = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all();
      raw.pragma('foreign_keys = OFF');
      for (const name of names) raw.exec(`DROP TABLE "${name}"`);
    },
  };
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function createFakeAssets(publicDir = path.join(ROOT, 'public')) {
  return {
    async fetch(request) {
      const url = new URL(request.url);
      let rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const resolved = path.resolve(publicDir, `.${rel}`);
      if (!resolved.startsWith(publicDir + path.sep) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return new Response('Not found', { status: 404 });
      }
      const ext = path.extname(resolved).toLowerCase();
      return new Response(fs.readFileSync(resolved), {
        status: 200,
        headers: { 'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream' },
      });
    },
  };
}

async function loadBundledControllerFactory() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-cf-test-'));
  const outfile = path.join(tmpDir, 'do-core.mjs');
  const migrations = loadMigrations();

  const swaps = {
    name: 'cf-test-swaps',
    setup(b) {
      b.onResolve({ filter: /^express$/ }, () => ({ path: path.join(ROOT, 'cloudflare/express-adapter.js') }));
      b.onResolve({ filter: /plaid\/client\.js$/ }, () => ({ path: path.join(ROOT, 'cloudflare/plaid-fetch.js') }));
      b.onResolve({ filter: /^\.\/client\.js$/ }, (a) =>
        a.importer.includes(path.join('src', 'plaid')) ? { path: path.join(ROOT, 'cloudflare/plaid-fetch.js') } : null
      );
      b.onResolve({ filter: /^\.\.\/plaid\/client\.js$/ }, () => ({ path: path.join(ROOT, 'cloudflare/plaid-fetch.js') }));
      b.onResolve({ filter: /^plaid$/ }, () => ({ path: path.join(ROOT, 'cloudflare/plaid-fetch.js') }));
      b.onResolve({ filter: /\/config\.js$/ }, (a) =>
        a.importer.includes(path.join(ROOT, 'src')) ? { path: 'cf:config', namespace: 'cf-virtual' } : null
      );
      b.onResolve({ filter: /^\.\/config\.js$/ }, (a) =>
        a.importer.includes(path.join(ROOT, 'src')) ? { path: 'cf:config', namespace: 'cf-virtual' } : null
      );
      b.onResolve({ filter: /^cf:migrations$/ }, () => ({ path: 'cf:migrations', namespace: 'cf-virtual' }));
      b.onResolve({ filter: /^\.\/stubs\/package-info\.js$/ }, () => ({ path: 'cf:package-info', namespace: 'cf-virtual' }));
      b.onResolve({ filter: /^\.\/stubs\/mcp-ui\.js$/ }, () => ({ path: 'cf:mcp-ui', namespace: 'cf-virtual' }));
      b.onLoad({ filter: /.*/, namespace: 'cf-virtual' }, (a) => {
        if (a.path === 'cf:config') return { contents: 'export const ROOT_DIR = "";' };
        if (a.path === 'cf:migrations') return { contents: `export default ${JSON.stringify(migrations)};` };
        if (a.path === 'cf:package-info') {
          return { contents: `export const APP_VERSION = ${JSON.stringify(PKG_VERSION)}; export const APP_REPO = "danielaicc/live-financial-dashboard"; export const APP_DEPLOY_REPO = null;` };
        }
        if (a.path === 'cf:mcp-ui') {
          return {
            contents:
              'export function dashboardHtml() { return "<!doctype html><html><body>MCP UI</body></html>"; }\n',
          };
        }
        return null;
      });
    },
  };

  await build({
    stdin: {
      contents: "export { createDashboardController } from './do-core.js'; export { createSampleController } from './sample.js';",
      resolveDir: path.join(ROOT, 'cloudflare'),
    },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    external: ['node:*'],
    plugins: [swaps],
    logLevel: 'warning',
  });

  const mod = await import(pathToFileURL(outfile).href);
  return {
    createDashboardController: mod.createDashboardController,
    createSampleController: mod.createSampleController,
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeReq(urlPath, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = new Headers(headers);
  if (cookie) h.set('Cookie', cookie);
  let reqBody;
  if (body !== undefined) {
    if (typeof body === 'string') {
      reqBody = body;
      if (!h.has('Content-Type')) h.set('Content-Type', 'application/x-www-form-urlencoded');
    } else {
      reqBody = JSON.stringify(body);
      if (!h.has('Content-Type')) h.set('Content-Type', 'application/json');
    }
  }
  return new Request(`${ORIGIN}${urlPath}`, { method, headers: h, body: reqBody });
}

function extractCookie(response, name = 'pfd_session') {
  const all = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')].filter(Boolean);
  for (const raw of all) {
    const first = raw.split(';', 1)[0];
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) return first;
  }
  return null;
}

test('sqlite-do-adapter: named params ignore quoted literals/comments, transactions, pluck, and all 20 migrations', () => {
  const rewritten = rewriteNamedParams(
    "SELECT 'foo@bar', 'it''s :nope', \"col@name\", [tbl$1] -- @comment\n/* :block */\nFROM t WHERE a = @a AND b = :b AND c = $c"
  );
  assert.equal(rewritten.paramNames.map((p) => p.name).join(','), 'a,b,c');
  assert.ok(rewritten.sql.includes("'foo@bar'"));
  assert.ok(rewritten.sql.includes("'it''s :nope'"));
  assert.ok(rewritten.sql.includes('"col@name"'));
  assert.ok(rewritten.sql.includes('[tbl$1]'));
  assert.ok(rewritten.sql.includes('-- @comment'));
  assert.ok(rewritten.sql.includes('/* :block */'));

  const storage = createFakeDoStorage();
  const db = createDoDatabase(storage);
  const migrations = loadMigrations();
  assert.equal(migrations.length, 20);

  applyDoMigrations(db, migrations);
  applyDoMigrations(db, migrations); // idempotent second run
  const applied = db.prepare('SELECT name FROM schema_migrations ORDER BY name').pluck().all();
  assert.equal(applied.length, 20);

  // Positional + named + lastInsertRowid + pluck + iterate + transaction commit/rollback
  const ins = db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token)
       VALUES (@provider, :environment, $itemId, 'tok@literal')`
    )
    .run({ provider: 'plaid', environment: 'production', itemId: 'item_1' });
  assert.equal(ins.changes, 1);
  assert.ok(Number(ins.lastInsertRowid) > 0);

  assert.equal(
    db.prepare('SELECT access_token FROM connections WHERE id = ?').pluck().get(ins.lastInsertRowid),
    'tok@literal'
  );
  assert.deepEqual(
    [...db.prepare('SELECT provider_item_id FROM connections').pluck().iterate()],
    ['item_1']
  );

  // Nested savepoint rollback leaves outer transaction intact
  const outer = db.transaction(() => {
    db.prepare(
      "INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'sandbox', 'outer_ok', 't')"
    ).run();
    const inner = db.transaction(() => {
      db.prepare(
        "INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'sandbox', 'inner_fail', 't')"
      ).run();
      throw new Error('rollback inner');
    });
    assert.throws(() => inner(), /rollback inner/);
  });
  outer();

  const ids = db.prepare('SELECT provider_item_id FROM connections ORDER BY id').pluck().all();
  assert.deepEqual(ids, ['item_1', 'outer_ok']);

  // Top-level rollback
  assert.throws(() => {
    db.transaction(() => {
      db.prepare(
        "INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'sandbox', 'outer_fail', 't')"
      ).run();
      throw new Error('boom');
    })();
  }, /boom/);
  assert.equal(
    db.prepare('SELECT COUNT(*) FROM connections WHERE provider_item_id = ?').pluck().get('outer_fail'),
    0
  );

  storage.raw.close();
});

test('plaid-fetch: throws PlaidApiError with request_id on API error', async () => {
  const client = createPlaidClient({
    clientId: 'cid',
    secret: 'sec',
    env: 'sandbox',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          error_type: 'INVALID_INPUT',
          error_code: 'INVALID_API_KEYS',
          error_message: 'invalid keys',
          request_id: 'req-123',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  await assert.rejects(
    () => client.createLinkToken(),
    (err) => err instanceof PlaidApiError && err.code === 'INVALID_API_KEYS' && err.request_id === 'req-123'
  );
});

test('cloudflare worker controller: auth gating, APP_PASSWORD enforcement, APIs, Plaid Hosted Link + Cron sync, RentCast cap, MCP /mcp + OAuth', async () => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const fakeAssets = createFakeAssets();

  try {
    // 1. Missing or short APP_PASSWORD -> 503 setup page & PASSWORD_NOT_CONFIGURED
    for (const env of [{ ASSETS: fakeAssets }, { ASSETS: fakeAssets, APP_PASSWORD: 'short' }]) {
      const storage = createFakeDoStorage();
      const ctrl = createDashboardController({ storage }, env, { migrations: loadMigrations() });

      const htmlRes = await ctrl.fetch(makeReq('/'));
      assert.equal(htmlRes.status, 503);
      assert.match(await htmlRes.text(), /APP_PASSWORD/);
      assert.equal(htmlRes.headers.get('cache-control'), 'no-store');

      const jsRes = await ctrl.fetch(makeReq('/app.js'));
      assert.equal(jsRes.status, 503);

      const apiRes = await ctrl.fetch(makeReq('/api/overview'));
      assert.equal(apiRes.status, 503);
      assert.equal((await apiRes.json()).code, 'PASSWORD_NOT_CONFIGURED');

      const mcpRes = await ctrl.fetch(makeReq('/mcp', { method: 'POST', body: {} }));
      assert.equal(mcpRes.status, 503);
      assert.equal((await mcpRes.json()).code, 'PASSWORD_NOT_CONFIGURED');

      const cssRes = await ctrl.fetch(makeReq('/styles.css'));
      assert.equal(cssRes.status, 200);

      const healthRes = await ctrl.fetch(makeReq('/healthz'));
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).configured, false);

      storage.raw.close();
    }

    // 2. Full configured Worker with mocked Plaid + RentCast fetch
    const storage = createFakeDoStorage();
    const SB_SECRET = 'sandbox-super-secret-value';
    const PROD_SECRET = 'prod-super-secret-value';
    const RENTCAST_KEY = 'rc-super-secret-key-xyz';
    let syncCallCount = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('https://sandbox.plaid.com/')) {
        if (u.endsWith('/link/token/create')) {
          return Response.json({ link_token: 'link-sandbox-1', expiration: '2099-01-01T00:00:00Z' });
        }
        if (u.endsWith('/sandbox/public_token/create')) {
          return Response.json({ public_token: 'public-sandbox-1' });
        }
        if (u.endsWith('/item/public_token/exchange')) {
          return Response.json({ access_token: 'access-sandbox-1', item_id: 'item-sandbox-1' });
        }
        if (u.endsWith('/accounts/get')) {
          return Response.json({
            accounts: [
              {
                account_id: 'acc-sb-1',
                name: 'Sandbox Checking',
                type: 'depository',
                subtype: 'checking',
                balances: { current: 1000, available: 1000, iso_currency_code: 'USD' },
              },
            ],
          });
        }
        if (u.endsWith('/item/remove')) {
          return Response.json({ removed: true });
        }
      }
      if (u.startsWith('https://production.plaid.com/')) {
        const body = init.body ? JSON.parse(init.body) : {};
        if (u.endsWith('/link/token/create')) {
          return Response.json({
            link_token: 'link-prod-hosted-1',
            hosted_link_url: 'https://hosted.plaid.com/link/prod-hosted-1',
            expiration: '2099-01-01T00:00:00Z',
          });
        }
        if (u.endsWith('/item/public_token/exchange')) {
          return Response.json({ access_token: 'access-prod-1', item_id: 'item-prod-1' });
        }
        if (u.endsWith('/item/get')) {
          return Response.json({ item: { institution_id: 'ins_1', institution_name: 'Demo Bank' } });
        }
        if (u.endsWith('/institutions/get_by_id')) {
          return Response.json({ institution: { name: 'Demo Bank' } });
        }
        if (u.endsWith('/accounts/get')) {
          return Response.json({
            accounts: [
              {
                account_id: 'acc-prod-1',
                name: 'Checking',
                mask: '4242',
                type: 'depository',
                subtype: 'checking',
                balances: { current: 2500, available: 2400, iso_currency_code: 'USD' },
              },
            ],
          });
        }
        if (u.endsWith('/transactions/sync')) {
          syncCallCount += 1;
          if (!body.cursor) {
            return Response.json({
              added: [
                {
                  transaction_id: 'tx-sync-1',
                  account_id: 'acc-prod-1',
                  date: '2026-12-15',
                  amount: 42.5,
                  name: 'Coffee Shop',
                  iso_currency_code: 'USD',
                  pending: false,
                  personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' },
                },
              ],
              modified: [],
              removed: [],
              next_cursor: 'cur-1',
              has_more: false,
              transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE',
            });
          }
          return Response.json({
            added: [
              {
                transaction_id: 'tx-sync-2',
                account_id: 'acc-prod-1',
                date: '2026-12-16',
                amount: 12.0,
                name: 'Bakery',
                iso_currency_code: 'USD',
                pending: false,
                personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_BAKERY' },
              },
            ],
            modified: [],
            removed: [],
            next_cursor: 'cur-2',
            has_more: false,
            transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE',
          });
        }
      }
      if (u.startsWith('https://api.rentcast.io/v1/avm/value')) {
        return Response.json({
          price: 650000,
          priceRangeLow: 620000,
          priceRangeHigh: 680000,
          comparables: [{ formattedAddress: '101 Main St', price: 645000, bedrooms: 3, bathrooms: 2, squareFootage: 1800 }],
          subjectProperty: { propertyType: 'Single Family', bedrooms: 3, bathrooms: 2, squareFootage: 1850, yearBuilt: 1998 },
        });
      }
      throw new Error(`Unexpected fetch URL in test: ${u}`);
    };

    const ctrl = createDashboardController(
      { storage },
      { ASSETS: fakeAssets, APP_PASSWORD: PASSWORD },
      { migrations: loadMigrations(), fetchImpl: mockFetch, now: () => Date.parse('2026-12-20T18:00:00Z') }
    );

    // Public auth assets work without session
    assert.equal((await ctrl.fetch(makeReq('/login.html'))).status, 200);
    assert.equal((await ctrl.fetch(makeReq('/login.js'))).status, 200);
    assert.equal((await ctrl.fetch(makeReq('/styles.css'))).status, 200);
    assert.equal((await ctrl.fetch(makeReq('/link-done.html'))).status, 200);

    // Protected pages and APIs blocked without session
    const rootUnauth = await ctrl.fetch(makeReq('/'));
    assert.equal(rootUnauth.status, 302);
    assert.equal(rootUnauth.headers.get('location'), '/login.html');

    const appJsUnauth = await ctrl.fetch(makeReq('/app.js'));
    assert.equal(appJsUnauth.status, 302);

    const apiUnauth = await ctrl.fetch(makeReq('/api/overview'));
    assert.equal(apiUnauth.status, 401);
    assert.equal(apiUnauth.headers.get('cache-control'), 'no-store');

    // Cross-site POST blocked by CSRF guard
    const csrfRes = await ctrl.fetch(
      makeReq('/login', {
        method: 'POST',
        body: { password: PASSWORD },
        headers: { Origin: 'https://evil.example' },
      })
    );
    assert.equal(csrfRes.status, 403);

    // Wrong password -> 401, then rate limited after 10 failures
    for (let i = 0; i < 10; i++) {
      const bad = await ctrl.fetch(
        makeReq('/login', { method: 'POST', body: { password: 'wrong-password' }, headers: { 'cf-connecting-ip': '1.2.3.4' } })
      );
      assert.equal(bad.status, 401);
    }
    const limited = await ctrl.fetch(
      makeReq('/login', {
        method: 'POST',
        body: { password: PASSWORD },
        headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' },
      })
    );
    assert.equal(limited.status, 429);

    // Right password from another IP -> session cookie (HttpOnly; Secure; SameSite=Lax)
    const loginRes = await ctrl.fetch(
      makeReq('/login', {
        method: 'POST',
        body: { password: PASSWORD },
        headers: { 'cf-connecting-ip': '5.6.7.8', Origin: ORIGIN },
      })
    );
    assert.equal(loginRes.status, 200);
    const rawSetCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(rawSetCookie, /HttpOnly/i);
    assert.match(rawSetCookie, /Secure/i);
    assert.match(rawSetCookie, /SameSite=Lax/i);
    const cookie = extractCookie(loginRes);
    assert.ok(cookie);

    // Authenticated static asset serving
    const indexRes = await ctrl.fetch(makeReq('/', { cookie }));
    assert.equal(indexRes.status, 200);
    assert.match(await indexRes.text(), /<html/i);

    // Status declares honest capabilities
    const statusRes = await ctrl.fetch(makeReq('/api/status', { cookie }));
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.capabilities.plaidSetup, true);
    assert.equal(statusBody.capabilities.linkSessions, true);
    assert.equal(statusBody.capabilities.mcpSetup, true);
    assert.equal(statusBody.capabilities.realEstateSetup, true);
    assert.equal(statusBody.capabilities.password, false);
    assert.equal(statusBody.capabilities.backups, true);
    assert.equal(statusBody.capabilities.diagnostics, true);

    // Overview, accounts + CSV import
    assert.equal((await ctrl.fetch(makeReq('/api/overview', { cookie }))).status, 200);
    const acctRes = await ctrl.fetch(
      makeReq('/api/accounts', {
        method: 'POST',
        cookie,
        body: { name: 'Main Checking', kind: 'checking', balance: '1200.00' },
      })
    );
    assert.equal(acctRes.status, 201);
    const { id: fileAcctId } = await acctRes.json();
    const impRes = await ctrl.fetch(
      makeReq('/api/import/commit', {
        method: 'POST',
        cookie,
        body: {
          accountId: fileAcctId,
          filename: 'history.csv',
          content: 'Date,Description,Amount\n2026-12-01,Grocery Store,-75.50\n',
        },
      })
    );
    assert.equal(impRes.status, 200);
    assert.equal((await impRes.json()).added, 1);

    // Properties & Credit profile
    const propRes = await ctrl.fetch(
      makeReq('/api/properties', {
        method: 'POST',
        cookie,
        body: {
          name: 'Home',
          address_line1: '123 Oak St',
          city: 'Austin',
          state: 'TX',
          postal_code: '78701',
          property_type: 'single_family',
        },
      })
    );
    assert.equal(propRes.status, 201);
    const propId = (await propRes.json()).property.id;
    assert.equal((await ctrl.fetch(makeReq('/api/properties', { cookie }))).status, 200);

    const scoreRes = await ctrl.fetch(
      makeReq('/api/credit-profile/scores', {
        method: 'POST',
        cookie,
        body: { bureau: 'experian', model: 'fico_8', score: 782, as_of_date: '2026-12-10' },
      })
    );
    assert.equal(scoreRes.status, 201);
    const creditRes = await ctrl.fetch(makeReq('/api/credit-profile', { cookie }));
    assert.equal(creditRes.status, 200);
    assert.equal((await creditRes.json()).latest_score.score, 782);

    // Plaid setup wizard (sandbox -> production -> go-live)
    const sbKeyRes = await ctrl.fetch(
      makeReq('/api/setup/plaid/keys', {
        method: 'POST',
        cookie,
        body: { clientId: '64abcdef0123456789abcdef', secret: SB_SECRET, expect: 'sandbox' },
      })
    );
    assert.equal(sbKeyRes.status, 200);
    const sbKeyText = await sbKeyRes.text();
    assert.ok(!sbKeyText.includes(SB_SECRET), 'Sandbox secret leaked in response');

    const prodKeyRes = await ctrl.fetch(
      makeReq('/api/setup/plaid/keys', {
        method: 'POST',
        cookie,
        body: { secret: PROD_SECRET, expect: 'production' },
      })
    );
    assert.equal(prodKeyRes.status, 200);
    assert.ok(!(await prodKeyRes.text()).includes(PROD_SECRET), 'Prod secret leaked in response');

    const goLiveRes = await ctrl.fetch(
      makeReq('/api/setup/plaid/go-live', {
        method: 'POST',
        cookie,
        body: { plan: 'trial', backup: 'made', understoodLifetimeLimit: true },
      })
    );
    assert.equal(goLiveRes.status, 200);

    // Hosted Link session creation + completion + Cron scheduled sync
    const noAckRes = await ctrl.fetch(
      makeReq('/api/link/sessions', { method: 'POST', cookie, body: {} })
    );
    assert.equal(noAckRes.status, 409);
    assert.equal((await noAckRes.json()).code, 'SLOT_ACK_REQUIRED');

    const createLinkRes = await ctrl.fetch(
      makeReq('/api/link/sessions', { method: 'POST', cookie, body: { acknowledgedSlot: true } })
    );
    assert.equal(createLinkRes.status, 200);
    const linkData = await createLinkRes.json();
    assert.equal(linkData.url, 'https://hosted.plaid.com/link/prod-hosted-1');

    const completeRes = await ctrl.fetch(
      makeReq(`/api/link/sessions/${linkData.sessionId}/complete`, {
        method: 'POST',
        cookie,
        body: { publicToken: 'public-prod-1', attemptId: 'att-1' },
      })
    );
    assert.equal(completeRes.status, 200);
    assert.equal((await completeRes.json()).status, 'linked');
    assert.equal(syncCallCount, 1);

    // Scheduled Cron sync pulls incremental transaction tx-sync-2
    const cronRes = await ctrl.runScheduledSync();
    assert.equal(cronRes.ok, true);
    assert.equal(cronRes.skipped, false);
    assert.equal(syncCallCount, 2);
    const txRes = await ctrl.fetch(makeReq('/api/transactions', { cookie }));
    const txList = (await txRes.json()).transactions;
    assert.ok(txList.some((t) => t.description === 'Coffee Shop'));
    assert.ok(txList.some((t) => t.description === 'Bakery'));

    // RentCast BYOK + monthly cap 429
    const rcSave = await ctrl.fetch(
      makeReq('/api/setup/rentcast/key', { method: 'POST', cookie, body: { apiKey: RENTCAST_KEY } })
    );
    assert.equal(rcSave.status, 200);
    assert.ok(!(await rcSave.text()).includes(RENTCAST_KEY));

    const rcCap = await ctrl.fetch(
      makeReq('/api/setup/rentcast/settings', { method: 'POST', cookie, body: { monthlyCap: 1 } })
    );
    assert.equal(rcCap.status, 200);

    const rcRefresh1 = await ctrl.fetch(
      makeReq(`/api/properties/${propId}/refresh`, { method: 'POST', cookie, body: {} })
    );
    assert.equal(rcRefresh1.status, 200);
    const rcRefresh2 = await ctrl.fetch(
      makeReq(`/api/properties/${propId}/refresh`, { method: 'POST', cookie, body: {} })
    );
    assert.equal(rcRefresh2.status, 429);
    assert.equal((await rcRefresh2.json()).code, 'MONTHLY_QUOTA_REACHED');

    // Write-only secret non-leakage across read endpoints
    for (const ep of ['/api/setup/plaid', '/api/setup/rentcast', '/api/status', '/api/overview']) {
      const txt = await (await ctrl.fetch(makeReq(ep, { cookie }))).text();
      assert.ok(!txt.includes(SB_SECRET), `${ep} leaked sandbox secret`);
      assert.ok(!txt.includes(PROD_SECRET), `${ep} leaked prod secret`);
      assert.ok(!txt.includes(RENTCAST_KEY), `${ep} leaked rentcast key`);
    }

    // MCP /mcp disabled by default
    const mcpOff = await ctrl.fetch(
      makeReq('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
    );
    assert.equal(mcpOff.status, 403);

    // Enable MCP and mint named Bearer token
    const mcpOn = await ctrl.fetch(
      makeReq('/api/mcp/settings', { method: 'POST', cookie, body: { enabled: true } })
    );
    assert.equal(mcpOn.status, 200);

    const mcpNoAuth = await ctrl.fetch(
      makeReq('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
    );
    assert.equal(mcpNoAuth.status, 401);
    assert.match(mcpNoAuth.headers.get('www-authenticate') || '', /oauth-protected-resource/);

    const tokRes = await ctrl.fetch(
      makeReq('/api/mcp/tokens', { method: 'POST', cookie, body: { name: 'Claude Code Test' } })
    );
    assert.equal(tokRes.status, 201);
    const { token: mcpToken } = await tokRes.json();
    assert.ok(mcpToken.startsWith('pfd_mcp_'));

    // Token hash only, never raw token in /api/mcp/status
    const mcpStatusText = await (await ctrl.fetch(makeReq('/api/mcp/status', { cookie }))).text();
    assert.ok(!mcpStatusText.includes(mcpToken));

    const bearerHeaders = { Authorization: `Bearer ${mcpToken}` };
    const initReply = await (
      await ctrl.fetch(
        makeReq('/mcp', {
          method: 'POST',
          headers: bearerHeaders,
          body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        })
      )
    ).json();
    assert.equal(initReply.result.serverInfo.name, 'personal-finance-dashboard');

    const listReply = await (
      await ctrl.fetch(
        makeReq('/mcp', { method: 'POST', headers: bearerHeaders, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } })
      )
    ).json();
    assert.equal(listReply.result.tools.length, 23);
    for (const { name } of listReply.result.tools) {
      const { result } = await (
        await ctrl.fetch(
          makeReq('/mcp', {
            method: 'POST',
            headers: bearerHeaders,
            body: { jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: {} } },
          })
        )
      ).json();
      assert.ok(!result.isError, `${name} runs on the Durable Object database: ${JSON.stringify(result.content)}`);
    }

    const callReply = await (
      await ctrl.fetch(
        makeReq('/mcp', {
          method: 'POST',
          headers: bearerHeaders,
          body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'credit_profile', arguments: {} } },
        })
      )
    ).json();
    assert.equal(callReply.result.structuredContent.latest_score.score, 782);

    const resRead = await (
      await ctrl.fetch(
        makeReq('/mcp', {
          method: 'POST',
          headers: bearerHeaders,
          body: {
            jsonrpc: '2.0',
            id: 4,
            method: 'resources/read',
            params: { uri: 'ui://personal-finance/dashboard.html' },
          },
        })
      )
    ).json();
    assert.match(resRead.result.contents[0].text, /MCP UI/);

    // OAuth 2.1 metadata + register + authorize + CSRF check + approve + PKCE S256 token + /mcp call
    const metaRes = await ctrl.fetch(makeReq('/.well-known/oauth-authorization-server'));
    assert.equal(metaRes.status, 200);
    assert.equal((await metaRes.json()).issuer, ORIGIN);

    const regRes = await ctrl.fetch(
      makeReq('/register', {
        method: 'POST',
        body: { client_name: 'Claude Test', redirect_uris: ['https://claude.ai/api/mcp/callback'] },
      })
    );
    assert.equal(regRes.status, 201);
    const { client_id: clientId } = await regRes.json();

    const verifier = 'test-pkce-verifier-1234567890-abcdef';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authRes = await ctrl.fetch(
      makeReq(
        `/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`
      )
    );
    assert.equal(authRes.status, 200);
    const authHtml = await authRes.text();
    const requestId = /name="request_id"\s+value="([^"]+)"/.exec(authHtml)?.[1];
    assert.ok(requestId);

    const badCsrfApprove = await ctrl.fetch(
      makeReq('/authorize/approve', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
        body: new URLSearchParams({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }).toString(),
      })
    );
    assert.equal(badCsrfApprove.status, 403);

    const approveRes = await ctrl.fetch(
      makeReq('/authorize/approve', {
        method: 'POST',
        headers: { Origin: ORIGIN },
        body: new URLSearchParams({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }).toString(),
      })
    );
    assert.equal(approveRes.status, 302);
    const callbackUrl = new URL(approveRes.headers.get('location'));
    const code = callbackUrl.searchParams.get('code');
    assert.ok(code);
    assert.equal(callbackUrl.searchParams.get('state'), 'xyz');

    const tokenRes = await ctrl.fetch(
      makeReq('/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: clientId,
          redirect_uri: 'https://claude.ai/api/mcp/callback',
        }).toString(),
      })
    );
    assert.equal(tokenRes.status, 200);
    const { access_token: oauthAccess } = await tokenRes.json();
    assert.ok(oauthAccess);

    const oauthMcpRes = await (
      await ctrl.fetch(
        makeReq('/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${oauthAccess}` },
          body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_properties', arguments: {} } },
        })
      )
    ).json();
    assert.equal(oauthMcpRes.result.structuredContent.properties.length, 1);

    storage.raw.close();
  } finally {
    cleanup();
  }
});

test('Cloudflare sample data: its own object and storage, behind the same sign-in, real data untouched', async () => {
  const { createDashboardController, createSampleController, cleanup } = await loadBundledControllerFactory();
  try {
    const migrations = loadMigrations();
    const real = createFakeDoStorage();
    const sample = createFakeDoStorage();
    const seen = [];
    const sampleController = createSampleController({ storage: sample, blockConcurrencyWhile: (fn) => fn() }, { migrations });
    const ctrl = createDashboardController(
      { storage: real },
      {
        ASSETS: createFakeAssets(),
        APP_PASSWORD: PASSWORD,
        DASHBOARD_DO: {
          idFromName: (name) => name,
          get: (name) => ({
            fetch(request) {
              assert.equal(name, 'sample-data');
              seen.push(request);
              return sampleController.fetch(request);
            },
          }),
        },
      },
      { migrations, fetchImpl: async () => new Response('{}') }
    );
    const mark = { 'X-Sample-Data': '1' };

    assert.equal((await ctrl.fetch(makeReq('/api/accounts', { headers: mark }))).status, 401);
    assert.equal((await ctrl.fetch(makeReq('/api/sample-data/start', { method: 'POST', body: {} }))).status, 401);
    assert.equal(seen.length, 0, 'nothing reaches the sample before signing in');

    const login = await ctrl.fetch(makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } }));
    const cookie = extractCookie(login);
    const call = (url, opts = {}) => ctrl.fetch(makeReq(url, { cookie, ...opts, headers: { Origin: ORIGIN, ...opts.headers } }));

    assert.equal((await call('/api/sample-data/start', { method: 'POST', body: {} })).status, 200);
    assert.ok((await (await call('/api/accounts', { headers: mark })).json()).accounts.length > 3);
    const made = await call('/api/accounts', { method: 'POST', body: { name: 'Pretend', kind: 'checking' }, headers: mark });
    assert.equal(made.status, 201);
    const preview = await call('/api/import/preview', {
      method: 'POST',
      body: { filename: 'a.csv', content: 'Date,Description,Amount\n12/02/2026,SHOP,-18.40\n' },
      headers: mark,
    });
    assert.equal((await preview.json()).rows_in_file, 1);

    assert.equal(real.raw.prepare('SELECT COUNT(*) FROM accounts').pluck().get(), 0);
    assert.deepEqual((await (await call('/api/accounts')).json()).accounts, []);
    assert.ok(seen.every((request) => !request.headers.has('cookie')), 'the session cookie stays with the real dashboard');

    assert.equal((await call('/api/sample-data/start', { method: 'POST', body: {} })).status, 200);
    assert.equal(sample.raw.prepare("SELECT COUNT(*) FROM accounts WHERE name = 'Pretend'").pluck().get(), 0, 'each visit starts over');
  } finally {
    cleanup();
  }
});

test('cf:build produces clean Workers ESM bundle with zero Node-only fs/better-sqlite3/express/plaid imports', () => {
  execFileSync('node', [path.join(ROOT, 'cloudflare/build.mjs')], { cwd: ROOT, stdio: 'pipe' });
  const bundlePath = path.join(ROOT, 'cloudflare/dist/worker.js');
  assert.ok(fs.existsSync(bundlePath));
  const code = fs.readFileSync(bundlePath, 'utf8');

  assert.match(code, /export\s*\{[\s\S]*FinanceDashboardDO/);
  assert.match(code, /as\s+default\b/);

  const imports = [...code.matchAll(/^\s*import\s+[\s\S]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(imports.includes('cloudflare:workers'));
  for (const mod of imports) {
    assert.ok(
      mod === 'cloudflare:workers' || mod.startsWith('node:'),
      `Unexpected external import in Worker bundle: ${mod}`
    );
    assert.ok(mod !== 'node:fs' && mod !== 'fs', `Forbidden fs import in Worker bundle: ${mod}`);
    assert.ok(mod !== 'better-sqlite3', 'Forbidden better-sqlite3 import in Worker bundle');
    assert.ok(mod !== 'express', 'Forbidden express import in Worker bundle');
    assert.ok(mod !== 'plaid', 'Forbidden plaid import in Worker bundle');
  }

  const wranglerRaw = fs.readFileSync(path.join(ROOT, 'wrangler.jsonc'), 'utf8');
  const wranglerCfg = JSON.parse(wranglerRaw.replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(wranglerCfg.assets?.run_worker_first, true);
  assert.equal(wranglerCfg.assets?.html_handling, 'none');
  assert.ok(
    Array.isArray(wranglerCfg.migrations) &&
      wranglerCfg.migrations.some((m) => Array.isArray(m.new_sqlite_classes) && m.new_sqlite_classes.includes('FinanceDashboardDO')),
    'Expected SQLite Durable Object migration for FinanceDashboardDO'
  );
  assert.ok(
    Array.isArray(wranglerCfg.previews?.durable_objects?.bindings) &&
      wranglerCfg.previews.durable_objects.bindings.some(
        (b) => b.name === 'DASHBOARD_DO' && b.class_name === 'FinanceDashboardDO'
      ),
    'Expected previews.durable_objects.bindings for DASHBOARD_DO -> FinanceDashboardDO'
  );
  assert.equal(
    wranglerCfg.triggers?.crons?.length ?? 0,
    0,
    'Worker must use Durable Object Alarms instead of account-limited Cron Triggers'
  );
  assert.match(code, /\basync\s+alarm\s*\(/, 'Expected FinanceDashboardDO.alarm() handler in Worker bundle');
  assert.ok(!/\b_cf_settings\b/.test(code), 'Bundle must not use Cloudflare-reserved _cf_ table prefix');
});

test('bidirectional portable backup migration (Node <-> Cloudflare Workers) + CLI export preserves all 16 tables & security boundaries', { timeout: 45_000 }, async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-cf-migrate-'));
  let runtime = null;
  let localDb = null;
  let storage = null;
  t.after(async () => {
    try {
      await runtime?.stop();
    } catch {
      // Ignore stop errors during teardown.
    }
    try {
      localDb?.close();
    } catch {
      // Already closed.
    }
    try {
      storage?.raw?.close();
    } catch {
      // Already closed.
    }
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const localDbPath = path.join(dir, 'finance-production.db');
  localDb = openDatabase(localDbPath);
  const fpLocal = 'aabbccddeeff';
  const pass = 'migration-roundtrip-pass-2026';

  // Ensure ui_settings table exists
  localDb.exec(`CREATE TABLE IF NOT EXISTS ui_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  localDb.exec(`CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  localDb.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
    client_id  TEXT NOT NULL,
    scopes     TEXT NOT NULL DEFAULT '',
    resource   TEXT,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // Seed all 16 portable tables + transient auth/session rows that MUST be stripped.
  const connId = Number(
    localDb
      .prepare(
        `INSERT INTO connections
          (provider, environment, provider_item_id, access_token, institution_id, institution_name,
           status, sync_cursor, last_synced_at, liabilities_status, liabilities_error, liabilities_updated_at, plaid_client)
         VALUES ('plaid', 'production', 'item_local_1', 'access-prod-LOCAL-SECRET-1', 'ins_1', 'First Local Bank',
                 'active', 'cursor-local-xyz', '2026-12-15 10:00:00', 'ok', NULL, '2026-12-15 10:00:00', ?)`
      )
      .run(fpLocal).lastInsertRowid
  );
  const chkId = Number(
    localDb
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, official_name, mask, type, subtype, kind, nickname)
         VALUES (?, 'acct_chk_1', 'Checking', 'Premier Checking', '1111', 'depository', 'checking', 'asset', 'Daily Spend')`
      )
      .run(connId).lastInsertRowid
  );
  const cardId = Number(
    localDb
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, mask, type, subtype, kind, nickname)
         VALUES (?, 'acct_cc_1', 'Travel Card', '4242', 'credit', 'credit card', 'liability', 'Points Card')`
      )
      .run(connId).lastInsertRowid
  );
  const mortgageId = Number(
    localDb
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, mask, type, subtype, kind)
         VALUES (?, 'acct_mtg_1', 'Home Mortgage', '8888', 'loan', 'mortgage', 'liability')`
      )
      .run(connId).lastInsertRowid
  );
  const propAcctId = Number(
    localDb
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind, manual_institution)
         VALUES (NULL, NULL, 'Primary Residence', 'other', 'real estate', 'asset', 'Manual')`
      )
      .run().lastInsertRowid
  );
  localDb
    .prepare(
      `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, credit_limit_cents, currency)
       VALUES (?, '2026-12-15', 525000, 500000, NULL, 'USD'),
              (?, '2026-12-15', 120000, NULL, 1500000, 'USD'),
              (?, '2026-12-15', 32000000, NULL, NULL, 'USD'),
              (?, '2026-12-15', 55000000, NULL, NULL, 'USD')`
    )
    .run(chkId, cardId, mortgageId, propAcctId);
  localDb
    .prepare(
      `INSERT INTO credit_card_details
        (account_id, purchase_apr, aprs_json, last_statement_balance_cents, last_statement_issue_date,
         minimum_payment_cents, next_payment_due_date, last_payment_amount_cents, last_payment_date, is_overdue, statement_interest_cents)
       VALUES (?, 24.99, '[{"apr_type":"purchase_apr","apr_percentage":24.99}]', 110000, '2026-12-01',
               3500, '2026-12-28', 110000, '2026-11-25', 0, 0)`
    )
    .run(cardId);
  const batchId = Number(
    localDb
      .prepare(
        `INSERT INTO import_batches (filename, file_sha256, format, account_id, rows_in_file, added, first_date, last_date)
         VALUES ('oct.csv', 'sha256-oct', 'chase_csv', ?, 1, 1, '2026-10-01', '2026-10-01')`
      )
      .run(chkId).lastInsertRowid
  );
  localDb
    .prepare(
      `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary, import_batch_id)
       VALUES (?, 'import', 'imp_1', '2026-10-01', -1234, 'Coffee Shop', 'FOOD_AND_DRINK', ?),
              (?, 'plaid', 'plaid_tx_1', '2026-12-14', 250000, 'Payroll', 'INCOME', NULL)`
    )
    .run(chkId, batchId, chkId);
  localDb
    .prepare(
      `INSERT INTO sync_runs (connection_id, status, added, modified, removed)
       VALUES (?, 'ok', 1, 0, 0)`
    )
    .run(connId);
  const grpId = Number(
    localDb.prepare("INSERT INTO account_groups (name) VALUES ('Household')").run().lastInsertRowid
  );
  localDb.prepare('INSERT INTO account_group_members (group_id, account_id) VALUES (?, ?)').run(grpId, chkId);
  localDb.prepare('INSERT INTO account_group_members (group_id, account_id) VALUES (?, ?)').run(grpId, cardId);
  const entryId = Number(
    localDb
      .prepare(
        `INSERT INTO manual_entries (entry_type, date, amount_cents, counterparty, description, category, notes)
         VALUES ('loan', '2026-11-01', 100000, 'Sam', 'Car repair', 'TRANSPORTATION', 'Zero interest')`
      )
      .run().lastInsertRowid
  );
  localDb
    .prepare(
      `INSERT INTO manual_entry_repayments (entry_id, date, amount_cents, notes)
       VALUES (?, '2026-12-01', 25000, 'First payment')`
    )
    .run(entryId);
  localDb
    .prepare(`INSERT INTO ui_settings (key, value_json) VALUES ('experience_mode', '"advanced"')`)
    .run();
  localDb
    .prepare(
      `INSERT INTO property_profiles
        (account_id, address_line1, city, state, postal_code, property_type, beds, baths, sqft, year_built,
         purchase_price_cents, purchase_date, linked_mortgage_account_id, estimate_strategy, avm_auto_refresh)
       VALUES (?, '742 Evergreen Ter', 'Springfield', 'IL', '62704', 'single_family', 4, 2.5, 2200, 1995,
               42000000, '2020-05-01', ?, 'blended_median', 1)`
    )
    .run(propAcctId, mortgageId);
  localDb
    .prepare(
      `INSERT INTO property_valuations (account_id, source, value_cents, low_cents, high_cents, as_of_date, notes)
       VALUES (?, 'appraisal', 55000000, 53000000, 57000000, '2026-12-01', 'Annual refi check')`
    )
    .run(propAcctId);
  localDb
    .prepare(
      `INSERT INTO credit_scores (as_of_date, score, bureau, model, source, notes)
       VALUES ('2026-12-10', 791, 'experian', 'fico_8', 'bank app', 'Clean report')`
    )
    .run();
  localDb
    .prepare(
      `INSERT INTO credit_factors (as_of_date, bureau, on_time_payment_pct, oldest_account_months, average_account_months, hard_inquiries_2y, derogatory_marks)
       VALUES ('2026-12-10', 'experian', 100, 144, 72, 1, 0)`
    )
    .run();
  // Transient rows that MUST NEVER enter the backup
  localDb
    .prepare("INSERT INTO web_sessions (token_hash, expires_at) VALUES ('local-session-SHOULD-NOT-LEAK', 9999999999)")
    .run();
  localDb
    .prepare(
      "INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, expires_at) VALUES ('local-oauth-SHOULD-NOT-LEAK', 'access', 'cli_old', 9999999999)"
    )
    .run();

  // 1. Export portable backup via src/services/backups.js
  const localSvc = createBackupsService({
    getActiveDbInfo: () => ({ db: localDb, databasePath: localDbPath, mode: 'real' }),
    getCurrentVersion: () => PKG_VERSION,
    executeRestore: async () => ({ mode: 'real' }),
  });
  const svcExport = await localSvc.download({}, { format: 'portable', passphrase: pass });
  assert.equal(svcExport.encrypted, true);
  assert.equal(svcExport.format, 'portable');
  assert.match(svcExport.filename, /^finance-backup-portable-.*\.pfdbak$/);
  const decryptedCheck = await decryptBackupEnvelope(svcExport.bytes, pass);
  assert.equal(decryptedCheck.kind, 'portable');
  assert.ok(!JSON.stringify(decryptedCheck.snapshot).includes('local-session-SHOULD-NOT-LEAK'));
  assert.ok(!JSON.stringify(decryptedCheck.snapshot).includes('local-oauth-SHOULD-NOT-LEAK'));

  // 2. Also export via CLI `src/cli/export-portable-backup.js` end-to-end
  const cliOutPath = path.join(dir, 'cli-export.pfdbak');
  const passFile = path.join(dir, 'pass.txt');
  fs.writeFileSync(passFile, pass, { mode: 0o600 });
  const cliStdout = execFileSync(
    'node',
    [path.join(ROOT, 'src/cli/export-portable-backup.js'), '--db', localDbPath, '--out', cliOutPath, '--passphrase-file', passFile],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.ok(!cliStdout.includes(pass), 'CLI output must never contain passphrase');
  assert.ok(!cliStdout.includes('access-prod-LOCAL-SECRET-1'), 'CLI output must never contain access_token');
  assert.match(cliStdout, /Connections: 1/);
  assert.match(cliStdout, /Accounts: 4/);
  assert.match(cliStdout, /Transactions: 2/);
  assert.match(cliStdout, /Properties: 1/);
  assert.match(cliStdout, /Credit scores: 1/);
  const cliPortableBytes = fs.readFileSync(cliOutPath);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cliOutPath).mode & 0o777, 0o600);
  }

  // Also create a v1 SQLite backup to verify Cloudflare rejects it cleanly.
  const v1SqliteBytes = await encryptBackupBuffer(fs.readFileSync(localDbPath), pass, {
    appVersion: PKG_VERSION,
    mode: 'real',
  });
  localDb.close();

  // 3. Spin up fresh FinanceDashboardDO with mutable clock, cf_settings config, session cookie, AND an extra live connection
  let nowMs = Date.parse('2026-12-20T18:00:00Z');
  storage = createFakeDoStorage();
  const ctrl = createDashboardController(
    { storage },
    { ASSETS: createFakeAssets(), APP_PASSWORD: PASSWORD },
    { migrations: loadMigrations(), fetchImpl: async () => new Response('{}'), now: () => nowMs }
  );
  ctrl.store.update((s) => {
    s.plaid.clientId = '64cfsettingsclientid1234';
    s.plaid.secrets.production = 'cf-prod-secret-KEEP-INTACT';
    s.plaid.verifiedAt.production = '2026-12-19T00:00:00.000Z';
    s.plaid.plan = 'trial';
    s.plaid.liveSince = '2026-12-19T00:00:00.000Z';
    s.rentcast.apiKey = 'cf-rentcast-key-KEEP-INTACT';
    s.rentcast.verifiedAt = '2026-12-19T00:00:00.000Z';
  });

  // Extra live connection on Cloudflare (must be preserved with sync_cursor = NULL)
  ctrl.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, sync_cursor, last_synced_at, plaid_client)
       VALUES ('plaid', 'production', 'item_cf_live', 'access-prod-CF-LIVE', 'Cloudflare Live Bank', 'cf-cursor-old', '2026-12-20 12:00:00', 'cf_fp_999')`
    )
    .run();

  const loginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  assert.equal(loginRes.status, 200);
  const cfCookie = extractCookie(loginRes);
  assert.ok(cfCookie);

  // GET /api/backups -> canBackup: true, portableOnly: true
  const listRes = await ctrl.fetch(makeReq('/api/backups', { cookie: cfCookie }));
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.canBackup, true);
  assert.equal(listBody.portableOnly, true);
  assert.equal(listBody.supportsPortable, true);

  // Reject v1 SQLite backup on Cloudflare with 400 PORTABLE_FORMAT_REQUIRED
  const v1Reject = await ctrl.fetch(
    makeReq('/api/backups/inspect', {
      method: 'POST',
      cookie: cfCookie,
      body: { dataBase64: v1SqliteBytes.toString('base64'), passphrase: pass },
    })
  );
  assert.equal(v1Reject.status, 400);
  assert.equal((await v1Reject.json()).code, 'PORTABLE_FORMAT_REQUIRED');

  // Inspect CLI-exported portable backup -> exact counts & preservedConnectionsCount === 1
  const inspectRes = await ctrl.fetch(
    makeReq('/api/backups/inspect', {
      method: 'POST',
      cookie: cfCookie,
      body: { dataBase64: cliPortableBytes.toString('base64'), passphrase: pass },
    })
  );
  assert.equal(inspectRes.status, 200);
  const { preview } = await inspectRes.json();
  assert.equal(preview.portable, true);
  assert.equal(preview.accountsCount, 4);
  assert.equal(preview.transactionsCount, 2);
  assert.equal(preview.connectionsCount, 1);
  assert.equal(preview.manualEntriesCount, 1);
  assert.equal(preview.propertiesCount, 1);
  assert.equal(preview.creditScoresCount, 1);
  assert.equal(preview.preservedConnectionsCount, 1);
  assert.deepEqual(preview.preservedConnectionNames, ['Cloudflare Live Bank']);

  // D9 step-up: sign-in > 15 min old -> 403 REAUTH_REQUIRED on restore and download
  nowMs += 16 * 60 * 1000;
  const staleRestore = await ctrl.fetch(
    makeReq('/api/backups/restore', {
      method: 'POST',
      cookie: cfCookie,
      body: { dataBase64: cliPortableBytes.toString('base64'), passphrase: pass, confirm: true },
    })
  );
  assert.equal(staleRestore.status, 403);
  assert.equal((await staleRestore.json()).code, 'REAUTH_REQUIRED');

  const staleDl = await ctrl.fetch(
    makeReq('/api/backups/download', {
      method: 'POST',
      cookie: cfCookie,
      body: { passphrase: pass },
    })
  );
  assert.equal(staleDl.status, 403);
  assert.equal((await staleDl.json()).code, 'REAUTH_REQUIRED');

  // Fresh re-auth
  const reLoginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  assert.equal(reLoginRes.status, 200);
  const freshCookie = extractCookie(reLoginRes);

  // LINK_IN_PROGRESS guard blocks restore while a new production link session is pending
  ctrl.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, status, expires_at)
       VALUES ('ls_guard_1', 'production', 'new', 'pending', ?)`
    )
    .run(new Date(nowMs + 10 * 60 * 1000).toISOString());
  const blockedByLink = await ctrl.fetch(
    makeReq('/api/backups/restore', {
      method: 'POST',
      cookie: freshCookie,
      body: { dataBase64: cliPortableBytes.toString('base64'), passphrase: pass, confirm: true },
    })
  );
  assert.equal(blockedByLink.status, 409);
  assert.equal((await blockedByLink.json()).code, 'LINK_IN_PROGRESS');
  ctrl.db.prepare("DELETE FROM link_sessions WHERE id = 'ls_guard_1'").run();

  // Restore succeeds!
  const restoreRes = await ctrl.fetch(
    makeReq('/api/backups/restore', {
      method: 'POST',
      cookie: freshCookie,
      body: { dataBase64: cliPortableBytes.toString('base64'), passphrase: pass, confirm: true },
    })
  );
  assert.equal(restoreRes.status, 200);
  const restoreBody = await restoreRes.json();
  assert.equal(restoreBody.ok, true);
  assert.equal(restoreBody.safetyBackupFilename, null);
  assert.equal(restoreBody.restored.accountsCount, 4);
  assert.equal(restoreBody.restored.transactionsCount, 2);
  assert.equal(restoreBody.restored.connectionsCount, 2);
  assert.equal(restoreBody.restored.preservedConnectionsCount, 1);

  // Verify ALL 16 portable tables restored accurately
  const restoredLocalConn = ctrl.db
    .prepare("SELECT * FROM connections WHERE provider_item_id = 'item_local_1'")
    .get();
  assert.equal(restoredLocalConn.access_token, 'access-prod-LOCAL-SECRET-1');
  assert.equal(restoredLocalConn.sync_cursor, 'cursor-local-xyz');
  assert.equal(restoredLocalConn.plaid_client, fpLocal);
  assert.equal(restoredLocalConn.liabilities_status, 'ok');

  const preservedCfConn = ctrl.db
    .prepare("SELECT * FROM connections WHERE provider_item_id = 'item_cf_live'")
    .get();
  assert.equal(preservedCfConn.access_token, 'access-prod-CF-LIVE');
  assert.equal(preservedCfConn.sync_cursor, null, 'preserved live connection sync_cursor must reset to NULL');
  assert.equal(preservedCfConn.last_synced_at, null);

  assert.equal(ctrl.db.prepare("SELECT nickname FROM accounts WHERE mask = '1111'").pluck().get(), 'Daily Spend');
  assert.equal(ctrl.db.prepare('SELECT COUNT(*) FROM balance_snapshots').pluck().get(), 4);
  assert.equal(ctrl.db.prepare('SELECT purchase_apr FROM credit_card_details').pluck().get(), 24.99);
  assert.equal(ctrl.db.prepare('SELECT COUNT(*) FROM import_batches').pluck().get(), 1);
  assert.equal(
    ctrl.db.prepare("SELECT import_batch_id IS NOT NULL FROM transactions WHERE provider_transaction_id = 'imp_1'").pluck().get(),
    1
  );
  assert.equal(ctrl.db.prepare('SELECT COUNT(*) FROM sync_runs').pluck().get(), 1);
  assert.equal(ctrl.db.prepare('SELECT name FROM account_groups').pluck().get(), 'Household');
  assert.equal(ctrl.db.prepare('SELECT COUNT(*) FROM account_group_members').pluck().get(), 2);
  assert.equal(ctrl.db.prepare('SELECT counterparty FROM manual_entries').pluck().get(), 'Sam');
  assert.equal(ctrl.db.prepare('SELECT amount_cents FROM manual_entry_repayments').pluck().get(), 25000);
  assert.equal(
    ctrl.db.prepare("SELECT value_json FROM ui_settings WHERE key = 'experience_mode'").pluck().get(),
    '"advanced"'
  );
  const propRow = ctrl.db.prepare('SELECT * FROM property_profiles').get();
  assert.equal(propRow.address_line1, '742 Evergreen Ter');
  assert.equal(propRow.linked_mortgage_account_id, mortgageId);
  assert.equal(ctrl.db.prepare('SELECT value_cents FROM property_valuations').pluck().get(), 55000000);
  assert.equal(ctrl.db.prepare('SELECT score FROM credit_scores').pluck().get(), 791);
  assert.equal(ctrl.db.prepare('SELECT oldest_account_months FROM credit_factors').pluck().get(), 144);

  // Security boundaries: session cookie still works, cf_settings untouched, productionConnections counter updated
  assert.equal((await ctrl.fetch(makeReq('/api/overview', { cookie: freshCookie }))).status, 200);
  const cfSettingsAfter = ctrl.store.read();
  assert.equal(cfSettingsAfter.plaid.secrets.production, 'cf-prod-secret-KEEP-INTACT');
  assert.equal(cfSettingsAfter.rentcast.apiKey, 'cf-rentcast-key-KEEP-INTACT');
  assert.ok((cfSettingsAfter.counters.productionConnections[fpLocal] ?? 0) >= 1);
  assert.ok((cfSettingsAfter.counters.productionConnections.cf_fp_999 ?? 0) >= 1);

  // Verify transient local session/token rows were NOT imported into Cloudflare
  assert.equal(
    ctrl.db.prepare("SELECT COUNT(*) FROM web_sessions WHERE token_hash = 'local-session-SHOULD-NOT-LEAK'").pluck().get(),
    0
  );
  assert.equal(
    ctrl.db.prepare("SELECT COUNT(*) FROM mcp_oauth_tokens WHERE token_hash = 'local-oauth-SHOULD-NOT-LEAK'").pluck().get(),
    0
  );

  // 4. Reverse round-trip: download portable encrypted backup FROM Cloudflare -> restore into local Node createRuntime
  const cfUnenc = await ctrl.fetch(
    makeReq('/api/backups/download', {
      method: 'POST',
      cookie: freshCookie,
      body: { unencrypted: true, acknowledgedWarning: true },
    })
  );
  assert.equal(cfUnenc.status, 400);
  assert.equal((await cfUnenc.json()).code, 'PORTABLE_MUST_BE_ENCRYPTED');

  const cfDlRes = await ctrl.fetch(
    makeReq('/api/backups/download', {
      method: 'POST',
      cookie: freshCookie,
      body: { passphrase: pass },
    })
  );
  assert.equal(cfDlRes.status, 200);
  assert.equal(cfDlRes.headers.get('x-backup-encrypted'), 'true');
  const cfBackupBytes = Buffer.from(await cfDlRes.arrayBuffer());
  assert.equal(cfBackupBytes.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC), true);

  const nodeDir = path.join(dir, 'node-reverse');
  fs.mkdirSync(nodeDir, { recursive: true });
  const nodeStore = createSettingsStore(nodeDir);
  nodeStore.update((s) => ({
    ...s,
    mode: 'real',
    plaid: {
      ...s.plaid,
      clientId: '64reverseclient012345678',
      secrets: { sandbox: null, production: 'reverse-prod-secret' },
      verifiedAt: { sandbox: null, production: '2026-12-01T00:00:00.000Z' },
      plan: 'trial',
      liveSince: '2026-12-01T00:00:00.000Z',
    },
  }));
  runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: nodeDir,
    plaidFactory: (c) => ({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  await runtime.start();
  const nodeBase = `http://127.0.0.1:${runtime.addresses().main.port}`;

  const nodeInsp = await fetch(`${nodeBase}/api/backups/inspect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataBase64: cfBackupBytes.toString('base64'), passphrase: pass }),
  });
  assert.equal(nodeInsp.status, 200);
  const nodePreview = (await nodeInsp.json()).preview;
  assert.equal(nodePreview.portable, true);
  assert.equal(nodePreview.connectionsCount, 2);
  assert.equal(nodePreview.accountsCount, 4);
  assert.equal(nodePreview.transactionsCount, 2);

  const nodeRest = await fetch(`${nodeBase}/api/backups/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataBase64: cfBackupBytes.toString('base64'), passphrase: pass, confirm: true }),
  });
  assert.equal(nodeRest.status, 200);
  const nodeRestBody = await nodeRest.json();
  assert.ok(nodeRestBody.safetyBackupFilename, 'Reverse Node restore must create a safety backup');

  // Verify reverse parity for every single portable table count
  for (const spec of PORTABLE_TABLES) {
    const cfCnt = ctrl.db.prepare(`SELECT COUNT(*) FROM "${spec.name}"`).pluck().get();
    const nodeCnt = runtime.current.db.prepare(`SELECT COUNT(*) FROM "${spec.name}"`).pluck().get();
    assert.equal(nodeCnt, cfCnt, `Row count mismatch after reverse restore for table ${spec.name}`);
  }
});

test('Cloudflare: SimpleFIN connects without Plaid and updates on the schedule', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  t.after(() => cleanup());
  const fake = createFakeSimpleFin({ accounts: [feedAccount('A1', 'Checking (1234)', '50.00', [feedTxn('t1', '2026-12-18', '-4.20', 'KIOSK')])] });
  let nowMs = Date.parse('2026-12-20T18:00:00Z');
  const storage = createFakeDoStorage();
  t.after(() => storage.raw.close());
  const ctrl = createDashboardController(
    { storage },
    { ASSETS: createFakeAssets(), APP_PASSWORD: PASSWORD },
    { migrations: loadMigrations(), fetchImpl: fake.fetchImpl, now: () => nowMs }
  );
  const login = await ctrl.fetch(makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { 'cf-connecting-ip': '5.6.7.8', Origin: ORIGIN } }));
  const cookie = extractCookie(login);
  const post = async (path, body) => (await ctrl.fetch(makeReq(path, { method: 'POST', cookie, body }))).json();
  const view = await post('/api/setup/simplefin/connect', { token: SETUP_TOKEN });
  assert.equal(view.accounts?.length, 1, JSON.stringify(view));
  assert.ok(!JSON.stringify(view).includes(FEED_SECRET));
  const done = await post('/api/setup/simplefin/accounts', { accounts: [{ id: view.accounts[0].id, choice: 'new', kind: 'checking' }] });
  assert.equal(done.result.added, 1);

  fake.accounts[0].transactions.push(feedTxn('t2', '2026-12-21', '-1.00', 'PARKING'));
  nowMs += 24 * 3_600_000;
  await ctrl.alarm();
  assert.equal(ctrl.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 2);
  const connections = await (await ctrl.fetch(makeReq('/api/status', { cookie }))).text();
  assert.ok(!connections.includes(FEED_SECRET));
});

test('Cloudflare diagnostics endpoints report Workers metadata and leak zero secrets or PII', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  t.after(() => cleanup());

  const storage = createFakeDoStorage();
  const CANARY_PLAID_SECRET = 'CANARY-PLAID-SECRET-9911';
  const CANARY_RENTCAST_KEY = 'CANARY-RENTCAST-KEY-8822';
  const CANARY_ACCESS_TOKEN = 'access-prod-CANARY-TOKEN-7733';
  const CANARY_BANK_NAME = 'Secret Private Bank LLC';

  const ctrl = createDashboardController(
    { storage },
    { ASSETS: createFakeAssets(), APP_PASSWORD: PASSWORD },
    { migrations: loadMigrations(), fetchImpl: async () => new Response('{}'), now: () => Date.parse('2026-12-20T18:00:00Z') }
  );
  ctrl.store.update((s) => {
    s.plaid.clientId = '64diagclient0123456789ab';
    s.plaid.secrets.production = CANARY_PLAID_SECRET;
    s.plaid.verifiedAt.production = '2026-12-19T00:00:00.000Z';
    s.plaid.plan = 'trial';
    s.plaid.liveSince = '2026-12-19T00:00:00.000Z';
    s.rentcast.apiKey = CANARY_RENTCAST_KEY;
    s.mcp.enabled = true;
  });
  const cId = Number(
    ctrl.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code)
         VALUES ('plaid', 'production', 'item_diag_1', ?, ?, 'needs_reauth', 'ITEM_LOGIN_REQUIRED')`
      )
      .run(CANARY_ACCESS_TOKEN, CANARY_BANK_NAME).lastInsertRowid
  );
  ctrl.db
    .prepare(
      `INSERT INTO sync_runs (connection_id, status, finished_at, error_code, error_message)
       VALUES (?, 'error', '2026-12-20 17:30:00', 'ITEM_LOGIN_REQUIRED', 'Bank said secret message')`
    )
    .run(cId);

  const loginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  const diagRes = await ctrl.fetch(makeReq('/api/diagnostics', { cookie }));
  assert.equal(diagRes.status, 200);
  assert.equal(diagRes.headers.get('cache-control'), 'no-store');
  const diagText = await diagRes.text();
  const diag = JSON.parse(diagText);
  assert.equal(diag.runtime.cloudHost, 'Cloudflare Workers');
  assert.equal(diag.runtime.platform, 'Cloudflare Workers');
  assert.equal(diag.database.locationKind, 'cloudflare_do');
  assert.equal(diag.database.readable, true);
  assert.equal(diag.connections.total, 1);
  assert.equal(diag.connections.needsReauth, 1);
  assert.equal(diag.sync.lastErrorCode, 'ITEM_LOGIN_REQUIRED');
  assert.equal(diag.mcpEnabled, true);
  assert.equal(diag.keys.realBanksActive, true);

  const bundleRes = await ctrl.fetch(makeReq('/api/diagnostics/bundle.txt', { cookie }));
  assert.equal(bundleRes.status, 200);
  assert.equal(bundleRes.headers.get('cache-control'), 'no-store');
  const bundleText = await bundleRes.text();
  assert.match(bundleText, /Cloudflare Workers/);
  assert.match(bundleText, /Cloudflare Durable Object \(embedded SQLite\)/);

  const canaries = [
    PASSWORD,
    CANARY_PLAID_SECRET,
    CANARY_RENTCAST_KEY,
    CANARY_ACCESS_TOKEN,
    CANARY_BANK_NAME,
    'Bank said secret message',
    cookie,
  ];
  for (const canary of canaries) {
    assert.ok(!diagText.includes(canary), `Canary leaked in /api/diagnostics: ${canary}`);
    assert.ok(!bundleText.includes(canary), `Canary leaked in /api/diagnostics/bundle.txt: ${canary}`);
  }
});

test('Cloudflare Free-plan clientEncrypt download -> WebCrypto encrypt/decrypt -> portableGzipBase64 inspect & restore round-trip', { timeout: 30_000 }, async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  t.after(() => cleanup());

  let nowMs = Date.parse('2026-12-20T18:00:00Z');
  const storage = createFakeDoStorage();
  const ctrl = createDashboardController(
    { storage },
    { ASSETS: createFakeAssets(), APP_PASSWORD: PASSWORD },
    { migrations: loadMigrations(), fetchImpl: async () => new Response('{}'), now: () => nowMs }
  );
  ctrl.store.update((s) => {
    s.plaid.clientId = '64freeplanclient01234567';
    s.plaid.secrets.production = 'cf-free-secret-KEEP';
    s.plaid.verifiedAt.production = '2026-12-19T00:00:00.000Z';
    s.plaid.plan = 'trial';
    s.plaid.liveSince = '2026-12-19T00:00:00.000Z';
  });
  const cId = Number(
    ctrl.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, sync_cursor)
         VALUES ('plaid', 'production', 'item_fp_1', 'access-prod-FP-1', 'Free Plan Bank', 'cursor-fp-1')`
      )
      .run().lastInsertRowid
  );
  const aId = Number(
    ctrl.db
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind)
         VALUES (?, 'acct_fp_1', 'Checking', 'depository', 'checking', 'asset')`
      )
      .run(cId).lastInsertRowid
  );
  ctrl.db
    .prepare(
      `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description)
       VALUES (?, 'plaid', 'tx_fp_1', '2026-12-18', -1999, 'Cloud Snack')`
    )
    .run(aId);

  const loginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  // 1. clientEncrypt download returns gzipped portable payload with X-Backup-Client-Encrypt: true (zero server KDF)
  const dlRes = await ctrl.fetch(
    makeReq('/api/backups/download', {
      method: 'POST',
      cookie,
      body: { clientEncrypt: true },
    })
  );
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('cache-control'), 'no-store');
  assert.equal(dlRes.headers.get('x-backup-client-encrypt'), 'true');
  assert.equal(dlRes.headers.get('x-backup-encrypted'), 'false');
  assert.equal(dlRes.headers.get('x-backup-mode'), 'real');
  assert.equal(dlRes.headers.get('x-backup-app-version'), PKG_VERSION);
  const rawGzip = new Uint8Array(await dlRes.arrayBuffer());

  // 2. Encrypt & decrypt locally with WebCrypto PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM
  const pass = 'webcrypto-freeplan-pass-2026';
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const baseKey = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const hdrObj = {
    format: 'pfd-backup-json-v2',
    cipher: 'aes-256-gcm',
    kdf: 'pbkdf2-sha256',
    iterations: 600_000,
    salt: Buffer.from(salt).toString('base64url'),
    iv: Buffer.from(iv).toString('base64url'),
    compression: 'gzip',
    appVersion: dlRes.headers.get('x-backup-app-version'),
    createdAt: dlRes.headers.get('x-backup-created-at'),
    mode: dlRes.headers.get('x-backup-mode'),
  };
  const hdrBytes = Buffer.from(JSON.stringify(hdrObj), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(hdrBytes.length, 0);
  const aad = Buffer.concat([BACKUP_MAGIC, lenBuf, hdrBytes]);
  const encCombined = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, aesKey, rawGzip)
  );
  const envelope = Buffer.concat([
    aad,
    Buffer.from(encCombined.subarray(encCombined.byteLength - 16)),
    Buffer.from(encCombined.subarray(0, encCombined.byteLength - 16)),
  ]);

  // Verify Node decryptBackupEnvelope accepts the WebCrypto envelope too
  const nodeCheck = await decryptBackupEnvelope(envelope, pass);
  assert.equal(nodeCheck.kind, 'portable');
  assert.equal(nodeCheck.header.kdf, 'pbkdf2-sha256');
  assert.equal(nodeCheck.header.iterations, 600_000);

  // Decrypt locally -> send portableGzipBase64 (never sending passphrase to Cloudflare)
  const ct = envelope.subarray(aad.length + 16);
  const tag = envelope.subarray(aad.length, aad.length + 16);
  const decInput = new Uint8Array(ct.length + tag.length);
  decInput.set(ct, 0);
  decInput.set(tag, ct.length);
  const decGzip = new Uint8Array(
    await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, aesKey, decInput)
  );
  const portableGzipBase64 = Buffer.from(decGzip).toString('base64');

  // 3. Inspect via portableGzipBase64
  const inspRes = await ctrl.fetch(
    makeReq('/api/backups/inspect', {
      method: 'POST',
      cookie,
      body: { portableGzipBase64, encrypted: true },
    })
  );
  assert.equal(inspRes.status, 200);
  assert.equal((await inspRes.json()).preview.transactionsCount, 1);

  // 4. Delete tx, test D9 step-up, LINK_IN_PROGRESS, NEWER_VERSION, and MODE_MISMATCH on portableGzipBase64
  ctrl.db.prepare('DELETE FROM transactions').run();
  const futureGzip = Buffer.from(
    await (async () => {
      const { encodePortablePayload } = await import('../src/services/backupPortable.js');
      return encodePortablePayload({ ...nodeCheck.snapshot, appVersion: '99.0.0' });
    })()
  ).toString('base64');
  const newerRes = await ctrl.fetch(
    makeReq('/api/backups/inspect', { method: 'POST', cookie, body: { portableGzipBase64: futureGzip, encrypted: true } })
  );
  assert.equal(newerRes.status, 409);
  assert.equal((await newerRes.json()).code, 'NEWER_VERSION');

  const sbxGzip = Buffer.from(
    await (async () => {
      const { encodePortablePayload } = await import('../src/services/backupPortable.js');
      return encodePortablePayload({ ...nodeCheck.snapshot, mode: 'sandbox' });
    })()
  ).toString('base64');
  const mmRes = await ctrl.fetch(
    makeReq('/api/backups/restore', { method: 'POST', cookie, body: { portableGzipBase64: sbxGzip, encrypted: true, confirm: true } })
  );
  assert.equal(mmRes.status, 409);
  assert.equal((await mmRes.json()).code, 'MODE_MISMATCH');

  nowMs += 16 * 60 * 1000;
  assert.equal(
    (await ctrl.fetch(makeReq('/api/backups/download', { method: 'POST', cookie, body: { clientEncrypt: true } }))).status,
    403
  );
  assert.equal(
    (await ctrl.fetch(makeReq('/api/backups/restore', { method: 'POST', cookie, body: { portableGzipBase64, encrypted: true, confirm: true } }))).status,
    403
  );

  const freshCookie = extractCookie(
    await ctrl.fetch(makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } }))
  );
  ctrl.db
    .prepare("INSERT INTO link_sessions (id, environment, kind, status, expires_at) VALUES ('ls_fp_1', 'production', 'new', 'pending', ?)")
    .run(new Date(nowMs + 10 * 60 * 1000).toISOString());
  const linkBlocked = await ctrl.fetch(
    makeReq('/api/backups/restore', { method: 'POST', cookie: freshCookie, body: { portableGzipBase64, encrypted: true, confirm: true } })
  );
  assert.equal(linkBlocked.status, 409);
  assert.equal((await linkBlocked.json()).code, 'LINK_IN_PROGRESS');
  ctrl.db.prepare("DELETE FROM link_sessions WHERE id = 'ls_fp_1'").run();

  // 5. Restore succeeds, preserving session & cf_settings
  const restRes = await ctrl.fetch(
    makeReq('/api/backups/restore', { method: 'POST', cookie: freshCookie, body: { portableGzipBase64, encrypted: true, confirm: true } })
  );
  assert.equal(restRes.status, 200);
  assert.equal((await restRes.json()).restored.transactionsCount, 1);
  assert.equal(ctrl.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);
  assert.equal((await ctrl.fetch(makeReq('/api/overview', { cookie: freshCookie }))).status, 200);
  assert.equal(ctrl.store.read().plaid.secrets.production, 'cf-free-secret-KEEP');
});

test('Durable Object Alarm arms on configured Plaid traffic, reschedules every 6h, and survives sync errors', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
  let nowMs = Date.parse('2026-12-21T00:00:00Z');
  let failPlaid = false;
  let plaidCalls = 0;

  const fakeFetch = async (url) => {
    plaidCalls += 1;
    if (failPlaid) {
      throw new Error('simulated upstream network timeout');
    }
    const u = String(url);
    if (u.endsWith('/accounts/get')) {
      return Response.json({
        accounts: [
          {
            account_id: 'acc_alarm_1',
            name: 'Everyday Checking',
            mask: '4321',
            type: 'depository',
            subtype: 'checking',
            balances: { current: 2500, available: 2500, iso_currency_code: 'USD' },
          },
        ],
      });
    }
    if (u.endsWith('/transactions/sync')) {
      return Response.json({ added: [], modified: [], removed: [], next_cursor: 'cur_alarm_1', has_more: false });
    }
    if (u.endsWith('/liabilities/get')) {
      return Response.json({ liabilities: {} });
    }
    return Response.json({ error_code: 'UNEXPECTED_ROUTE', error_message: u }, { status: 404 });
  };

  // 1. Without Plaid configured, requests do NOT schedule an alarm.
  const noPlaidCtrl = createDashboardController(
    { storage },
    { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets() },
    { fetchImpl: fakeFetch, now: () => nowMs }
  );
  const loginRes = await noPlaidCtrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);
  assert.equal((await noPlaidCtrl.fetch(makeReq('/api/overview', { cookie }))).status, 200);
  assert.equal(await storage.getAlarm(), null);
  const skippedAlarm = await noPlaidCtrl.alarm();
  assert.equal(skippedAlarm.ok, true);
  assert.equal(skippedAlarm.skipped, true);
  assert.equal(await storage.getAlarm(), null);

  // 2. With Plaid env secrets configured, first authenticated request arms a 6h alarm.
  const ctrl = createDashboardController(
    { storage },
    {
      APP_PASSWORD: PASSWORD,
      PLAID_CLIENT_ID: 'alarm-client',
      PLAID_SECRET: 'alarm-secret',
      PLAID_ENV: 'production',
      ASSETS: createFakeAssets(),
    },
    { fetchImpl: fakeFetch, now: () => nowMs }
  );
  ctrl.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_id, institution_name, status)
       VALUES ('plaid', 'production', 'item_alarm_1', 'access-prod-alarm', 'ins_1', 'Test Bank', 'active')`
    )
    .run();

  assert.equal((await ctrl.fetch(makeReq('/api/overview', { cookie }))).status, 200);
  const firstAlarm = await storage.getAlarm();
  assert.equal(firstAlarm, nowMs + SIX_HOURS_MS);

  // 3. Another request 1 hour later must NOT push the existing alarm forward.
  nowMs += 60 * 60 * 1000;
  assert.equal((await ctrl.fetch(makeReq('/api/overview', { cookie }))).status, 200);
  assert.equal(await storage.getAlarm(), firstAlarm);

  // 4. When the alarm fires at +6h, it runs Plaid sync AND reschedules for +6h from now.
  nowMs = firstAlarm;
  const run1 = await ctrl.alarm();
  assert.equal(run1.ok, true);
  assert.equal(run1.skipped, false);
  assert.ok(plaidCalls > 0);
  assert.equal(await storage.getAlarm(), nowMs + SIX_HOURS_MS);
  assert.equal(
    ctrl.db
      .prepare(
        `SELECT bs.current_cents
         FROM balance_snapshots bs
         JOIN accounts a ON a.id = bs.account_id
         WHERE a.provider_account_id = 'acc_alarm_1'`
      )
      .pluck()
      .get(),
    250000
  );

  // 5. Even if Plaid throws during a later alarm, the next +6h alarm stays scheduled cleanly.
  nowMs += SIX_HOURS_MS;
  failPlaid = true;
  const run2 = await ctrl.alarm();
  assert.equal(run2.skipped, false);
  assert.equal(await storage.getAlarm(), nowMs + SIX_HOURS_MS);
});

test('Cloudflare Worker /api/properties/address-suggest enforces auth and proxies Photon + US Census cleanly', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  const requestedUrls = [];
  const fakeFetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.includes('photon.komoot.io')) {
      return Response.json({
        type: 'FeatureCollection',
        features: [
          {
            properties: {
              type: 'house',
              housenumber: '100',
              street: 'Clifton Avenue',
              city: 'Lakewood',
              state: 'New Jersey',
              postcode: '08701',
              countrycode: 'US',
            },
          },
        ],
      });
    }
    if (u.includes('geocoding.geo.census.gov')) {
      return Response.json({
        result: {
          addressMatches: [
            {
              matchedAddress: '100 CLIFTON AVE, LAKEWOOD, NJ, 08701',
              addressComponents: { city: 'LAKEWOOD', state: 'NJ', zip: '08701' },
            },
          ],
        },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const ctrl = createDashboardController(
    { storage },
    { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets() },
    { fetchImpl: fakeFetch }
  );

  // Unauthenticated request is refused before touching upstream APIs.
  const unauth = await ctrl.fetch(makeReq('/api/properties/address-suggest?q=100+Clifton+Ave+Lakewood'));
  assert.equal(unauth.status, 401);
  assert.equal(requestedUrls.length, 0);

  const loginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  const res = await ctrl.fetch(
    makeReq('/api/properties/address-suggest?q=100+Clifton+Ave+Lakewood', { cookie })
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.degraded, false);
  assert.ok(data.suggestions.length >= 1);
  assert.equal(data.suggestions[0].address_line1, '100 Clifton Ave');
  assert.equal(data.suggestions[0].city, 'Lakewood');
  assert.equal(data.suggestions[0].state, 'NJ');
  assert.equal(data.suggestions[0].postal_code, '08701');
  assert.equal(data.suggestions[0].source, 'census');
});

test('Cloudflare Worker serves robots.txt unauthenticated and emits X-Robots-Tag noindex headers', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  // Unconfigured Worker still serves robots.txt and marks the setup HTML noindex.
  const unconfigured = createDashboardController({ storage }, { ASSETS: createFakeAssets() });
  const unconfRobots = await unconfigured.fetch(makeReq('/robots.txt'));
  assert.equal(unconfRobots.status, 200);
  assert.match(await unconfRobots.text(), /Disallow:\s*\//);
  assert.equal(unconfRobots.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  const setupPage = await unconfigured.fetch(makeReq('/'));
  assert.equal(setupPage.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  assert.match(await setupPage.text(), /<meta name="robots" content="noindex, nofollow">/);

  // Configured Worker serves robots.txt and login.html with noindex headers.
  const ctrl = createDashboardController(
    { storage },
    { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets() }
  );
  const robots = await ctrl.fetch(makeReq('/robots.txt'));
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Disallow:\s*\//);
  assert.equal(robots.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');

  const loginPage = await ctrl.fetch(makeReq('/login.html'));
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
  assert.match(await loginPage.text(), /<meta name="robots" content="noindex, nofollow">/);
});

test('Cloudflare Worker address-suggest backs off on Photon 403 and signals degraded for browser fallback', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  let nowMs = 1_750_000_000_000;
  let photonCalls = 0;
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('photon.komoot.io')) {
      photonCalls += 1;
      return new Response('Forbidden', { status: 403 });
    }
    return Response.json({ result: { addressMatches: [] } });
  };

  const ctrl = createDashboardController(
    { storage },
    { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets() },
    { fetchImpl: fakeFetch, now: () => nowMs }
  );
  const loginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  // 3-word partial street without city/state: Photon 403 + Census empty => degraded: true (so browser fallback runs).
  const res1 = await ctrl.fetch(makeReq('/api/properties/address-suggest?q=100+Clifton+Ave', { cookie }));
  assert.equal(res1.status, 200);
  assert.deepEqual(await res1.json(), { suggestions: [], degraded: true });
  assert.equal(photonCalls, 1);

  // Subsequent query during 5-minute backoff skips hammering Photon immediately.
  const res2 = await ctrl.fetch(makeReq('/api/properties/address-suggest?q=100+Clifton+Aven', { cookie }));
  assert.equal(res2.status, 200);
  assert.deepEqual(await res2.json(), { suggestions: [], degraded: true });
  assert.equal(photonCalls, 1);

  // After backoff expires, Photon is retried.
  nowMs += 6 * 60 * 1000;
  await ctrl.fetch(makeReq('/api/properties/address-suggest?q=100+Clifton+Avenue', { cookie }));
  assert.equal(photonCalls, 2);
});

test('Cloudflare Worker MCP OAuth: Referrer-Policy same-origin, Origin: null CSRF guard, and pending request survives DO hibernation', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  const env = { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets() };
  const ctrl1 = createDashboardController({ storage }, env);
  const loginRes = await ctrl1.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  const enableRes = await ctrl1.fetch(
    makeReq('/api/mcp/settings', { method: 'POST', cookie, headers: { Origin: ORIGIN }, body: { enabled: true } })
  );
  assert.equal(enableRes.status, 200);

  const regRes = await ctrl1.fetch(
    makeReq('/register', {
      method: 'POST',
      body: { client_name: 'CF Hibernate Test', redirect_uris: ['https://claude.ai/api/mcp/callback'] },
    })
  );
  assert.equal(regRes.status, 201);
  const { client_id: clientId } = await regRes.json();

  const verifier = 'cf-hibernation-pkce-verifier-0123456789abcdef';
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authRes = await ctrl1.fetch(
    makeReq(
      `/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://claude.ai/api/mcp/callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=hib-1`
    )
  );
  assert.equal(authRes.status, 200);
  assert.equal(authRes.headers.get('referrer-policy'), 'same-origin');
  const authHtml = await authRes.text();
  assert.match(authHtml, /<meta name="robots" content="noindex, nofollow">/);
  const requestId = /name="request_id"\s+value="([^"]+)"/.exec(authHtml)?.[1];
  assert.ok(requestId);

  // Recreate controller on the same Durable Object SQLite storage (simulates DO hibernation/eviction).
  const ctrl2 = createDashboardController({ storage }, env);

  // Origin: null without Sec-Fetch-Site or cross-site is rejected with 403.
  const nullNoHeader = await ctrl2.fetch(
    makeReq('/authorize/approve', {
      method: 'POST',
      headers: { Origin: 'null' },
      body: new URLSearchParams({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }).toString(),
    })
  );
  assert.equal(nullNoHeader.status, 403);

  const nullCrossSite = await ctrl2.fetch(
    makeReq('/authorize/approve', {
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
      body: new URLSearchParams({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }).toString(),
    })
  );
  assert.equal(nullCrossSite.status, 403);

  // Origin: null WITH Sec-Fetch-Site: same-origin succeeds on the freshly-woken DO controller!
  const approveRes = await ctrl2.fetch(
    makeReq('/authorize/approve', {
      method: 'POST',
      headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' },
      body: new URLSearchParams({ request_id: requestId, passphrase: PASSWORD, decision: 'allow' }).toString(),
    })
  );
  assert.equal(approveRes.status, 302);
  const cbUrl = new URL(approveRes.headers.get('location'));
  assert.equal(cbUrl.searchParams.get('state'), 'hib-1');
  const code = cbUrl.searchParams.get('code');
  assert.ok(code);

  const tokenRes = await ctrl2.fetch(
    makeReq('/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: 'https://claude.ai/api/mcp/callback',
      }).toString(),
    })
  );
  assert.equal(tokenRes.status, 200);
  assert.ok((await tokenRes.json()).access_token);
});

test('Cloudflare Worker: renaming a bank connection persists across portable backup export and restore', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage1 = createFakeDoStorage();
  const storage2 = createFakeDoStorage();
  t.after(() => {
    for (const s of [storage1, storage2]) {
      try {
        s.raw.close();
      } catch {
        // Ignore close errors.
      }
    }
    cleanup();
  });

  const env = { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets() };
  const ctrl1 = createDashboardController({ storage: storage1 }, env);
  const login1 = await ctrl1.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie1 = extractCookie(login1);

  const connId = Number(
    storage1.raw
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'production', 'item-cf-rename-1', 'access-cf-rename-1', 'Chase')`
      )
      .run().lastInsertRowid
  );
  storage1.raw
    .prepare(
      `INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind)
       VALUES (?, 'acct-cf-rename-1', 'Sapphire Reserve', 'credit', 'credit card', 'liability')`
    )
    .run(connId);

  const renameRes = await ctrl1.fetch(
    makeReq(`/api/connections/${connId}/nickname`, {
      method: 'POST',
      cookie: cookie1,
      headers: { Origin: ORIGIN },
      body: { nickname: 'Chase — Business' },
    })
  );
  assert.equal(renameRes.status, 200);
  const renamedBody = await renameRes.json();
  assert.equal(renamedBody.connections[0].display_name, 'Chase — Business');
  assert.equal(renamedBody.connections[0].institution_name, 'Chase');

  // Export portable encrypted backup and restore it into a brand-new DO storage.
  const dlRes = await ctrl1.fetch(
    makeReq('/api/backups/download', {
      method: 'POST',
      cookie: cookie1,
      headers: { Origin: ORIGIN },
      body: { currentPassword: PASSWORD, passphrase: 'backup-passphrase-1234', format: 'portable' },
    })
  );
  assert.equal(dlRes.status, 200);
  const backupBuf = Buffer.from(await dlRes.arrayBuffer());

  const ctrl2 = createDashboardController({ storage: storage2 }, env);
  const login2 = await ctrl2.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie2 = extractCookie(login2);

  const restoreRes = await ctrl2.fetch(
    makeReq('/api/backups/restore', {
      method: 'POST',
      cookie: cookie2,
      headers: { Origin: ORIGIN },
      body: {
        currentPassword: PASSWORD,
        passphrase: 'backup-passphrase-1234',
        dataBase64: backupBuf.toString('base64'),
        confirm: true,
      },
    })
  );
  assert.equal(restoreRes.status, 200);

  const status2 = await (await ctrl2.fetch(makeReq('/api/status', { cookie: cookie2 }))).json();
  assert.equal(status2.connections.length, 1);
  assert.equal(status2.connections[0].nickname, 'Chase — Business');
  assert.equal(status2.connections[0].display_name, 'Chase — Business');
  assert.equal(status2.connections[0].institution_name, 'Chase');

  const meta2 = await (await ctrl2.fetch(makeReq('/api/meta', { cookie: cookie2 }))).json();
  assert.equal(meta2.accounts[0].institution, 'Chase — Business');
});

test('Cloudflare Worker: GET /api/version checks GitHub Releases, caches across DO hibernation, and respects DEPLOY_REPO and UPDATE_CHECK=false', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  let nowMs = 1_750_000_000_000;
  let githubCalls = 0;
  let releaseTag = 'v9.4.0';
  const fakeFetch = async (url) => {
    if (String(url).includes('api.github.com/repos/')) {
      githubCalls += 1;
      return Response.json({ tag_name: releaseTag });
    }
    return new Response('Not found', { status: 404 });
  };

  const env = {
    APP_PASSWORD: PASSWORD,
    ASSETS: createFakeAssets(),
    DEPLOY_REPO: 'alice/my-finance-worker',
  };

  const ctrl1 = createDashboardController({ storage }, env, { fetchImpl: fakeFetch, now: () => nowMs });
  const loginRes = await ctrl1.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  const v1 = await (await ctrl1.fetch(makeReq('/api/version', { cookie }))).json();
  assert.equal(githubCalls, 1);
  assert.equal(v1.checking, true);
  assert.equal(v1.updateAvailable, true);
  assert.equal(v1.latest, '9.4.0');
  assert.equal(v1.cloudHost, 'Cloudflare Workers');
  assert.equal(v1.installMethod, 'cloudflare');
  assert.equal(v1.deployRepo, 'alice/my-finance-worker');
  assert.equal(v1.deployRepoUrl, 'https://github.com/alice/my-finance-worker');
  assert.equal(v1.syncActionsUrl, 'https://github.com/alice/my-finance-worker/actions');
  assert.equal(v1.manageUrl, 'https://dash.cloudflare.com/');

  // Recreate controller on the same DO storage (simulating DO hibernation): must serve cached result without calling GitHub again.
  nowMs += 10 * 60 * 1000;
  const ctrl2 = createDashboardController({ storage }, env, { fetchImpl: fakeFetch, now: () => nowMs });
  const v2 = await (await ctrl2.fetch(makeReq('/api/version', { cookie }))).json();
  assert.equal(githubCalls, 1, 'cached update check in cf_settings should survive DO hibernation');
  assert.equal(v2.updateAvailable, true);
  assert.equal(v2.latest, '9.4.0');

  // Manual ?refresh=1 after 60s cooldown picks up a newer release.
  releaseTag = 'v9.5.0';
  const v3 = await (await ctrl2.fetch(makeReq('/api/version?refresh=1', { cookie }))).json();
  assert.equal(githubCalls, 2);
  assert.equal(v3.latest, '9.5.0');

  // UPDATE_CHECK=false disables update checks completely.
  const ctrlOff = createDashboardController(
    { storage },
    { ...env, UPDATE_CHECK: 'false' },
    { fetchImpl: fakeFetch, now: () => nowMs + 48 * 60 * 60 * 1000 }
  );
  const vOff = await (await ctrlOff.fetch(makeReq('/api/version?refresh=1', { cookie }))).json();
  assert.equal(githubCalls, 2);
  assert.equal(vOff.checking, false);
  assert.equal(vOff.updateAvailable, false);
});

test('Cloudflare Worker: 1-click in-app updates connect GitHub token (write-only across hibernation), enforce D9 step-up, and trigger merge-upstream', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  let nowMs = 1_760_000_000_000;
  let mergeUpstreamCalls = 0;
  const GH_TOKEN = 'github_pat_CF_SECRET_TOKEN_99441122';
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/releases/latest')) {
      return Response.json({ tag_name: 'v9.6.0' });
    }
    if (u === 'https://api.github.com/repos/alice/my-finance-worker' && (!init.method || init.method === 'GET')) {
      return Response.json({
        full_name: 'alice/my-finance-worker',
        default_branch: 'main',
        fork: true,
        permissions: { push: true },
      });
    }
    if (u === 'https://api.github.com/repos/alice/my-finance-worker/merge-upstream' && init.method === 'POST') {
      mergeUpstreamCalls += 1;
      return Response.json({ message: 'Successfully fetched and fast-forwarded from upstream.' }, { status: 200 });
    }
    return new Response('Not found', { status: 404 });
  };

  const env = {
    APP_PASSWORD: PASSWORD,
    ASSETS: createFakeAssets(),
    DEPLOY_REPO: 'alice/my-finance-worker',
  };

  const ctrl1 = createDashboardController({ storage }, env, { fetchImpl: fakeFetch, now: () => nowMs });
  const loginRes = await ctrl1.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  // Capability is advertised and /api/version detects v9.6.0.
  const statusJson = await (await ctrl1.fetch(makeReq('/api/status', { cookie }))).json();
  assert.equal(statusJson.capabilities.inAppUpdates, true);

  const ver = await (await ctrl1.fetch(makeReq('/api/version', { cookie }))).json();
  assert.equal(ver.updateAvailable, true);
  assert.equal(ver.latest, '9.6.0');

  const before = await (await ctrl1.fetch(makeReq('/api/updates/status', { cookie }))).json();
  assert.equal(before.updates.canApply, false);
  assert.equal(before.updates.github.tokenSaved, false);

  // Save GitHub token (write-only; must never echo token back).
  const saveRes = await ctrl1.fetch(
    makeReq('/api/updates/github', {
      method: 'POST',
      cookie,
      body: { deployRepo: 'alice/my-finance-worker', token: GH_TOKEN },
      headers: { Origin: ORIGIN },
    })
  );
  assert.equal(saveRes.status, 200);
  const saveText = await saveRes.text();
  assert.ok(!saveText.includes(GH_TOKEN), 'POST /api/updates/github must not echo token');
  const saved = JSON.parse(saveText);
  assert.equal(saved.updates.canApply, true);
  assert.equal(saved.updates.applyMode, 'github_sync');
  assert.equal(saved.updates.github.tokenSaved, true);

  // Recreate DO controller (hibernation) and verify token persists without leaking.
  const ctrl2 = createDashboardController({ storage }, env, { fetchImpl: fakeFetch, now: () => nowMs + 60_000 });
  const afterHibernateRes = await ctrl2.fetch(makeReq('/api/updates/status', { cookie }));
  assert.equal(afterHibernateRes.status, 200);
  const afterHibernateText = await afterHibernateRes.text();
  assert.ok(!afterHibernateText.includes(GH_TOKEN), 'GET /api/updates/status must never leak token');
  const afterHibernate = JSON.parse(afterHibernateText);
  assert.equal(afterHibernate.updates.canApply, true);
  assert.equal(afterHibernate.updates.github.tokenSaved, true);

  // Apply update -> calls GitHub merge-upstream and returns syncing status.
  const applyRes = await ctrl2.fetch(
    makeReq('/api/updates/apply', {
      method: 'POST',
      cookie,
      body: { confirm: true },
      headers: { Origin: ORIGIN },
    })
  );
  assert.equal(applyRes.status, 200);
  const applyText = await applyRes.text();
  assert.ok(!applyText.includes(GH_TOKEN), 'POST /api/updates/apply must never leak token');
  const applyJson = JSON.parse(applyText);
  assert.equal(applyJson.ok, true);
  assert.equal(applyJson.strategy, 'merge_upstream');
  assert.equal(mergeUpstreamCalls, 1);

  // D9 step-up: after 16 minutes without fresh sign-in, update mutations return 403 REAUTH_REQUIRED.
  nowMs += 16 * 60 * 1000;
  const staleRes = await ctrl2.fetch(
    makeReq('/api/updates/apply', {
      method: 'POST',
      cookie,
      body: { confirm: true },
      headers: { Origin: ORIGIN },
    })
  );
  assert.equal(staleRes.status, 403);
  const staleJson = await staleRes.json();
  assert.equal(staleJson.code, 'REAUTH_REQUIRED');
});

test('Cloudflare Worker: GET /api/version?refresh=1 falls back to github.com web redirect when api.github.com returns 403 rate limit', async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const storage = createFakeDoStorage();
  t.after(() => {
    try {
      storage.raw.close();
    } catch {
      // Ignore close errors.
    }
    cleanup();
  });

  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.github.com/repos/')) {
      return Response.json({ message: 'API rate limit exceeded for shared egress IP' }, { status: 403 });
    }
    if (u.endsWith('/releases/latest') && u.startsWith('https://github.com/')) {
      assert.equal(init.redirect, 'manual');
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://github.com/danielaicc/live-financial-dashboard/releases/tag/v9.9.0' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const ctrl = createDashboardController(
    { storage },
    { APP_PASSWORD: PASSWORD, ASSETS: createFakeAssets(), DEPLOY_REPO: 'alice/my-finance-worker' },
    { fetchImpl: fakeFetch }
  );
  const loginRes = await ctrl.fetch(
    makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } })
  );
  const cookie = extractCookie(loginRes);

  const ver = await (await ctrl.fetch(makeReq('/api/version?refresh=1', { cookie }))).json();
  assert.equal(ver.updateAvailable, true);
  assert.equal(ver.latest, '9.9.0');
  assert.equal(ver.lastCheckOk, true);
  assert.equal(ver.checkError, null);
});

test('a move to and from Cloudflare takes the bank keys along, and each side keeps its own password', { timeout: 30_000 }, async (t) => {
  const { createDashboardController, cleanup } = await loadBundledControllerFactory();
  const stores = [];
  t.after(() => {
    for (const s of stores) s.raw?.close();
    cleanup();
  });
  const pass = 'moving-to-cloudflare-2027';
  const start = async (env = {}) => {
    const storage = createFakeDoStorage();
    stores.push(storage);
    const ctrl = createDashboardController(
      { storage },
      { ASSETS: createFakeAssets(), APP_PASSWORD: PASSWORD, ...env },
      { migrations: loadMigrations(), fetchImpl: async () => new Response('{}'), now: () => Date.parse('2027-01-01T18:00:00Z') }
    );
    const login = await ctrl.fetch(makeReq('/login', { method: 'POST', body: { password: PASSWORD }, headers: { Origin: ORIGIN } }));
    const cookie = extractCookie(login);
    return { ctrl, post: (url, body) => ctrl.fetch(makeReq(url, { method: 'POST', cookie, body })) };
  };

  const from = await start({
    PLAID_CLIENT_ID: '64moveclientid1234567890',
    PLAID_SECRET: 'MOVE-PLAID-SECRET',
    PLAID_ENV: 'production',
    RENTCAST_API_KEY: 'MOVE-RENTCAST',
  });
  const usual = await from.post('/api/backups/download', { passphrase: pass });
  const usualBackup = await decryptBackupEnvelope(Buffer.from(await usual.arrayBuffer()), pass);
  assert.equal(usualBackup.snapshot.setup, undefined, 'an ordinary backup has no keys');

  const res = await from.post('/api/backups/download', { passphrase: pass, includeSetup: true });
  assert.equal(res.status, 200);
  const file = Buffer.from(await res.arrayBuffer());
  const { snapshot } = await decryptBackupEnvelope(file, pass);
  assert.equal(snapshot.setup.plaid.secrets.production, 'MOVE-PLAID-SECRET');
  assert.equal(snapshot.setup.password, null);
  const source = { dataBase64: file.toString('base64'), passphrase: pass };

  // To a fresh Cloudflare copy.
  const to = await start();
  const done = await to.post('/api/backups/restore', { ...source, confirm: true });
  const text = await done.text();
  assert.equal(done.status, 200, text);
  assert.doesNotMatch(text, /MOVE-/);
  assert.deepEqual(JSON.parse(text).setup, { take: ['plaid', 'rentcast'], keep: [] });
  assert.equal(to.ctrl.store.read().plaid.secrets.production, 'MOVE-PLAID-SECRET');
  assert.equal(to.ctrl.store.read().rentcast.apiKey, 'MOVE-RENTCAST');

  // A copy whose host sets the keys keeps those.
  const locked = await start({
    PLAID_CLIENT_ID: '64otherclientid123456789',
    PLAID_SECRET: 'other',
    PLAID_ENV: 'production',
    RENTCAST_API_KEY: 'other',
  });
  const seen = await (await locked.post('/api/backups/inspect', source)).json();
  assert.deepEqual(seen.preview.setup, { take: [], keep: ['plaid', 'rentcast'] });

  // To a computer, and from there back to Cloudflare with a password inside.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-cf-move-'));
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const nodePost = (url, body) =>
    fetch(`http://127.0.0.1:${runtime.addresses().main.port}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await nodePost('/api/backups/restore', { ...source, confirm: true })).status, 200);
  assert.equal(runtime.current.config.plaid.secret, 'MOVE-PLAID-SECRET');
  assert.equal(runtime.current.config.web.hasPassword, false);

  const store = createSettingsStore(dir);
  store.update((s) => {
    s.password = { algo: 'scrypt', N: 16384, r: 8, p: 1, salt: 'c2FsdA==', hash: 'aGFzaA==', changedAt: 1 };
  });
  await runtime.reload({ force: true });
  const back = Buffer.from(await (await nodePost('/api/backups/download', { passphrase: pass, includeSetup: true })).arrayBuffer());
  const again = await start();
  const backRes = await again.post('/api/backups/restore', { dataBase64: back.toString('base64'), passphrase: pass, confirm: true });
  assert.deepEqual((await backRes.json()).setup, { take: ['plaid', 'rentcast'], keep: ['password'] });
  assert.equal(again.ctrl.store.read().password ?? null, null);
});

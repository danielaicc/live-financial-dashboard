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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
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

  return {
    raw,
    sql,
    transactionSync(fn) {
      return raw.transaction(fn)();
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
          return { contents: 'export const APP_VERSION = "1.1.0"; export const APP_REPO = "danielaicc/live-financial-dashboard";' };
        }
        if (a.path === 'cf:mcp-ui') {
          return {
            contents:
              'export const DASHBOARD_UI_URI = "ui://personal-finance/dashboard.html";\n' +
              'export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";\n' +
              'export function dashboardHtml() { return "<!doctype html><html><body>MCP UI</body></html>"; }\n',
          };
        }
        return null;
      });
    },
  };

  await build({
    entryPoints: [path.join(ROOT, 'cloudflare/do-core.js')],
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

test('sqlite-do-adapter: named params ignore quoted literals/comments, transactions, pluck, and all 9 migrations', () => {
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
  assert.equal(migrations.length, 9);

  applyDoMigrations(db, migrations);
  applyDoMigrations(db, migrations); // idempotent second run
  const applied = db.prepare('SELECT name FROM schema_migrations ORDER BY name').pluck().all();
  assert.equal(applied.length, 9);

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
    assert.equal(statusBody.capabilities.backups, false);
    assert.equal(statusBody.capabilities.diagnostics, false);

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
    assert.equal(listReply.result.tools.length, 15);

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
});

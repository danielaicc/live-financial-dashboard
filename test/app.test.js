import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createLinkSessionRoutes, createLinkSessionsService } from '../src/services/linkSessions.js';
import { createFakePlaid, txn } from './fake-plaid.js';

function start(env = 'sandbox', opts = {}) {
  const { withSessions = true, connectionLimit = 0, ...appOpts } = opts;
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env });
  const linked = [];
  let linkSessions = null;
  const routes = [];
  const capabilities = {};

  if (withSessions) {
    linkSessions = createLinkSessionsService({
      db,
      plaid,
      environment: env,
      connectionLimit,
      afterLink: (id) => linked.push(id),
      autoPoll: false,
      error: () => {},
    });
    routes.push(createLinkSessionRoutes({ linkSessions }));
    capabilities.linkSessions = true;
  }

  const app = createApp({ db, plaid, connectionLimit, routes, capabilities, ...appOpts });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const post = (path, body, headers = { 'Content-Type': 'application/json' }) =>
        fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
      const close = () => {
        linkSessions?.retire();
        server.close();
        db.close();
      };
      resolve({ db, plaid, server, base, post, linked, linkSessions, close });
    });
  });
}

let ctx;
before(async () => {
  ctx = await start();
});
after(() => ctx.close());

test('link flow: session, complete, then accounts and transactions are served', async () => {
  const { base, post, plaid, linked } = ctx;
  plaid.pages.set(null, { added: [txn('t1'), txn('t2', { account_id: 'acc-card', amount: 40 })], nextCursor: 'c1', hasMore: false });

  const sessionRes = await post('/api/link/sessions', {});
  assert.equal(sessionRes.status, 200);
  const created = await sessionRes.json();
  assert.match(created.linkToken, /^link-sandbox-new/);
  assert.ok(created.sessionId);
  assert.ok(created.url);

  const completeRes = await post(`/api/link/sessions/${created.sessionId}/complete`, {
    publicToken: 'public-abc',
    attemptId: 'att-app-1',
  });
  assert.equal(completeRes.status, 200);
  const completed = await completeRes.json();
  assert.equal(completed.status, 'linked');
  assert.equal(completed.sync.ok, true);
  assert.equal(completed.sync.added, 2);
  assert.deepEqual(linked, [completed.connectionId]);

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.environment, 'sandbox');
  assert.equal(status.capabilities.linkSessions, true);
  assert.equal(status.connections.length, 1);
  assert.equal(status.connections[0].institution_name, 'Chase');
  assert.equal(status.connections[0].access_token, undefined, 'access tokens never leave the server');

  const { accounts, summary } = await (await fetch(`${base}/api/accounts`)).json();
  assert.equal(accounts.length, 2);
  assert.equal(summary.netCashCents, 110025 - 41010);
  assert.ok(!JSON.stringify(accounts).includes('access-'), 'no tokens in account data');

  const { transactions } = await (await fetch(`${base}/api/transactions?limit=10`)).json();
  assert.equal(transactions.length, 2);
});

test('update mode: Reconnect and "turn on interest rates" repair without creating a connection', async () => {
  const { post, db, plaid } = ctx;
  const id = db.prepare('SELECT id FROM connections LIMIT 1').pluck().get();
  const countBefore = db.prepare('SELECT COUNT(*) FROM connections').pluck().get();
  const exchangesBefore = plaid.calls.filter((c) => c[0] === 'exchangePublicToken').length;

  // Reconnect
  const reconnectRes = await post('/api/link/sessions', { connectionId: id });
  assert.equal(reconnectRes.status, 200);
  const reconnectSession = await reconnectRes.json();
  assert.match(reconnectSession.linkToken, /^link-sandbox-update/);
  const repaired = await (await post(`/api/link/sessions/${reconnectSession.sessionId}/complete`, {})).json();
  assert.equal(repaired.status, 'repaired');
  assert.equal(repaired.sync.ok, true);

  // Turn on interest rates (addProducts: ['liabilities'])
  const aprRes = await post('/api/link/sessions', { connectionId: id, addProducts: ['liabilities', 'auth'] });
  assert.equal(aprRes.status, 200);
  const aprSession = await aprRes.json();
  assert.notEqual(aprSession.sessionId, reconnectSession.sessionId);
  const [, createOpts] = plaid.calls.filter((c) => c[0] === 'createLinkToken').at(-1);
  assert.deepEqual(createOpts.addProducts, ['liabilities'], 'only liabilities may be added');
  assert.ok(createOpts.accessToken);
  const aprDone = await (await post(`/api/link/sessions/${aprSession.sessionId}/complete`, {})).json();
  assert.equal(aprDone.status, 'repaired');

  assert.equal(db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), countBefore, 'update mode never creates a connection');
  assert.equal(
    plaid.calls.filter((c) => c[0] === 'exchangePublicToken').length,
    exchangesBefore,
    'update mode never calls exchangePublicToken'
  );
});

test('removed legacy link routes answer 404', async () => {
  const { post } = ctx;
  assert.equal((await post('/api/link/token', {})).status, 404);
  assert.equal((await post('/api/link/exchange', { publicToken: 'public-old' })).status, 404);
  assert.equal((await post('/api/link/repaired', { connectionId: 1 })).status, 404);
});

test('rejects non-JSON posts and unexpected Host headers', async () => {
  const { base, post } = ctx;
  const form = await post('/api/sync', {}, { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 415);

  const { request } = await import('node:http');
  const status = await new Promise((resolve) => {
    const url = new URL(`${base}/api/status`);
    request({ host: url.hostname, port: url.port, path: url.pathname, headers: { Host: 'evil.example.com' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).end();
  });
  assert.equal(status, 403);
});

test('production: requires explicit agreement and refuses new links once all connections are used', async (t) => {
  const prod = await start('production', { connectionLimit: 10 });
  t.after(() => prod.close());

  // Agreement is required before contacting Plaid.
  const noAck = await prod.post('/api/link/sessions', {});
  assert.equal(noAck.status, 409);
  assert.equal((await noAck.json()).code, 'SLOT_ACK_REQUIRED');
  assert.equal(prod.plaid.calls.filter((c) => c[0] === 'createLinkToken').length, 0);

  const insert = prod.db.prepare(
    `INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'production', ?, 'x')`
  );
  for (let i = 0; i < 10; i++) insert.run(`item-${i}`);
  const res = await prod.post('/api/link/sessions', { acknowledgedSlot: true });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, 'CONNECTION_LIMIT');
  assert.equal(prod.plaid.calls.filter((c) => c[0] === 'createLinkToken').length, 0);

  const status = await (await fetch(`${prod.base}/api/status`)).json();
  assert.equal(status.productionConnectionsUsed, 10);
  assert.equal(status.connectionLimit, 10);
});

test('production: no connection limit unless one is set (still requires agreement)', async (t) => {
  const prod = await start('production');
  t.after(() => prod.close());

  const insert = prod.db.prepare(
    `INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'production', ?, 'x')`
  );
  for (let i = 0; i < 12; i++) insert.run(`item-${i}`);
  assert.equal((await prod.post('/api/link/sessions', {})).status, 409);
  assert.equal((await prod.post('/api/link/sessions', { acknowledgedSlot: true })).status, 200);
});

test('with session routes absent (standalone / live demo), /api/status says capabilities.linkSessions is false', async (t) => {
  const standalone = await start('sandbox', { withSessions: false });
  t.after(() => standalone.close());

  const st = await (await fetch(`${standalone.base}/api/status`)).json();
  assert.equal(st.capabilities.linkSessions, false);
  assert.equal((await standalone.post('/api/link/sessions', {})).status, 404);
  assert.equal((await standalone.post('/api/link/token', {})).status, 404);
});

test('without Plaid keys: the app runs, says so, and explains how to link banks', async (t) => {
  const { createDisabledPlaidClient } = await import('../src/plaid/client.js');
  const db = openDatabase(':memory:');
  const plaid = createDisabledPlaidClient();
  const linkSessions = createLinkSessionsService({ db, plaid, environment: plaid.env, autoPoll: false, error: () => {} });
  const app = createApp({
    db,
    plaid,
    routes: [createLinkSessionRoutes({ linkSessions })],
    capabilities: { linkSessions: true },
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => {
    linkSessions.retire();
    server.close();
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.plaidEnabled, false);
  assert.equal(status.environment, 'production');
  const link = await post('/api/link/sessions', { acknowledgedSlot: true });
  assert.equal(link.status, 502);
  const linkErr = (await link.json()).error;
  assert.match(linkErr, /Banks & sync/);
  assert.doesNotMatch(linkErr, /\.env/i);
  assert.deepEqual((await (await post('/api/sync')).json()).results, []);
  assert.equal((await fetch(`${base}/api/overview`)).status, 200);
});

test('ui settings: saved, read back, reset, and validated', async () => {
  const { base, post } = ctx;
  assert.deepEqual(await (await fetch(`${base}/api/ui-settings/overview-layout`)).json(), { value: null });
  const layout = { widgets: [{ id: 'trend', size: 'wide' }] };
  assert.equal((await post('/api/ui-settings/overview-layout', { value: layout })).status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/ui-settings/overview-layout`)).json()).value, layout);
  await post('/api/ui-settings/overview-layout', { value: null });
  assert.equal((await (await fetch(`${base}/api/ui-settings/overview-layout`)).json()).value, null);
  assert.equal((await post('/api/ui-settings/Bad Key!', { value: 1 })).status, 400);
  assert.equal((await post('/api/ui-settings/big', { value: 'x'.repeat(20_000) })).status, 400);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid, txn } from './fake-plaid.js';

function start(env = 'sandbox', opts = {}) {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env });
  const linked = [];
  const app = createApp({ db, plaid, afterLink: (id) => linked.push(id), ...opts });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const post = (path, body, headers = { 'Content-Type': 'application/json' }) =>
        fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
      resolve({ db, plaid, server, base, post, linked });
    });
  });
}

let ctx;
before(async () => {
  ctx = await start();
});
after(() => ctx.server.close());

test('link flow: token, exchange, then accounts and transactions are served', async () => {
  const { base, post, plaid, linked } = ctx;
  plaid.pages.set(null, { added: [txn('t1'), txn('t2', { account_id: 'acc-card', amount: 40 })], nextCursor: 'c1', hasMore: false });

  const tokenRes = await post('/api/link/token');
  assert.equal(tokenRes.status, 200);
  assert.equal((await tokenRes.json()).linkToken, 'link-sandbox-new');

  const exRes = await post('/api/link/exchange', { publicToken: 'public-abc' });
  assert.equal(exRes.status, 200);
  const ex = await exRes.json();
  assert.equal(ex.sync.ok, true);
  assert.equal(ex.sync.added, 2);
  assert.deepEqual(linked, [ex.connectionId]);

  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.environment, 'sandbox');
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

test('update mode: a connection needing login gets a repair Link token', async () => {
  const { post, db } = ctx;
  const id = db.prepare('SELECT id FROM connections LIMIT 1').pluck().get();
  const res = await post('/api/link/token', { connectionId: id });
  assert.equal((await res.json()).linkToken, 'link-sandbox-update');
  const repaired = await (await post('/api/link/repaired', { connectionId: id })).json();
  assert.equal(repaired.sync.ok, true);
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

test('production: with a connection limit set, refuses new links once all are used', async () => {
  const prod = await start('production', { connectionLimit: 10 });
  try {
    const insert = prod.db.prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'production', ?, 'x')`
    );
    for (let i = 0; i < 10; i++) insert.run(`item-${i}`);
    const res = await prod.post('/api/link/token');
    assert.equal(res.status, 409);
    assert.equal(prod.plaid.calls.filter((c) => c[0] === 'createLinkToken').length, 0);

    const status = await (await fetch(`${prod.base}/api/status`)).json();
    assert.equal(status.productionConnectionsUsed, 10);
    assert.equal(status.connectionLimit, 10);
  } finally {
    prod.server.close();
  }
});

test('production: no connection limit unless one is set', async () => {
  const prod = await start('production');
  try {
    const insert = prod.db.prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'production', ?, 'x')`
    );
    for (let i = 0; i < 12; i++) insert.run(`item-${i}`);
    assert.equal((await prod.post('/api/link/token')).status, 200);
  } finally {
    prod.server.close();
  }
});

test('without Plaid keys: the app runs, says so, and explains how to link banks', async () => {
  const { createDisabledPlaidClient } = await import('../src/plaid/client.js');
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createDisabledPlaidClient() });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  try {
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.plaidEnabled, false);
    assert.equal(status.environment, 'production');
    const link = await post('/api/link/token');
    assert.equal(link.status, 502);
    const linkErr = (await link.json()).error;
    assert.match(linkErr, /Banks & sync/);
    assert.doesNotMatch(linkErr, /\.env/i);
    assert.deepEqual((await (await post('/api/sync')).json()).results, []);
    assert.equal((await fetch(`${base}/api/overview`)).status, 200);
  } finally {
    server.close();
  }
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

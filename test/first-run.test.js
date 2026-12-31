import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createLocalSampleData } from '../src/sample/local.js';
import { inCurrency, mainCurrency } from '../src/services/currency.js';
import { createWebLogin } from '../src/webAuth.js';
import { createFakePlaid } from './fake-plaid.js';

const SAMPLE = { 'X-Sample-Data': '1' };

async function start(t, { webLogin, ...options } = {}) {
  const db = openDatabase(':memory:');
  const app = createApp({
    db,
    plaid: createFakePlaid({ env: 'production', enabled: false }),
    sampleData: createLocalSampleData(),
    webLogin: webLogin?.(db),
    ...options,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, headers = {}) => {
    const res = await fetch(base + path, { headers });
    return { status: res.status, body: await res.json() };
  };
  const send = async (path, body, headers = {}, method = 'POST') => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { db, base, get, send };
}

/** Every row of every table, to prove that nothing at all changed. */
function snapshot(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").pluck().all();
  return JSON.stringify(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
}

test('sample data: a visit reads and writes only made-up data, and the real database never changes', async (t) => {
  const { db, get, send } = await start(t);
  await send('/api/accounts', { name: 'Real checking', kind: 'checking', balance: '100' });
  const before = snapshot(db);

  assert.equal((await send('/api/sample-data/start', {})).status, 200);
  const status = await get('/api/status', SAMPLE);
  assert.equal(status.body.mode, 'demo');
  const sample = await get('/api/accounts', SAMPLE);
  assert.ok(sample.body.accounts.length > 3);
  assert.ok(!JSON.stringify(sample.body).includes('Real checking'));

  // Writing during a visit: a new account, a bank file and a preference.
  const made = await send('/api/accounts', { name: 'Pretend account', kind: 'checking' }, SAMPLE);
  assert.equal(made.status, 201);
  const imported = await send('/api/import/commit', {
    filename: 'pretend.csv',
    content: 'Date,Description,Amount\n12/02/2026,PRETEND SHOP,-18.40\n',
    accountId: made.body.id,
  }, SAMPLE);
  assert.equal(imported.body.added, 1);
  assert.equal((await send('/api/ui-settings/welcome', { value: { dismissed: true } }, SAMPLE)).status, 200);

  assert.equal(snapshot(db), before);
  const real = await get('/api/accounts');
  assert.deepEqual(real.body.accounts.map((a) => a.name), ['Real checking']);

  // The next visit starts over.
  await send('/api/sample-data/start', {});
  assert.ok(!JSON.stringify((await get('/api/accounts', SAMPLE)).body).includes('Pretend account'));
});

test('sample data: a password-protected dashboard still asks for the password', async (t) => {
  const { get, send } = await start(t, {
    webLogin: (db) => createWebLogin({ db, password: 'abcde-fghjk-mnpqr-stuvw-xyz23', always: true }),
  });
  assert.equal((await get('/api/accounts')).status, 401);
  assert.equal((await get('/api/accounts', SAMPLE)).status, 401);
  assert.equal((await send('/api/sample-data/start', {})).status, 401);
});

test('sample data: without the feature, the mark is ignored and the start route is not there', async (t) => {
  const { base, get } = await start(t, { sampleData: null });
  assert.equal((await get('/api/status')).body.capabilities.sampleData, false);
  assert.deepEqual((await get('/api/accounts', SAMPLE)).body.accounts, []);
  const res = await fetch(`${base}/api/sample-data/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 404);
});

test('currency: dollars win when there are any, otherwise the most common one', () => {
  const of = (...codes) => codes.map((currency) => ({ currency }));
  assert.equal(mainCurrency([]), 'USD');
  assert.equal(mainCurrency(of('EUR', 'EUR', 'USD')), 'USD');
  assert.equal(mainCurrency(of('GBP', 'EUR', 'EUR')), 'EUR');
  assert.deepEqual(inCurrency(of('USD', 'EUR'), 'USD'), of('USD'));
});

test('currency: accounts in other money are named and left out of dollar totals', async (t) => {
  const { db, get, send } = await start(t);
  await send('/api/accounts', { name: 'Checking', kind: 'checking', balance: '100' });
  const eur = (await send('/api/accounts', { name: 'Paris savings', kind: 'savings', balance: '5000' })).body.id;
  db.prepare("UPDATE accounts SET currency = 'EUR' WHERE id = ?").run(eur);
  const usd = db.prepare("SELECT id FROM accounts WHERE name = 'Checking'").pluck().get();
  const day = new Date().toISOString().slice(0, 10);
  const [y, m, d] = day.split('-');
  for (const [id, shop, amount] of [[usd, 'CORNER MARKET', -20], [eur, 'PARIS CAFE', -99]]) {
    const r = await send('/api/import/commit', { filename: `${shop}.csv`, content: `Date,Description,Amount\n${m}/${d}/${y},${shop},${amount}\n`, accountId: id });
    assert.equal(r.body.added, 1);
  }
  // A file takes the money of the account it goes into.
  assert.equal(db.prepare("SELECT currency FROM transactions WHERE description = 'PARIS CAFE'").pluck().get(), 'EUR');

  const overview = (await get('/api/overview')).body;
  assert.equal(overview.currency, 'USD');
  assert.equal(overview.balance_sheet.net_worth_cents, 10000);
  assert.deepEqual(overview.left_out_accounts.map((a) => [a.name, a.currency]), [['Paris savings', 'EUR']]);

  const report = (await get(`/api/report?from=${day}&to=${day}`)).body;
  assert.equal(report.currency, 'USD');
  assert.equal(report.summary.spending_cents, 2000);
  assert.equal(report.left_out_accounts.length, 1);

  // Bills in other money are listed with their own currency, but not added up.
  const iso = (days) => new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  const insert = db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, currency, description)
    VALUES (?, 'import', ?, ?, ?, ?, ?)`);
  for (const back of [14, 44, 74, 104]) {
    insert.run(eur, `eur-${back}`, iso(-back), -3000, 'EUR', 'PARIS INTERNET');
    insert.run(usd, `usd-${back}`, iso(-back), -4000, 'USD', 'HOME INTERNET');
  }
  const soon = (await get(`/api/upcoming?from=${iso(0)}&to=${iso(29)}`)).body;
  assert.deepEqual(soon.items.filter((i) => i.status === 'expected').map((i) => i.currency).sort(), ['EUR', 'USD']);
  assert.equal(soon.totals.due_cents, 4000);
  assert.equal(soon.next_30_days.cash_cents, 10000);
  assert.equal(soon.monthly_bills_cents, 4000);
  assert.equal(soon.left_out_accounts.length, 1);

  // Looked at alone, the euro account has its own total and nothing is missing.
  const alone = (await get(`/api/report?from=${day}&to=${day}&accounts=${eur}`)).body;
  assert.equal(alone.currency, 'EUR');
  assert.equal(alone.summary.spending_cents, 9900);
  assert.deepEqual(alone.left_out_accounts, []);
});

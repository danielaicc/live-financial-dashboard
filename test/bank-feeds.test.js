/** Connecting banks with SimpleFIN (issue #25). Everything here runs offline, against test/fake-simplefin.js. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { openDatabase } from '../src/db/index.js';
import { amountToCents, createSimpleFinClient, guessKind, SIMPLEFIN } from '../src/providers/simplefin.js';
import { createRuntime } from '../src/runtime.js';
import { createBankFeedRoutes, createBankFeeds, lastDigits, storedBalance } from '../src/services/bankFeeds.js';
import { listConnections } from '../src/services/connections.js';
import { needsAttention } from '../src/services/attention.js';
import { addFileAccount } from '../src/services/accounts.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import { createFakePlaid } from './fake-plaid.js';
import { captureLogs } from './canary.js';
import { ACCESS_URL, createFakeSimpleFin, epoch, FEED_SECRET, feedAccount, feedTxn, SETUP_TOKEN } from './fake-simplefin.js';

const NOW = Date.parse('2026-12-20T18:00:00Z');
const MINUTE = 60_000;
const DAY = 86_400_000;

function setup({ accounts = [], mode = 'real', db = openDatabase(':memory:') } = {}) {
  const fake = createFakeSimpleFin({ accounts });
  const s = { db, fake, secret: null, at: NOW };
  s.feeds = createBankFeeds({
    db,
    provider: createSimpleFinClient({ fetchImpl: fake.fetchImpl }),
    environment: 'production',
    mode,
    readSecret: () => s.secret,
    saveSecret: (v) => {
      s.secret = v;
    },
    now: () => s.at,
  });
  s.rows = () => db.prepare('SELECT * FROM transactions ORDER BY date, id').all();
  s.balance = (accountId) => db.prepare('SELECT current_cents FROM balance_snapshots WHERE account_id = ? ORDER BY as_of_date DESC').pluck().get(accountId);
  /** Connects and adds every account as its guessed (or given) kind. */
  s.start = async (choice = () => ({})) => {
    const view = await s.feeds.connect({ token: SETUP_TOKEN });
    return s.feeds.choose({
      accounts: view.accounts.map((a) => ({ id: a.id, choice: 'new', kind: a.kind, owed_is_positive: a.owed_is_positive, ...choice(a) })),
    });
  };
  s.later = (ms) => {
    s.at += ms;
    return s.feeds.sync();
  };
  return s;
}

const checking = (transactions = [], extra) => feedAccount('A1', 'Everyday Checking (1234)', '1500.25', transactions, extra);
const card = (balance = '-200.10', transactions = []) => feedAccount('A2', 'Rewards Visa (9876)', balance, transactions);

const alerts = (s) => needsAttention(s.db, 'production', { today: new Date(s.at).toISOString().slice(0, 10) });
/** Adds a bank file to an account, the way the Import page does. */
function addFile(db, accountId, content) {
  const parsed = readFile({ filename: 'activity.csv', content });
  commitImport(db, { filename: 'activity.csv', content, parsed, plan: planImport(db, { accountId, parsed }) });
}

// ---------------------------------------------------------------------------
// Reading what SimpleFIN sends

test('amounts are read without losing a cent, and nonsense is refused', () => {
  const cases = { '-33293.43': -3329343, '1,234.5': 123450, '.07': 7, '12': 1200, '+3.10': 310, '-0.00': 0, '0.005': 1, 1.1: 110 };
  for (const [text, cents] of Object.entries(cases)) assert.equal(amountToCents(text), cents, text);
  for (const bad of ['', null, undefined, 'abc', '1.2.3', '-', '.', '1e5', '99999999999999999']) assert.equal(amountToCents(bad), null, String(bad));
});

test('kinds, last digits and balance signs are worked out', () => {
  const kind = (name, balance_cents = 100, extra = {}) => guessKind({ name, institution: 'Pretend Bank', balance_cents, ...extra });
  assert.equal(kind('High Yield Savings'), 'savings');
  assert.equal(kind('Everyday Checking'), 'checking');
  assert.equal(kind('Platinum Card'), 'credit_card');
  assert.equal(kind('Home Mortgage'), 'loan');
  assert.equal(kind('Roth IRA'), 'investment');
  assert.equal(kind('Account', 100, { holds_investments: true }), 'investment');
  assert.equal(kind('Account', -100), 'credit_card');
  assert.equal(lastDigits('Visa ...9876'), '9876');
  assert.equal(lastDigits('Checking (1234)'), '1234');
  assert.equal(lastDigits('Target Fund 2045'), null);

  const visa = { type: 'credit', kind: 'liability' };
  assert.equal(storedBalance(-20010, visa), 20010, 'what you owe usually arrives as negative');
  assert.equal(storedBalance(20010, visa, true), 20010, 'some banks send it as positive');
  assert.equal(storedBalance(500, visa), -500, 'a card in your favor');
  assert.equal(storedBalance(-900, { type: 'loan', kind: 'liability' }), 900);
  assert.equal(storedBalance(-900, { type: 'depository', kind: 'asset' }), -900, 'an overdrawn account');
});

test('a token can only lead to SimpleFIN itself', async () => {
  const { fake, feeds } = setup();
  let called = 0;
  const client = createSimpleFinClient({ fetchImpl: async () => { called++; return new Response('x'); } });
  for (const bad of ['', '   ', 'hello', btoa('http://beta-bridge.simplefin.org/claim/x'), btoa('https://evil.example/claim'), btoa('https://simplefin.org.evil.example/'), btoa('https://127.0.0.1/'), 'x'.repeat(5000)]) {
    await assert.rejects(client.claim(bad), { code: 'BAD_TOKEN' });
  }
  assert.equal(called, 0);
  // A redirect may not carry the key anywhere else either.
  const away = createSimpleFinClient({ fetchImpl: async () => { called++; return new Response('', { status: 302, headers: { location: 'https://evil.example/' } }); } });
  await assert.rejects(away.fetchAccounts(ACCESS_URL), { code: 'FEED_UNAVAILABLE' });
  assert.equal(called, 1);
  await assert.rejects(feeds.connect({ token: 'hello' }), { code: 'BAD_TOKEN', status: 400 });
  assert.equal(fake.requests.length, 0);
});

// ---------------------------------------------------------------------------
// Connecting

test('one token brings in the chosen accounts, balances and transactions', async () => {
  const s = setup({
    accounts: [
      checking([feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE', { payee: 'Grocery Store', mcc: '5411' }), feedTxn('t2', '2026-11-01', '2000', 'PAYROLL')]),
      card('-200.10', [feedTxn('t1', '2026-12-17', '-15', 'CORNER CAFE')]),
      feedAccount('A3', 'Old savings', '10'),
      { ...feedAccount('A4', 'Bonus points', '52000'), currency: 'https://points.example/miles' },
    ],
  });
  const first = await s.feeds.connect({ token: `  ${SETUP_TOKEN.slice(0, 20)}\n${SETUP_TOKEN.slice(20)} ` });
  assert.equal(first.connected, true);
  assert.equal(first.accounts.length, 4);
  assert.ok(first.accounts.every((a) => a.choice === 'waiting'));
  assert.equal(s.db.prepare('SELECT COUNT(*) FROM accounts').pluck().get(), 0, 'nothing is added until the person chooses');
  assert.ok(!JSON.stringify(first).includes(FEED_SECRET));

  const by = Object.fromEntries(first.accounts.map((a) => [a.name, a]));
  assert.equal(by['Bonus points'].is_money, false);
  await assert.rejects(s.feeds.choose({ accounts: [{ id: by['Bonus points'].id, choice: 'new', kind: 'checking' }] }), /points or miles/);

  const done = await s.feeds.choose({
    accounts: [
      { id: by['Everyday Checking (1234)'].id, choice: 'new', kind: 'checking' },
      { id: by['Rewards Visa (9876)'].id, choice: 'new', kind: 'credit_card' },
      { id: by['Old savings'].id, choice: 'skip' },
      { id: by['Bonus points'].id, choice: 'skip' },
    ],
  });
  assert.equal(done.result.ok, true);
  assert.equal(done.result.added, 3);
  const accounts = s.db.prepare('SELECT * FROM accounts ORDER BY id').all();
  assert.deepEqual(accounts.map((a) => [a.name, a.type, a.kind, a.mask, a.manual_institution]), [
    ['Everyday Checking (1234)', 'depository', 'asset', '1234', 'Pretend Bank'],
    ['Rewards Visa (9876)', 'credit', 'liability', '9876', 'Pretend Bank'],
  ]);
  assert.equal(s.balance(accounts[0].id), 150025);
  assert.equal(s.balance(accounts[1].id), 20010, 'a card stores what is owed as positive');
  // The two accounts both have a transaction called t1.
  const rows = s.rows();
  assert.equal(rows.length, 3);
  const grocery = rows.find((r) => r.description === 'GROCERY STORE');
  assert.equal(grocery.amount_cents, -4210);
  assert.equal(grocery.merchant_name, 'Grocery Store');
  assert.equal(grocery.category_primary, 'FOOD_AND_DRINK');

  const [conn] = listConnections(s.db, 'production');
  assert.equal(conn.provider, 'simplefin');
  assert.equal(conn.account_count, 2);
  assert.equal(s.db.prepare('SELECT access_token FROM connections').pluck().get(), '', 'the key is never in the database');
});

test('a used token gives one clear message, and a wrong one changes nothing', async () => {
  const s = setup({ accounts: [checking()] });
  s.fake.claimed = true;
  await assert.rejects(s.feeds.connect({ token: SETUP_TOKEN }), (err) => err.code === 'TOKEN_USED' && err.status === 409 && /Make a new one/.test(err.message));
  assert.equal(s.secret, null);
  assert.equal(s.feeds.view().connection_id, null);
});

test('a claimed token is kept when the accounts cannot be listed right away', async () => {
  const s = setup({ accounts: [checking()] });
  s.fake.status = 500;
  await assert.rejects(s.feeds.connect({ token: SETUP_TOKEN }), { code: 'FEED_UNAVAILABLE' });
  assert.equal(s.secret, ACCESS_URL, 'the token is spent, so its key must not be lost');
  s.fake.status = 200;
  const view = await s.feeds.connect({});
  assert.equal(view.accounts.length, 1);
  assert.equal(view.error_help, null);
});

test('real banks do not mix with made-up ones in practice mode', async () => {
  const s = setup({ mode: 'sandbox' });
  assert.equal(s.feeds.view().available, false);
  await assert.rejects(s.feeds.connect({ token: SETUP_TOKEN }), { code: 'PRACTICE_MODE' });
  assert.equal(s.fake.claimed, false);
});

// ---------------------------------------------------------------------------
// Syncing

test('syncing again adds only what is new, and follows a pending charge until it posts', async () => {
  const pending = { id: 'p1', posted: 0, transacted_at: epoch('2026-12-19'), pending: true, amount: '-30.00', description: 'BISTRO' };
  const s = setup({ accounts: [checking([feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE'), pending, { ...pending, id: 'p2', amount: '-9.99', description: 'HOLD' }])] });
  await s.start();
  assert.deepEqual(s.rows().map((r) => r.pending), [0, 1, 1]);
  const bistro = s.rows().find((r) => r.description === 'BISTRO').id;

  let [r] = await s.later(DAY);
  assert.deepEqual([r.added, r.modified, r.removed], [0, 0, 0]);

  // One posts under a new id two days later; the hold just goes away.
  s.fake.accounts[0].transactions = [feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE'), feedTxn('n1', '2026-12-21', '-30.00', 'BISTRO 0042'), feedTxn('n2', '2026-12-21', '-5', 'COFFEE')];
  [r] = await s.later(DAY);
  assert.deepEqual([r.added, r.modified, r.removed], [1, 1, 1]);
  const posted = s.rows().find((row) => row.description === 'BISTRO 0042');
  assert.equal(posted.id, bistro, 'the same row, so corrections and notes on it stay');
  assert.equal(posted.pending, 0);
  assert.equal(s.rows().length, 3);
});

test('two equal charges on one day are both kept', async () => {
  const s = setup({ accounts: [checking([feedTxn('a', '2026-12-18', '-2.75', 'BUS FARE'), feedTxn('b', '2026-12-18', '-2.75', 'BUS FARE')])] });
  await s.start();
  await s.later(DAY);
  assert.equal(s.rows().length, 2);
});

test('it stays inside the daily limit and does not ask twice in a few minutes', async () => {
  const s = setup({ accounts: [checking([feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE')])] });
  await s.start();
  const before = s.fake.requests.length;
  assert.ok(before <= 5, `the first connection used ${before} requests`);
  for (const q of s.fake.requests.filter((x) => !x.balancesOnly)) assert.ok(q.to - q.from <= 45 * 86_400, 'no more than 45 days at once');

  const [quick] = await s.later(MINUTE);
  assert.match(quick.note, /few minutes ago/);
  assert.equal(s.fake.requests.length, before);

  // Even someone pressing Sync all day long.
  let last;
  for (let i = 0; i < 40; i++) [last] = await s.later(31 * MINUTE);
  assert.equal(s.fake.requests.length, SIMPLEFIN.requestsPerDay);
  assert.equal(last.ok, true);
  assert.match(last.note, /today's are used up/);
  await assert.rejects(s.feeds.connect({}), { code: 'DAILY_LIMIT', status: 429 });

  [last] = await s.later(DAY);
  assert.equal(last.note, undefined, 'it starts again by itself');
  assert.equal(s.fake.requests.length, SIMPLEFIN.requestsPerDay + 1);
});

test('time away is filled in, and pulling history goes further back', async () => {
  const s = setup({ accounts: [checking([feedTxn('t1', '2026-12-18', '-1', 'FIRST')])] });
  await s.start();
  s.fake.accounts[0].transactions.push(feedTxn('gap', '2027-01-05', '-2', 'WHILE AWAY'), feedTxn('old', '2026-03-01', '-3', 'LONG AGO'), feedTxn('mid', '2026-07-01', '-3', 'MIDDLE'));
  await s.later(100 * DAY);
  assert.deepEqual(s.rows().map((r) => r.description), ['FIRST', 'WHILE AWAY']);
  await s.feeds.sync({ connectionId: s.feeds.view().connection_id, fullHistory: true });
  assert.ok(s.rows().some((r) => r.description === 'MIDDLE'));
});

test('ended access, an ended subscription and a bank sign-in each say one thing to do', async () => {
  const s = setup({ accounts: [checking([feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE')]), card()] });
  await s.start();
  const help = () => s.feeds.view().error_help;

  s.fake.status = 402;
  let [r] = await s.later(DAY);
  assert.equal(r.ok, false);
  assert.match(help().title, /subscription has ended/);

  s.fake.status = 200;
  s.fake.errlist = [{ code: 'con.auth', msg: 'Sign in again', conn_id: 'C1' }];
  [r] = await s.later(DAY);
  assert.equal(r.ok, true, 'the other banks still update');
  assert.match(help().title, /Pretend Bank needs you to sign in again/);
  assert.ok(alerts(s).items.some((i) => /sign in/i.test(`${i.title} ${i.detail}`)));

  s.fake.errlist = [];
  s.fake.status = 403;
  [r] = await s.later(DAY);
  assert.equal(r.status, 'needs_reauth');
  assert.match(help().title, /new setup token/);

  // A new token picks up where it left off, with the same accounts.
  s.fake.status = 200;
  s.fake.claimed = false;
  const view = await s.feeds.connect({ token: SETUP_TOKEN });
  assert.equal(view.error_help, null);
  assert.ok(view.accounts.every((a) => a.choice === 'added'));
  await s.later(DAY);
  assert.equal(s.rows().length, 1);

  s.fake.offline = true;
  [r] = await s.later(DAY);
  assert.match(r.error, /Could not reach SimpleFIN/);
  assert.ok(!JSON.stringify([r, s.db.prepare('SELECT * FROM sync_runs').all(), s.db.prepare('SELECT * FROM connections').all()]).includes(FEED_SECRET));
});

// ---------------------------------------------------------------------------
// Accounts that are already here

test('an account kept with bank files is recognized, and nothing in it is counted twice', async () => {
  const db = openDatabase(':memory:');
  const mine = addFileAccount(db, { name: 'My checking', kind: 'checking', institution: 'Pretend Bank', mask: '1234', balance: 100 }, { today: '2026-12-19' });
  addFile(db, mine, 'Date,Description,Amount\n2026-12-17,Grocery store purchase,-42.10\n2026-12-10,Bus fare,-2.75\n2026-12-10,Bus fare,-2.75\n2026-12-01,Only in the file,-7.00\n');
  const inFile = db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
  assert.equal(inFile, 4);

  const s = setup({
    db,
    accounts: [checking([
      feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE'),
      feedTxn('b1', '2026-12-10', '-2.75', 'BUS FARE'),
      feedTxn('b2', '2026-12-11', '-2.75', 'BUS FARE'),
      feedTxn('b3', '2026-12-11', '-2.75', 'BUS FARE'),
      feedTxn('x', '2026-12-19', '-8', 'NEW ONE'),
    ])],
  });
  const view = await s.feeds.connect({ token: SETUP_TOKEN });
  assert.equal(view.accounts[0].matches_own, mine);
  await s.feeds.choose({ accounts: [{ id: view.accounts[0].id, choice: 'existing', account_id: mine }] });
  assert.equal(db.prepare('SELECT COUNT(*) FROM accounts').pluck().get(), 1);
  assert.equal(s.rows().length, 6, 'four from the file, plus a third bus ride and the new one');
  assert.equal(s.balance(mine), 150025);

  // The other way round: a file added later repeats what the feed brought.
  addFile(db, mine, 'Date,Description,Amount\n2026-12-19,New one at the shop,-8.00\n');
  assert.equal(s.rows().length, 6);
});

test('two accounts here cannot be merged into one, and currencies must match', async () => {
  const db = openDatabase(':memory:');
  const euro = addFileAccount(db, { name: 'Euro', kind: 'checking', balance: 5 });
  db.prepare("UPDATE accounts SET currency = 'EUR' WHERE id = ?").run(euro);
  const usd = addFileAccount(db, { name: 'Dollar', kind: 'checking', balance: 5 });
  const s = setup({ db, accounts: [checking(), feedAccount('A5', 'Second', '3')] });
  const { accounts: [a, b] } = await s.feeds.connect({ token: SETUP_TOKEN });
  const pick = (feed, id) => ({ id: feed.id, choice: 'existing', account_id: id });
  await assert.rejects(s.feeds.choose({ accounts: [pick(a, euro)] }), /EUR/);
  await assert.rejects(s.feeds.choose({ accounts: [pick(a, usd), pick(b, usd)] }), /Pick which/);
  assert.equal(s.feeds.view().accounts.filter((x) => x.choice === 'added').length, 0, 'all or nothing');
});

test('a card that sends what you owe as positive can be put right later', async () => {
  const s = setup({ accounts: [card('200.10')] });
  const view = await s.start();
  const account = s.db.prepare('SELECT * FROM accounts').get();
  assert.equal(s.balance(account.id), 20010);
  await s.feeds.choose({ accounts: [{ id: view.accounts[0].id, kind: 'credit_card', owed_is_positive: false }] });
  assert.equal(s.balance(account.id), -20010);
  await s.feeds.choose({ accounts: [{ id: view.accounts[0].id, kind: 'checking', owed_is_positive: false }] });
  assert.equal(s.balance(account.id), 20010);
  assert.equal(s.db.prepare('SELECT kind FROM accounts').pluck().get(), 'asset');
});

test('a bank added later waits for a choice and raises an alert', async () => {
  const s = setup({ accounts: [checking()] });
  await s.start();
  s.fake.accounts.push(card());
  const [r] = await s.later(DAY);
  assert.match(r.note, /a new account/);
  assert.equal(s.db.prepare('SELECT COUNT(*) FROM accounts').pluck().get(), 1);
  assert.ok(alerts(s).items.some((i) => /SimpleFIN/.test(`${i.title} ${i.detail}`)));
});

test('disconnecting forgets the key and keeps or deletes the history', async () => {
  for (const keepHistory of [true, false]) {
    const s = setup({ accounts: [checking([feedTxn('t1', '2026-12-18', '-42.10', 'GROCERY STORE')])] });
    await s.start();
    const id = s.feeds.view().connection_id;
    assert.equal(await s.feeds.remove(id + 1), null);
    const r = await s.feeds.remove(id, { keepHistory });
    assert.match(r.finish_at, /simplefin/);
    assert.equal(s.secret, null);
    assert.equal(s.rows().length, keepHistory ? 1 : 0);
    assert.equal(s.feeds.view().connected, false);
    if (!keepHistory) continue;
    // Connecting again finds the account that stayed.
    s.fake.claimed = false;
    const view = await s.feeds.connect({ token: SETUP_TOKEN });
    assert.ok(view.accounts[0].matches_own);
    await s.feeds.choose({ accounts: [{ id: view.accounts[0].id, choice: 'existing', account_id: view.accounts[0].matches_own }] });
    assert.equal(s.rows().length, 1);
  }
});

// ---------------------------------------------------------------------------
// The whole app

test('the running app: no file edited, no restart, and the key stays in settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-feeds-'));
  const fake = createFakeSimpleFin({ accounts: [checking([feedTxn('t1', new Date().toISOString().slice(0, 10), '-42.10', 'GROCERY STORE')])] });
  const { result: answers, logs } = await captureLogs(async () => {
    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', WEB_PUBLIC_PORT: '0', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
      bankFeedProvider: createSimpleFinClient({ fetchImpl: fake.fetchImpl }),
    });
    const all = [];
    try {
      await runtime.start();
      const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
      const call = async (url, body) => {
        const res = await fetch(base + url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
        const text = await res.text();
        all.push(text);
        return { status: res.status, ...JSON.parse(text) };
      };
      assert.equal((await call('/api/setup/simplefin')).connected, false);
      const bad = await call('/api/setup/simplefin/connect', { token: 'nope' });
      assert.deepEqual([bad.status, bad.code], [400, 'BAD_TOKEN']);
      const view = await call('/api/setup/simplefin/connect', { token: SETUP_TOKEN });
      const done = await call('/api/setup/simplefin/accounts', { accounts: [{ id: view.accounts[0].id, choice: 'new', kind: 'checking' }] });
      assert.equal(done.result.added, 1);
      const status = await call('/api/status');
      assert.equal(status.capabilities.bankFeeds, true);
      assert.equal(status.connections[0].institution_name, 'SimpleFIN');
      assert.match((await call('/api/sync', {})).results[0].note, /few minutes ago/);
      assert.ok(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').includes(FEED_SECRET), 'the key is kept in settings.json');
      await call(`/api/connections/${status.connections[0].id}/remove`, { keepHistory: true });
      assert.ok(!fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').includes(FEED_SECRET), 'and forgotten on disconnect');
    } finally {
      await runtime.stop();
    }
    return all;
  });
  assert.ok(![...answers, ...logs].some((t) => t.includes(FEED_SECRET)));
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, f);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes(FEED_SECRET), `${f} must not hold the key`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('away from home, connecting asks for the password again', async () => {
  const { db, feeds } = setup();
  const app = createApp({
    db, plaid: createFakePlaid(), bankFeeds: feeds,
    routes: [createBankFeedRoutes({ bankFeeds: feeds, isRemoteRequest: () => true, isRecentSignIn: () => false })],
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/setup/simplefin/connect`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: SETUP_TOKEN }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'REAUTH_REQUIRED');
  } finally {
    server.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import { AttentionError, needsAttention, putAway, restoreAll, saveAttentionSettings } from '../src/services/attention.js';
import { addScheduledPayment } from '../src/services/upcoming.js';
import { correctTransaction } from '../src/services/corrections.js';
import { addDays } from '../src/services/classification.js';
import { localDate } from '../src/services/sync.js';
import { seedDemo } from '../src/sample/seed.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const TODAY = '2026-11-20';

/** One checking account ($5,000) and one card at a bank that keeps up, all invented. */
function setup() {
  const db = openDatabase(':memory:');
  const conn = Number(db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, last_synced_at)
    VALUES ('plaid', 'production', 'item', 'tok', 'Pretend Bank', ?)`).run('2026-12-31 08:00:00').lastInsertRowid);
  const account = (name, type, subtype, kind) => Number(db.prepare(
    `INSERT INTO accounts (connection_id, provider_account_id, name, nickname, type, subtype, kind) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(conn, name, name, name, type, subtype, kind).lastInsertRowid);
  const checking = account('Checking', 'depository', 'checking', 'asset');
  const card = account('Card', 'credit', 'credit card', 'liability');
  const balance = (id, date, dollars, { available = null, limit = null } = {}) =>
    db.prepare(`INSERT OR REPLACE INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, credit_limit_cents) VALUES (?, ?, ?, ?, ?)`)
      .run(id, date, Math.round(dollars * 100), available == null ? null : Math.round(available * 100), limit == null ? null : limit * 100);
  balance(checking, TODAY, 5000);
  balance(card, TODAY, 100, { limit: 1000 });
  let n = 0;
  const tx = (date, dollars, name, { account: a = checking, primary = null } = {}) =>
    db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary)
      VALUES (?, 'plaid', ?, ?, ?, ?, ?, ?)`).run(a, `t${n++}`, date, Math.round(dollars * 100), name, name, primary);
  const get = (today = TODAY) => needsAttention(db, 'production', { today });
  const titles = (today) => get(today).items.map((i) => i.title);
  return { db, conn, checking, card, balance, tx, get, titles };
}

test('a bill due soon shows once, stays away when dismissed, and the next one shows again', () => {
  const { db, tx, get, titles } = setup();
  for (const d of ['2026-08-22', '2026-09-22', '2026-10-22']) tx(d, -60, 'Fiberlink', { primary: 'RENT_AND_UTILITIES' });
  assert.deepEqual(titles('2026-11-18'), [], 'four days ahead is too early for a bill');
  const [bill] = get().items;
  assert.equal(bill.title, 'Fiberlink is due in 2 days');
  assert.equal(bill.detail, '$60.00');

  putAway(db, { key: bill.key }, { today: TODAY });
  assert.deepEqual(titles(), []);
  assert.deepEqual(titles('2026-11-22'), [], 'the same bill stays away');
  assert.equal(get().put_away_count, 1);

  tx('2026-11-22', -60, 'Fiberlink', { primary: 'RENT_AND_UTILITIES' });
  assert.equal(get('2026-11-23').put_away_count, 0, 'paid, so there is nothing to bring back');
  assert.deepEqual(titles('2026-12-21'), ['Fiberlink is due tomorrow'], 'next month is a new event');
});

test('snoozed alerts come back on their day; bring back restores everything', () => {
  const { db, get, titles } = setup();
  addScheduledPayment(db, { name: 'Property tax', amount: '900', frequency: 'once', first_date: '2026-11-22' });
  const { until } = putAway(db, { key: get().items[0].key, snooze: true }, { today: TODAY });
  assert.equal(until, '2026-11-21');
  assert.deepEqual(titles(), []);
  assert.deepEqual(titles('2026-11-21'), ['Property tax is due tomorrow']);
  restoreAll(db);
  assert.deepEqual(titles(), ['Property tax is due in 2 days']);
});

test('card payments: due, overdue, and quiet once the minimum is paid', () => {
  const { db, card, get, titles } = setup();
  const details = (due, over, paid = null) => db.prepare(`INSERT OR REPLACE INTO credit_card_details
    (account_id, minimum_payment_cents, last_statement_balance_cents, last_statement_issue_date, next_payment_due_date, is_overdue, last_payment_amount_cents, last_payment_date)
    VALUES (?, 3500, 120000, '2026-10-28', ?, ?, ?, ?)`).run(card, due, over, paid && 3500, paid);
  details('2026-11-24', 0);
  assert.deepEqual(titles(), ['Card payment is due in 4 days']);
  assert.equal(get().items[0].detail, '$35.00 minimum · $1,200.00 statement');
  putAway(db, { key: get().items[0].key }, { today: TODAY });

  details('2026-11-24', 1);
  assert.deepEqual(titles('2026-11-26'), ['Card payment is overdue'], 'overdue is a new event');
  details('2026-11-24', 0, '2026-11-19');
  assert.deepEqual(titles(), []);
});

test('low balance: below the limit, not enough for a bill, and one alert per dip', () => {
  const { db, checking, balance, tx, get, titles } = setup();
  tx('2026-11-15', -20, 'Corner Grocery', { primary: 'FOOD_AND_DRINK' });
  balance(checking, '2026-11-17', 400);
  balance(checking, TODAY, 400, { available: 80 });
  assert.deepEqual(titles(), ['Checking is running low']);
  assert.equal(get().items[0].detail, '$80.00 available');
  putAway(db, { key: get().items[0].key }, { today: TODAY });
  balance(checking, '2026-11-21', 60);
  assert.deepEqual(titles('2026-11-21'), [], 'still the same dip');
  balance(checking, '2026-11-22', 900);
  balance(checking, '2026-11-23', 50);
  assert.deepEqual(titles('2026-11-23'), ['Checking is running low'], 'a new dip');
  assert.deepEqual(titles('2026-12-15'), [], 'no guessing from an old balance');

  db.prepare('DELETE FROM balance_snapshots WHERE as_of_date > ?').run(TODAY);
  for (const d of ['2026-08-25', '2026-09-25', '2026-10-25']) tx(d, -1500, 'Hilltop Rentals', { primary: 'RENT_AND_UTILITIES' });
  balance(checking, TODAY, 700);
  assert.deepEqual(titles(), ['Checking may not cover Hilltop Rentals']);
  assert.equal(get().items[0].detail, '$700.00 available · $1,500.00 due Nov 25');

  // Pay that lands first covers it.
  for (const d of ['2026-09-10', '2026-09-24', '2026-10-08', '2026-10-22', '2026-11-05', '2026-11-19']) tx(d, 1000, 'Brightworks', { primary: 'INCOME' });
  assert.deepEqual(titles(), ['Checking may not cover Hilltop Rentals'], 'payday is after the rent');
  db.prepare(`UPDATE transactions SET date = date(date, '-9 days') WHERE merchant_name = 'Brightworks'`).run(); // next one Nov 24
  assert.deepEqual(titles(), []);
});

test('an account with no recent activity is not called low', () => {
  const { checking, balance, titles } = setup();
  balance(checking, TODAY, 0);
  assert.deepEqual(titles(), []);
});

test('banks: sign in again, stopped, and late; a good sync ends the event', () => {
  const { db, conn, get, titles } = setup();
  const set = (status, synced) => db.prepare('UPDATE connections SET status = ?, last_synced_at = ? WHERE id = ?').run(status, synced, conn);
  set('needs_reauth', '2026-11-20 01:00:00');
  assert.deepEqual(titles(), ['Pretend Bank needs you to sign in again']);
  putAway(db, { key: get().items[0].key }, { today: TODAY });
  assert.deepEqual(titles(), []);
  set('active', '2026-11-20 09:00:00');
  assert.deepEqual(titles(), []);
  set('needs_reauth', '2026-11-20 09:00:00');
  assert.equal(titles().length, 1, 'a later outage is a new event');

  set('error', '2026-11-19 09:00:00');
  assert.deepEqual(titles(), [], 'one failed day can fix itself');
  set('error', '2026-11-17 09:00:00');
  assert.deepEqual(titles(), ['Pretend Bank stopped updating']);
  set('active', '2026-11-10 09:00:00');
  assert.deepEqual(titles(), ['Pretend Bank has not updated for 10 days']);
  assert.equal(get().items[0].action.kind, 'sync');
});

test('a balance from a file that is over a month old asks for a newer file', () => {
  const { db, balance, get, titles } = setup();
  const id = Number(db.prepare(`INSERT INTO accounts (name, nickname, type, subtype, kind) VALUES ('Old savings', 'Old savings', 'depository', 'savings', 'asset')`).run().lastInsertRowid);
  balance(id, '2026-11-01', 50);
  assert.deepEqual(titles(), []);
  assert.deepEqual(titles('2026-12-10'), ['Old savings has an old balance']);
  assert.equal(get('2026-12-10').items[0].action.hash, '#/import');
  putAway(db, { key: get('2026-12-10').items[0].key }, { today: '2026-12-10' });
  assert.deepEqual(titles('2026-12-20'), []);
});

test('another currency keeps its own sign, and the dollar limit is not used for it', () => {
  const { db, balance, get, titles } = setup();
  const id = Number(db.prepare(`INSERT INTO accounts (name, nickname, type, subtype, kind, currency) VALUES ('Euro', 'Euro', 'depository', 'checking', 'asset', 'EUR')`).run().lastInsertRowid);
  db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, currency, description) VALUES (?, 'import', 'e1', '2026-11-15', -90000, 'EUR', 'Reise')`).run(id);
  balance(id, TODAY, 40);
  assert.deepEqual(titles(), []);
  balance(id, TODAY, -40);
  assert.deepEqual(titles(), ['Euro is below zero']);
  assert.equal(get().items[0].detail, '-€40.00 balance');
});

test('a price rise shows for a steady bill, not for one that varies', () => {
  const { card, tx, get, titles } = setup();
  for (const [d, a] of [['2026-08-05', 15.99], ['2026-09-05', 15.99], ['2026-10-05', 15.99], ['2026-11-05', 17.99]]) tx(d, -a, 'Streamly', { account: card, primary: 'ENTERTAINMENT' });
  for (const [d, a] of [['2026-08-09', 88], ['2026-09-09', 97], ['2026-10-09', 91], ['2026-11-09', 104]]) tx(d, -a, 'Metro Power', { primary: 'RENT_AND_UTILITIES' });
  assert.deepEqual(titles(), ['Streamly went up by $2.00']);
  assert.equal(get().items[0].detail, '$15.99 to $17.99 a month');
  assert.match(get().items[0].action.hash, /text=Streamly/);
  assert.deepEqual(titles('2026-12-28'), [], 'old news after a while');
});

test('a large charge uses the corrected name, and goes away when marked as not spending', () => {
  const { db, tx, get, titles } = setup();
  tx('2026-08-20', -40, 'Corner Grocer', { primary: 'FOOD_AND_DRINK' });
  const id = Number(tx('2026-11-18', -900, 'SQ 4471 OAKLINE', { primary: 'GENERAL_MERCHANDISE' }).lastInsertRowid);
  correctTransaction(db, 'production', id, { merchant_name: 'Oakline Furniture' });
  assert.equal(get().items[0].detail, 'Oakline Furniture on Nov 18');
  correctTransaction(db, 'production', id, { category: 'NOT_SPENDING' });
  assert.deepEqual(titles(), []);
});

test('a card near its limit, and a large one-off charge', () => {
  const { card, balance, tx, titles } = setup();
  balance(card, TODAY, 940, { limit: 1000 });
  assert.deepEqual(titles(), ['Card is close to its limit']);
  balance(card, TODAY, 1100, { limit: 1000 });
  assert.deepEqual(titles(), ['Card is over its limit']);
  balance(card, TODAY, 100, { limit: 1000 });

  tx('2026-11-18', -850, 'Oak Furniture', { account: card, primary: 'GENERAL_MERCHANDISE' });
  assert.deepEqual(titles(), [], 'too little history to call anything unusual');
  tx('2026-08-20', -20, 'Corner Grocery', { primary: 'FOOD_AND_DRINK' });
  tx('2026-10-20', -400, 'Tire Shop', { account: card, primary: 'TRANSPORTATION' });
  tx('2026-11-19', -3000, 'Transfer to savings', { primary: 'TRANSFER_OUT' });
  assert.deepEqual(titles(), ['Large charge: $850.00']);
  tx('2026-10-21', -800, 'Dentist', { account: card, primary: 'MEDICAL' });
  assert.deepEqual(titles(), [], 'not unusual next to other charges');
});

test('kinds can be turned off, the low limit can change, and bad input is refused', () => {
  const { db, checking, balance, tx, get, titles } = setup();
  tx('2026-11-15', -20, 'Corner Grocery');
  balance(checking, TODAY, 180);
  assert.deepEqual(titles(), []);
  saveAttentionSettings(db, { off: [], low_balance: '$1,250.50' });
  assert.deepEqual(titles(), ['Checking is running low']);
  saveAttentionSettings(db, { off: ['low_balance'], low_balance: '1250.50' });
  assert.deepEqual(titles(), []);
  assert.equal(get().kinds.find((k) => k.kind === 'low_balance').on, false);
  for (const bad of [{}, { off: ['nope'], low_balance: '1' }, { off: ['constructor'], low_balance: '1' }, { off: [], low_balance: 'lots' }, { off: [], low_balance: '-5' }]) {
    assert.throws(() => saveAttentionSettings(db, bad), AttentionError);
  }
  for (const key of [undefined, 5, '', 'nope|1', 'toString|1', `bank|${'x'.repeat(500)}`]) assert.throws(() => putAway(db, { key }), AttentionError);

  // The saved list never outgrows its row; the newest entries win.
  for (let i = 0; i < 60; i++) putAway(db, { key: `bank|${i}|${'x'.repeat(300)}` }, { today: TODAY });
  const { away } = JSON.parse(db.prepare(`SELECT value_json FROM ui_settings WHERE key = 'attention'`).pluck().get());
  assert.ok(Object.keys(away).at(-1).startsWith('bank|59|'));
  // Damaged settings fall back to the defaults instead of breaking the page.
  db.prepare(`UPDATE ui_settings SET value_json = '{"off":3,"away":[],"low_balance_cents":"x"}' WHERE key = 'attention'`).run();
  assert.equal(get().low_balance_cents, 10000);
});

test('Overview panel: three at most, later, dismiss, bring back and choose alerts', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: 'production' });
  const today = localDate();
  for (const [i, name] of ['Water', 'Gas', 'Phone', 'Trash'].entries()) {
    addScheduledPayment(db, { name: `Pretend ${name}`, amount: String(41 + i * 7), frequency: 'once', first_date: addDays(today, 1) });
  }
  const server = createApp({ db, plaid: createFakePlaid({ env: 'production' }) }).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/overview` });
  const count = `document.querySelectorAll('#at-list .at-card').length`;
  await cdp.waitFor(`${count} === 3`);
  assert.equal(await cdp.evalJs('document.documentElement.scrollWidth > window.innerWidth'), false);
  assert.equal(await cdp.evalJs(`document.querySelectorAll('.at-card:first-child .primary').length`), 1);

  const total = needsAttention(db, 'production').items.length;
  await cdp.evalJs(`document.getElementById('at-more').click()`);
  await cdp.waitFor(`${count} === ${total}`);
  await cdp.evalJs(`document.querySelector('.at-card [aria-label^="Dismiss"]').click()`);
  await cdp.waitFor(`${count} === ${total - 1}`);
  await cdp.evalJs(`document.querySelector('.at-card [aria-label^="Remind me later"]').click()`);
  await cdp.waitFor(`document.getElementById('at-restore').textContent === 'Bring back 2 hidden'`);
  await cdp.evalJs(`document.getElementById('at-restore').click()`);
  await cdp.waitFor(`${count} === ${total} && document.getElementById('at-restore').hidden`);

  await cdp.evalJs(`document.getElementById('at-choose').click()`);
  await cdp.waitFor(`document.getElementById('ask').open`);
  await cdp.evalJs(`document.querySelectorAll('#ask input[type=checkbox]').forEach((c) => { c.checked = false; }); document.getElementById('ask-ok').click()`);
  await cdp.waitFor(`!document.getElementById('at-empty').hidden && ${count} === 0`);

  // One account picked: the panel is about everything, so it steps aside.
  await cdp.evalJs(`location.hash = '#/overview?scope=cards'`);
  await cdp.waitFor(`document.getElementById('ov-attention').hidden`);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

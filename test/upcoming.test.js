import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import {
  UpcomingError,
  addScheduledPayment,
  deleteScheduledPayment,
  hideRecurring,
  unhideRecurring,
  upcomingPayments,
  updateScheduledPayment,
} from '../src/services/upcoming.js';
import { correctTransaction, saveRule } from '../src/services/corrections.js';
import { seedDemo } from '../demo/seed.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';
import { exportPortableSnapshot, PORTABLE_TABLES } from '../src/services/backupPortable.js';

const TODAY = '2026-11-20';

/** A database with one synced checking account and one card, all invented. */
function setup({ synced = '2026-11-20 08:00:00' } = {}) {
  const db = openDatabase(':memory:');
  const conn = db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, last_synced_at)
    VALUES ('plaid', 'production', 'item', 'tok', 'Pretend Bank', ?)`).run(synced).lastInsertRowid;
  const account = (name, type, kind, balance) => {
    const id = Number(db.prepare(`INSERT INTO accounts (connection_id, provider_account_id, name, type, kind) VALUES (?, ?, ?, ?, ?)`)
      .run(conn, name, name, type, kind).lastInsertRowid);
    db.prepare('INSERT INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, ?, ?)').run(id, TODAY, balance);
    return id;
  };
  const checking = account('Checking', 'depository', 'asset', 100000);
  const card = account('Card', 'credit', 'liability', 50000);
  let n = 0;
  const tx = (date, dollars, name, { account: a = checking, primary = null, detailed = null, merchant = name } = {}) =>
    db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary, category_detailed)
      VALUES (?, 'plaid', ?, ?, ?, ?, ?, ?, ?)`).run(a, `t${n++}`, date, Math.round(dollars * 100), name, merchant, primary, detailed);
  const get = (opts = {}) => upcomingPayments(db, 'production', { today: TODAY, ...opts });
  return { db, checking, card, tx, get };
}
const names = (u) => u.recurring.map((r) => r.name);
const dates = (u, name) => u.items.filter((i) => i.name === name).map((i) => `${i.date} ${i.status}`);

test('a monthly bill is found, ticked off when paid, and expected next month', () => {
  const { tx, get } = setup();
  for (const d of ['2026-08-03', '2026-09-01', '2026-10-01', '2026-10-30']) tx(d, -1500, 'Hilltop Rentals', { primary: 'RENT_AND_UTILITIES' });
  // Rent for November posted early (Oct 30): the next one is Dec 1, not Nov 1.
  assert.deepEqual(dates(get(), 'Hilltop Rentals'), []);
  assert.deepEqual(dates(get({ month: '2026-10' }), 'Hilltop Rentals'), ['2026-10-01 paid', '2026-10-30 paid']);
  assert.deepEqual(dates(get({ month: '2026-12' }), 'Hilltop Rentals'), ['2026-12-01 expected']);
  const [r] = get().recurring;
  assert.equal(r.frequency, 'monthly');
  assert.equal(r.monthly_cents, 150000);
});

test('a bill on the 31st lands on the last day of shorter months', () => {
  const { tx, get } = setup();
  for (const d of ['2026-07-31', '2026-08-31', '2026-09-30', '2026-10-31']) tx(d, -40, 'Gymnasium One', { primary: 'PERSONAL_CARE' });
  assert.deepEqual(dates(get(), 'Gymnasium One'), ['2026-11-30 expected']);
  assert.deepEqual(dates(get({ month: '2027-02' }), 'Gymnasium One'), ['2027-02-28 expected']);
});

test('corrected categories and names reach the calendar, and a renamed bill stays removed', () => {
  const { db, tx, get } = setup();
  const days = ['2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05'];
  for (const d of days) tx(d, -25, 'PLUMTREE 88', { primary: 'GENERAL_SERVICES' });
  assert.equal(get().recurring[0].kind, 'bill');

  const { rule } = saveRule(db, { match_field: 'merchant', match_value: 'PLUMTREE 88', category: 'ENTERTAINMENT_VIDEO_GAMES', merchant_name: 'Plum games' });
  const [r] = get().recurring;
  assert.deepEqual([r.name, r.kind], ['Plum games', 'subscription']);

  hideRecurring(db, { key: r.key, name: r.name });
  saveRule(db, { match_field: 'merchant', match_value: 'PLUMTREE 88', category: 'ENTERTAINMENT_VIDEO_GAMES', merchant_name: 'Plum' }, { id: rule.id });
  assert.deepEqual(names(get()), []);
  unhideRecurring(db, r.key);
  assert.deepEqual(names(get()), ['Plum']);

  for (const { id } of db.prepare('SELECT id FROM transactions').all()) correctTransaction(db, 'production', id, { category: 'NOT_SPENDING' });
  assert.deepEqual(names(get()), [], 'not spending: left out');
});

test('shopping habits, transfers, interest and refunds are not bills', () => {
  const { tx, get, card } = setup();
  const days = ['2026-08-05', '2026-09-05', '2026-10-05', '2026-11-05'];
  days.forEach((d, i) => {
    tx(d, -(60 + i * 17), 'Corner Grocer', { primary: 'FOOD_AND_DRINK' });
    tx(d, -300, 'To savings', { primary: 'TRANSFER_OUT' });
    tx(d, -12, 'PURCHASE INTEREST CHARGE', { account: card, primary: 'BANK_FEES', detailed: 'BANK_FEES_INTEREST_CHARGE' });
    tx(d, 20, 'Refund Store', { account: card, primary: 'GENERAL_MERCHANDISE' });
    tx(d, 4, 'Interest paid', { primary: 'INCOME', detailed: 'INCOME_INTEREST_EARNED' });
  });
  assert.deepEqual(names(get()), []);
});

test('bank text with changing numbers is one payee, and varying bills are marked as estimates', () => {
  const { tx, get } = setup();
  [['2026-08-10', 80], ['2026-09-10', 110], ['2026-10-10', 95], ['2026-11-10', 140]].forEach(([d, amount], i) =>
    tx(d, -amount, `RIVER ELECTRIC CO ${8841 + i} REF#X${i}77`, { merchant: null }));
  const [r] = get().recurring;
  assert.equal(r.name, 'River Electric Co Ref');
  assert.equal(r.amount_is_estimate, true);
  assert.equal(r.amount_cents, 11500);
});

test('two subscriptions from one company are kept apart, and a price change is followed', () => {
  const { tx, get, card } = setup();
  for (const [m, video] of [['08', 9.99], ['09', 9.99], ['10', 9.99], ['11', 9.99]]) {
    tx(`2026-${m}-04`, -video, 'Fruit Store', { account: card, primary: 'ENTERTAINMENT' });
    tx(`2026-${m}-17`, -2.99, 'Fruit Store', { account: card, primary: 'ENTERTAINMENT' });
  }
  for (const [d, amount] of [['2026-08-08', 15.99], ['2026-09-08', 15.99], ['2026-10-08', 17.99], ['2026-11-08', 17.99]]) {
    tx(d, -amount, 'Streamly', { account: card, primary: 'ENTERTAINMENT' });
  }
  const u = get({ month: '2026-12' });
  assert.deepEqual(u.items.map((i) => [i.date, i.amount_cents]), [['2026-12-04', 999], ['2026-12-08', 1799], ['2026-12-17', 299]]);
  // Charged to a card, so not also counted as money leaving the bank.
  assert.equal(u.totals.due_cents, 0);
  assert.equal(u.totals.charged_to_cards_cents, 999 + 1799 + 299);
});

test('paychecks: every two weeks and twice a month are told apart', () => {
  const { tx, get } = setup();
  for (const d of ['2026-09-18', '2026-10-02', '2026-10-16', '2026-10-30', '2026-11-13']) tx(d, 2000, 'Acme Pay', { primary: 'INCOME' });
  for (const d of ['2026-08-31', '2026-09-15', '2026-09-30', '2026-10-15', '2026-10-30', '2026-11-13']) tx(d, 500, 'Side Job', { primary: 'INCOME' });
  const u = get({ month: '2026-12' });
  const freq = Object.fromEntries(u.recurring.map((r) => [r.name, r.frequency]));
  assert.deepEqual(freq, { 'Acme Pay': 'biweekly', 'Side Job': 'semimonthly' });
  assert.deepEqual(dates(u, 'Acme Pay'), ['2026-12-11 expected', '2026-12-25 expected']);
  assert.equal(dates(u, 'Side Job').length, 2);
  assert.equal(u.next_30_days.next_income_date, '2026-11-27');
});

test('a cancelled subscription stops, but old data alone does not cancel anything', () => {
  const monthly = ['2026-06-15', '2026-07-15', '2026-08-15', '2026-09-15'];
  const live = setup();
  for (const d of monthly) live.tx(d, -10, 'Old Magazine', { primary: 'ENTERTAINMENT' });
  assert.deepEqual(names(live.get()), [], 'the bank synced today and the charge is long gone');
  const stale = setup({ synced: '2026-09-20 08:00:00' });
  for (const d of monthly) stale.tx(d, -10, 'Old Magazine', { primary: 'ENTERTAINMENT' });
  assert.deepEqual(names(stale.get()), ['Old Magazine']);
  assert.deepEqual(dates(stale.get(), 'Old Magazine'), ['2026-11-15 unconfirmed']);
});

test('card due dates come from the bank, without counting the payment twice', () => {
  const { db, tx, get, card } = setup();
  for (const d of ['2026-08-25', '2026-09-25', '2026-10-25']) tx(d, -200, 'CARD AUTOPAY PAYMENT', { merchant: null, primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
  assert.equal(get().recurring[0].kind, 'card', 'without bank due dates, the repeating payment is the best guess');

  db.prepare(`INSERT INTO credit_card_details (account_id, last_statement_balance_cents, last_statement_issue_date, minimum_payment_cents, next_payment_due_date)
    VALUES (?, 40000, '2026-11-01', 3500, '2026-11-25')`).run(card);
  db.prepare(`UPDATE accounts SET nickname = 'Travel card' WHERE id = ?`).run(card);
  const u = get();
  assert.deepEqual(names(u), []);
  assert.deepEqual(dates(u, 'Travel card'), ['2026-11-25 expected']);
  assert.equal(u.totals.due_cents, 3500);
  const later = get({ month: '2026-12' });
  assert.equal(later.items[0].amount_cents, null, 'the next statement does not exist yet');
  assert.equal(later.totals.unknown_amount_count, 1);

  db.prepare(`UPDATE credit_card_details SET last_payment_amount_cents = 40000, last_payment_date = '2026-11-10'`).run();
  assert.deepEqual(dates(get(), 'Travel card'), ['2026-11-25 paid']);
  db.prepare('UPDATE credit_card_details SET is_overdue = 1').run();
  assert.deepEqual(dates(get(), 'Travel card'), ['2026-11-25 overdue']);
});

test('added payments repeat, end, and are ticked off by a matching transaction', () => {
  const { db, tx, get } = setup();
  const p = addScheduledPayment(db, { name: 'Piano lessons', amount: '$1,050.50', frequency: 'monthly', first_date: '2026-10-31', end_date: '2027-01-15' });
  assert.equal(p.amount_cents, 105050);
  assert.deepEqual(dates(get(), 'Piano lessons'), ['2026-11-30 expected']);
  assert.deepEqual(dates(get({ month: '2027-01' }), 'Piano lessons'), []);
  assert.deepEqual(dates(get({ month: '2026-10' }), 'Piano lessons'), ['2026-10-31 unconfirmed']);
  tx('2026-11-02', -1050.5, 'CHECK 1204');
  assert.deepEqual(dates(get(), 'Piano lessons'), ['2026-11-02 paid', '2026-11-30 expected']);
  updateScheduledPayment(db, p.id, { name: 'Piano', amount: 90, frequency: 'once', first_date: '2026-11-22' });
  assert.deepEqual(dates(get(), 'Piano'), ['2026-11-22 expected']);
  assert.equal(deleteScheduledPayment(db, p.id), true);
  assert.equal(get().items.length, 0);

  const bad = { name: 'X', amount: '10', frequency: 'monthly', first_date: '2026-11-01' };
  for (const change of [{ name: ' ' }, { amount: '-5' }, { amount: 'ten' }, { frequency: 'hourly' }, { first_date: '2026-02-31' }, { end_date: '2026-01-01' }, { direction: 'up' }]) {
    assert.throws(() => addScheduledPayment(db, { ...bad, ...change }), UpcomingError, JSON.stringify(change));
  }
});

test('found payments can be corrected, removed and put back', () => {
  const { db, tx, get } = setup();
  for (const d of ['2026-08-12', '2026-09-12', '2026-10-12', '2026-11-12']) tx(d, -65, 'Fiberline', { primary: 'RENT_AND_UTILITIES' });
  const found = get().recurring[0];
  const fix = addScheduledPayment(db, { name: 'Home internet', amount: '70', frequency: 'monthly', first_date: '2026-12-14', replaces_key: found.key });
  assert.deepEqual(names(get()), ['Home internet']);
  assert.deepEqual(get({ month: '2026-12' }).items.map((i) => i.date), ['2026-12-14']);
  assert.deepEqual(dates(get(), 'Fiberline'), ['2026-11-12 paid'], 'what was already paid stays');
  deleteScheduledPayment(db, fix.id);

  hideRecurring(db, found);
  assert.deepEqual(names(get()), []);
  assert.deepEqual(get().hidden, [{ key: found.key, name: 'Fiberline' }]);
  unhideRecurring(db, found.key);
  assert.deepEqual(names(get()), ['Fiberline']);
});

test('the next 30 days add up, next to the cash on hand', () => {
  const { db, get } = setup(); // $1,000 in checking
  addScheduledPayment(db, { name: 'Roof repair', amount: '1200', frequency: 'once', first_date: '2026-11-24' });
  addScheduledPayment(db, { name: 'Too far away', amount: '900', frequency: 'once', first_date: '2026-12-20' });
  const n = get().next_30_days;
  assert.equal(n.to, '2026-12-19');
  assert.equal(n.due_cents, 120000);
  assert.equal(n.cash_cents, 100000);
});

test('hidden accounts and account filters are respected', () => {
  const { db, tx, get, card, checking } = setup();
  for (const d of ['2026-08-12', '2026-09-12', '2026-10-12', '2026-11-12']) tx(d, -15, 'Streamly', { account: card, primary: 'ENTERTAINMENT' });
  assert.deepEqual(names(get({ accountIds: [checking] })), []);
  assert.deepEqual(names(get({ accountIds: [card] })), ['Streamly']);
  db.prepare('UPDATE accounts SET is_hidden = 1 WHERE id = ?').run(card);
  assert.deepEqual(names(get()), []);
});

test('API: add, change, remove, and plain errors', async (t) => {
  const { db } = setup();
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.close(); db.close(); });
  const call = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    return { status: res.status, body: await res.json() };
  };
  const input = { name: 'Tax', amount: '100', frequency: 'yearly', first_date: '2026-04-15' };
  const added = await call('/api/upcoming/scheduled', input);
  assert.equal(added.status, 201);
  const { id } = added.body.payment;
  assert.equal((await call('/api/upcoming?month=2027-04')).body.items[0].name, 'Tax');
  assert.equal((await call(`/api/upcoming/scheduled/${id}/update`, { ...input, amount: '120' })).body.payment.amount_cents, 12000);
  assert.equal((await call('/api/upcoming/scheduled/999/update', input)).status, 404);
  assert.equal((await call('/api/upcoming/scheduled', { ...input, amount: '' })).status, 400);
  assert.equal((await call('/api/upcoming?month=soon')).status, 400);
  assert.equal((await call('/api/upcoming?from=2020-01-01&to=2026-01-01')).status, 400);
  assert.equal((await call(`/api/upcoming/scheduled/${id}/delete`, {})).body.deleted, true);
});

test('portable backups carry the calendar', () => {
  const { db } = setup();
  addScheduledPayment(db, { name: 'Tax', amount: '100', frequency: 'yearly', first_date: '2026-04-15' });
  for (const name of ['scheduled_payments', 'hidden_recurring']) {
    const spec = PORTABLE_TABLES.find((x) => x.name === name);
    assert.deepEqual([...spec.columns], db.prepare(`SELECT name FROM pragma_table_info('${name}')`).pluck().all());
  }
  assert.ok(JSON.stringify(exportPortableSnapshot(db, { appVersion: 'test', mode: 'real' })).includes('"Tax"'));
});

test('Calendar page: add a payment, remove a found one and put it back', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db);
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/calendar` });
  const listed = (name) => `document.getElementById('cal-recurring')?.textContent.includes('${name}')`;
  await cdp.waitFor(listed('Fiberlink'));

  await cdp.evalJs(`(() => {
    document.getElementById('cal-add').click();
    document.querySelector('#ask [name="name"]').value = 'Tuition';
    document.querySelector('#ask [name="amount"]').value = '400';
    document.getElementById('ask-ok').click();
  })()`);
  await cdp.waitFor(listed('Tuition'));

  // The bar above the month adds up every bill once, and leaves out what a card was charged.
  const bar = await cdp.evalJs(`api('/api/upcoming?month=' + today().slice(0, 7)).then((u) => ({
    counted: [...document.querySelectorAll('#cal-bills small')].reduce((n, e) => n + parseInt(e.textContent, 10), 0),
    bills: u.items.filter((p) => p.direction === 'out' && !p.on_card).length,
    labels: [...document.querySelectorAll('#cal-bills .sheet-legend div > span')].map((e) => e.textContent),
  }))`);
  assert.ok(bar.bills > 0 && bar.counted === bar.bills, JSON.stringify(bar));
  assert.ok(bar.labels.every((l) => ['Paid', 'Still to pay', 'Overdue', 'Not seen yet'].includes(l)), JSON.stringify(bar));

  // A day button narrows the list to that day.
  const day = await cdp.evalJs(`(() => {
    document.querySelector('#cal-days button.today').click();
    return { rows: document.querySelectorAll('#cal-list .date-chip').length, all: !document.getElementById('cal-show-all').hidden };
  })()`);
  assert.ok(day.rows >= 1);
  assert.equal(day.all, true);

  await cdp.evalJs(`document.querySelector('[aria-label="Remove Fiberlink"]').click(); document.getElementById('ask-ok').click()`);
  await cdp.waitFor(`!(${listed('Fiberlink')}) && !document.getElementById('cal-hidden-wrap').hidden`);
  await cdp.evalJs(`document.querySelector('[aria-label="Put back Fiberlink"]').click()`);
  await cdp.waitFor(listed('Fiberlink'));
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

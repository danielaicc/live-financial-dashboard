import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import { okUntilPayday } from '../src/services/payday.js';
import { addTransaction, correctTransaction } from '../src/services/corrections.js';
import { addDays } from '../src/services/classification.js';
import { addScheduledPayment } from '../src/services/upcoming.js';
import { setUiSetting } from '../src/services/uiSettings.js';
import { paydaySummary } from '../src/mcp/format.js';
import { seedDemo } from '../demo/seed.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const TODAY = '2026-11-20'; // a Friday
const $ = (dollars) => Math.round(dollars * 100);

/** An empty household with one checking account. Every name is invented. */
function setup({ balance = 2000, balanceDate = TODAY } = {}) {
  const db = openDatabase(':memory:');
  const conn = db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, last_synced_at)
    VALUES ('plaid', 'production', 'item', 'tok', 'Pretend Bank', '2026-11-20 08:00:00')`).run().lastInsertRowid;
  const account = (name, { type = 'depository', subtype = 'checking', kind = 'asset', cents = 0, available = null, date = balanceDate, currency = 'USD' } = {}) => {
    const id = Number(db.prepare('INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind, currency) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(conn, name, name, type, subtype, kind, currency).lastInsertRowid);
    db.prepare('INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents) VALUES (?, ?, ?, ?)').run(id, date, cents, available);
    return id;
  };
  const checking = account('Checking', { cents: $(balance) });
  let n = 0;
  const tx = (date, dollars, name, { on = checking, primary = null, detailed = null } = {}) =>
    db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary, category_detailed)
      VALUES (?, 'plaid', ?, ?, ?, ?, ?, ?, ?)`).run(on, `t${n++}`, date, $(dollars), name, name, primary, detailed);
  const plan = (name, amount, date, { direction = 'out', frequency = 'once' } = {}) =>
    addScheduledPayment(db, { name, amount: String(amount), direction, frequency, first_date: date });
  const card = (details = {}, cents = $(900)) => {
    const id = account('Card', { type: 'credit', subtype: 'credit card', kind: 'liability', cents });
    const d = { stmt: 800, issued: '2026-11-01', min: 35, due: '2026-11-25', last: null, lastDate: null, ...details };
    db.prepare(`INSERT INTO credit_card_details (account_id, last_statement_balance_cents, last_statement_issue_date, minimum_payment_cents, next_payment_due_date, last_payment_amount_cents, last_payment_date)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, $(d.stmt), d.issued, $(d.min), d.due, d.last && $(d.last), d.lastDate);
    return id;
  };
  const get = (opts = {}) => okUntilPayday(db, 'production', { today: TODAY, ...opts });
  return { db, checking, account, card, tx, plan, get };
}
/** $10 of shopping a day, so n days always cost exactly n × $10. */
function shopDaily(tx, dollars = 10) {
  for (let i = 1; i <= 90; i++) tx(addDays(TODAY, -i), -dollars, i % 2 ? 'Corner Grocer' : 'City Fuel', { primary: 'FOOD_AND_DRINK' });
}

test('typing in cash or fixing a category never costs you the answer', () => {
  const { db, tx, get } = setup();
  shopDaily(tx);
  const before = get().free;
  addTransaction(db, 'production', { date: '2026-11-18', amount: '12', description: 'Farmers market' });
  assert.equal(get().state, 'ready');
  assert.deepEqual(get().free, before, 'cash does not leave the checking account');
  // Marked as not spending, the money still left the account.
  const id = db.prepare("SELECT id FROM transactions WHERE description = 'Corner Grocer' LIMIT 1").pluck().get();
  correctTransaction(db, 'production', id, { category: 'NOT_SPENDING' });
  assert.deepEqual(get().free, before);
});

test('a hand-worked 30 days: every item once, lowest day, free until payday', () => {
  const { tx, plan, get } = setup({ balance: 2000 });
  shopDaily(tx);
  plan('Pay', 1500, '2026-11-27', { direction: 'in', frequency: 'biweekly' }); // Nov 27, Dec 11
  plan('Phone', 60, '2026-11-24');
  plan('Rent', 1400, '2026-12-01', { frequency: 'monthly' });
  plan('Car repair', 600, '2026-12-08');
  const p = get();
  assert.equal(p.payday.date, '2026-11-27');
  // 2000 - 60 phone - 7 days x 10 = 1870
  assert.deepEqual([p.free.low_cents, p.free.high_cents], [$(1870), $(1870)]);
  assert.equal(p.free.low_rounded_cents, $(1850), 'rounded down, never up');
  assert.deepEqual(p.entries.map((e) => [e.date, e.name]), [
    ['2026-11-24', 'Phone'], ['2026-11-27', 'Pay'], ['2026-12-01', 'Rent'], ['2026-12-08', 'Car repair'], ['2026-12-11', 'Pay'],
  ]);
  const on = Object.fromEntries(p.days.map((d) => [d.date, d.expected_cents / 100]));
  assert.equal(p.days.length, 30);
  assert.equal(on['2026-11-20'], 2000);
  assert.equal(on['2026-11-24'], 2000 - 60 - 40);
  assert.equal(on['2026-11-27'], 2000 - 60 + 1500 - 70);
  assert.equal(on['2026-12-01'], 2000 - 60 + 1500 - 1400 - 110);
  assert.equal(on['2026-12-19'], 2000 - 60 + 1500 - 1400 - 600 + 1500 - 290);
  // Dec 10: 2000 - 60 + 1500 - 1400 - 600 - 200
  assert.deepEqual([p.lowest.date, p.lowest.expected_cents], ['2026-12-10', $(1240)]);
  assert.equal(p.warning, null);
});

test('the warning appears and clears at the right moment', () => {
  const { db, plan, get } = setup({ balance: 500 });
  plan('Pay', 1000, '2026-12-04', { direction: 'in' });
  plan('Rent', 500, '2026-12-01');
  assert.equal(get().warning, null, 'down to exactly zero is not below it');
  const extra = plan('Vet', 1, '2026-11-30');
  assert.deepEqual(get().warning, { level: 'likely', date: '2026-12-01' });
  db.prepare('DELETE FROM scheduled_payments WHERE id = ?').run(extra.id);
  assert.equal(get().warning, null);
  setUiSetting(db, 'payday', { keep_cents: $(100) });
  assert.deepEqual(get().warning, { level: 'likely', date: '2026-12-01' });
  assert.equal(get().free.status, 'short');
});

test('everyday spending gives a range, leaves out one-offs and bills, and can be switched off', () => {
  const { db, tx, plan, get } = setup();
  plan('Pay', 1500, '2026-11-27', { direction: 'in' });
  for (let i = 1; i <= 90; i++) tx(addDays(TODAY, -i), i % 14 < 7 ? -5 : -25, 'Corner Grocer', { primary: 'FOOD_AND_DRINK' });
  tx('2026-10-10', -3000, 'New Roof Co', { primary: 'HOME_IMPROVEMENT' });
  for (const d of ['2026-08-28', '2026-09-28', '2026-10-28']) tx(d, -70, 'Fiberline', { primary: 'RENT_AND_UTILITIES' });
  const p = get();
  assert.ok(p.free.low_cents < p.free.high_cents);
  assert.equal(p.everyday.left_out_count, 1);
  assert.equal(p.everyday.monthly_cents, $(430)); // 48 days at $5 and 42 at $25, over three months
  setUiSetting(db, 'payday', { include_everyday: false });
  const off = get();
  assert.equal(off.free.low_cents, $(2000));
  assert.ok(off.days.every((d) => d.low_cents === d.high_cents));
});

test('money moved between counted accounts cancels out; money sent to savings does not', () => {
  const { db, account, tx, get } = setup();
  const savings = account('Savings', { subtype: 'savings', cents: $(5000) });
  tx('2026-08-25', -1, 'Corner Grocer');
  for (const d of ['2026-09-10', '2026-10-10', '2026-11-10']) {
    tx(d, -300, 'To savings', { primary: 'TRANSFER_OUT' });
    tx(d, 300, 'From checking', { on: savings, primary: 'TRANSFER_IN' });
  }
  assert.equal(get().cash_cents, $(2000), 'savings are left out unless chosen');
  assert.ok(get().everyday.monthly_cents > $(290));
  setUiSetting(db, 'payday', { account_ids: [1, savings] });
  assert.equal(get().cash_cents, $(7000));
  assert.ok(get().everyday.monthly_cents < $(1));
});

test('card payments: whole statement, last payment or minimum, and purchases are not counted twice', () => {
  const pays = (p) => p.bills.filter((b) => b.kind === 'card').map((b) => [b.amount_cents / 100, b.basis]);
  const make = (details, fill = () => {}) => {
    const s = setup();
    s.plan('Pay', 1500, '2026-11-27', { direction: 'in' });
    fill(s, s.card(details));
    return s.get();
  };
  assert.deepEqual(pays(make({})), [[35, 'minimum']]);
  assert.deepEqual(pays(make({ last: 650, lastDate: '2026-10-24' })), [[800, 'in_full']]);
  const interest = (s, id) => s.tx('2026-11-02', -14, 'PURCHASE INTEREST CHARGE', { on: id, primary: 'BANK_FEES', detailed: 'BANK_FEES_INTEREST_CHARGE' });
  assert.deepEqual(pays(make({ last: 650, lastDate: '2026-10-24' }, interest)), [[650, 'last_payment']]);
  const subscription = make({}, (s, id) => {
    for (const d of ['2026-08-24', '2026-09-24', '2026-10-24']) s.tx(d, -15, 'Streamly', { on: id, primary: 'ENTERTAINMENT' });
  });
  assert.deepEqual(subscription.bills.map((b) => b.name), ['Pretend Bank Card'], 'charged to the card, paid with the card payment');
});

test('a card with no known payment is named, not silently ignored', () => {
  const { account, get } = setup();
  account('Store card', { type: 'credit', kind: 'liability', cents: $(200) });
  assert.deepEqual(get().unknown_cards, ['Store card']);
});

test('late bills still count, late pay does not, and small income is not payday', () => {
  const { plan, get } = setup();
  plan('Rent', 900, '2026-11-18');
  plan('Long gone', 100, '2026-11-01');
  plan('Old pay', 1500, '2026-11-19', { direction: 'in' });
  plan('Pay me back', 40, '2026-11-23', { direction: 'in' });
  plan('Pay', 1500, '2026-12-04', { direction: 'in' });
  const p = get();
  assert.deepEqual(p.bills.map((b) => [b.name, b.date, b.due_date]), [['Rent', TODAY, '2026-11-18']]);
  assert.deepEqual(p.late_income.map((i) => i.name), ['Old pay']);
  assert.deepEqual(p.other_income.map((i) => i.name), ['Pay me back']);
  assert.equal(p.payday.date, '2026-12-04');
  assert.equal(p.free.low_cents, $(1100));
});

test('no answer from old, missing or absent balances', () => {
  assert.equal(setup({ balanceDate: addDays(TODAY, -7) }).get().state, 'ready');
  const old = setup({ balanceDate: addDays(TODAY, -8) }).get();
  assert.equal(old.state, 'old_balance');
  assert.equal(old.free, undefined);
  assert.match(paydaySummary(old), /No answer/);
  const { db, get } = setup();
  db.prepare('UPDATE balance_snapshots SET current_cents = NULL').run();
  assert.equal(get().state, 'no_balance');
  assert.equal(okUntilPayday(openDatabase(':memory:'), 'production', { today: TODAY }).state, 'no_accounts');
});

test('pending holds lower the balance, and other currencies are not added in', () => {
  const { db, account, get } = setup();
  db.prepare('UPDATE balance_snapshots SET available_cents = ?').run($(1800));
  account('Euro account', { cents: $(9999), currency: 'EUR' });
  const p = get();
  assert.equal(p.cash_cents, $(1800));
  assert.equal(p.currency, 'USD');
  assert.deepEqual(p.left_out_accounts.map((a) => a.currency), ['EUR']);
  assert.equal(p.payday, null);
  assert.equal(p.free.until, '2026-12-04', 'two weeks when no payday is known');
});

test('Can I afford this: yes, tight, no, and a problem that only shows after payday', () => {
  const { db, tx, plan, get } = setup({ balance: 1000 });
  const check = (dollars) => get({ amountCents: $(dollars) }).purchase;
  plan('Pay', 1500, '2026-11-27', { direction: 'in', frequency: 'biweekly' });
  plan('Phone', 100, '2026-11-24');
  assert.equal(check(900).verdict, 'yes');
  assert.deepEqual([check(901).verdict, check(901).fits_from], ['no', '2026-11-28'], 'the day after payday');
  assert.equal(check(9000).fits_from, null);
  const tax = plan('Tax bill', 2200, '2026-12-02');
  assert.deepEqual([check(500).verdict, check(500).problem_date], ['no', '2026-12-02']);
  db.prepare('DELETE FROM scheduled_payments WHERE id = ?').run(tax.id);
  for (let i = 1; i <= 90; i++) tx(addDays(TODAY, -i), i % 14 < 7 ? -5 : -25, 'Corner Grocer', { primary: 'FOOD_AND_DRINK' });
  const { free } = get();
  assert.equal(check((free.low_cents + free.high_cents) / 200).verdict, 'tight');
});

test('strange saved settings fall back to the defaults', () => {
  const { db, get } = setup();
  setUiSetting(db, 'payday', { keep_cents: 'lots', account_ids: [999, 'x'] });
  assert.equal(get().settings.keep_cents, 0);
  assert.equal(get().cash_cents, $(2000));
});

test('Until payday page: check a purchase, keep an amount, switch everyday spending off', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db);
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  assert.equal((await fetch(`${base}/api/payday?amount=abc`)).status, 400);
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(`/Free until/.test(document.querySelector('.key[href="#/payday"]')?.textContent)`);
  await cdp.evalJs(`location.hash = '#/payday'`);
  await cdp.waitFor(`document.querySelectorAll('#pd-working li').length === 5`);

  await cdp.evalJs(`document.getElementById('pd-afford-amount').value = '999,999'; document.getElementById('pd-afford-form').requestSubmit()`);
  await cdp.waitFor(`document.getElementById('pd-afford-result').textContent.includes('Not right now')`);

  await cdp.evalJs(`(() => {
    document.getElementById('pd-keep').click();
    document.querySelector('#ask [name="amount"]').value = '$1,250';
    document.getElementById('ask-ok').click();
  })()`);
  await cdp.waitFor(`document.getElementById('pd-working').textContent.includes('−$1,250')`);
  await cdp.evalJs(`document.getElementById('pd-everyday').click()`);
  await cdp.waitFor(`document.getElementById('pd-working').textContent.includes('Not counted')`);
  assert.ok((await cdp.evalJs(`document.getElementById('pd-working').textContent`)).includes('−$1,250'), 'the other choice is kept');
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

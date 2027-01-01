import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addGoal, deleteGoal, goalsOverview, updateGoal } from '../src/services/goals.js';
import { needsAttention, putAway } from '../src/services/attention.js';
import { addDays } from '../src/services/classification.js';
import { setUiSetting } from '../src/services/uiSettings.js';
import { PORTABLE_TABLES } from '../src/services/backupPortable.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const TODAY = '2026-11-15';
const ENV = 'production';
const $ = (dollars) => Math.round(dollars * 100);

/** A household with one checking account. Every name is invented. */
function setup() {
  const db = openDatabase(':memory:');
  const account = (name, dollars, { type = 'depository', subtype = 'checking', kind = 'asset', currency = 'USD' } = {}) => {
    const id = Number(db.prepare('INSERT INTO accounts (name, type, subtype, kind, currency) VALUES (?, ?, ?, ?, ?)').run(name, type, subtype, kind, currency).lastInsertRowid);
    if (dollars != null) db.prepare('INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, currency) VALUES (?, ?, ?, ?)').run(id, TODAY, $(dollars), currency);
    return id;
  };
  const checking = account('Checking', 6000);
  let n = 0;
  const tx = (date, dollars, primary, detailed = null, on = checking) =>
    db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary, category_detailed)
      VALUES (?, 'plaid', ?, ?, ?, 'Pretend Shop', ?, ?)`).run(on, `t${n++}`, date, $(dollars), primary, detailed);
  /** Three full months: $3,000 in; $1,500 rent, $500 groceries and $500 fun out. */
  const usualMonths = (months = ['08', '09', '10']) => {
    for (const m of months) {
      tx(`2026-${m}-01`, 3000, 'INCOME', 'INCOME_WAGES');
      tx(`2026-${m}-02`, -1500, 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_RENT');
      tx(`2026-${m}-10`, -500, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
      tx(`2026-${m}-29`, -500, 'ENTERTAINMENT');
    }
  };
  const get = (today = TODAY) => goalsOverview(db, ENV, { today });
  const add = (input, today = TODAY) => addGoal(db, ENV, { target: '1000', name: 'Trip', ...input }, { today });
  const change = (id, input, today = TODAY) => updateGoal(db, ENV, id, input, { today });
  const goal = (id, today) => get(today).goals.find((g) => g.id === id);
  const alerts = (today = TODAY) => needsAttention(db, ENV, { today }).items.filter((a) => a.kind === 'goal').map((a) => a.title);
  return { db, account, checking, tx, usualMonths, get, add, change, goal, alerts };
}

test('the cushion: usable money, less goals, over a usual month, rounded down', () => {
  const { db, account, tx, usualMonths, get, add } = setup();
  usualMonths();
  tx('2026-11-03', -4000, 'TRAVEL'); // this month is not over, so it does not count
  const cd = account('Long Saver CD', 9000, { subtype: 'cd' });
  account('Euro savings', 9999, { subtype: 'savings', currency: 'EUR' });
  account('Brokerage', 50000, { type: 'investment', subtype: 'brokerage' });
  let { cushion, usual_month: usual, left_out_accounts: left } = get();
  assert.deepEqual([usual.spending_cents, usual.basics_cents, usual.income_cents, usual.month_count], [$(2500), $(2000), $(3000), 3]);
  assert.deepEqual([cushion.state, cushion.cushion_cents, cushion.months, cushion.basics_months], ['ready', $(6000), 2.4, 3]);
  assert.deepEqual([cushion.target_months, cushion.remaining_cents], [3, $(1500)]);
  assert.deepEqual(left.map((a) => a.name), ['Euro savings']);

  add({ saved: '500' });
  assert.deepEqual([get().cushion.cushion_cents, get().cushion.months], [$(5500), 2.2]);
  setUiSetting(db, 'cushion', { target_months: 4, account_ids: [cd] });
  ({ cushion } = get());
  assert.deepEqual([cushion.cash_cents, cushion.target_cents], [$(9000), $(10000)]);
  setUiSetting(db, 'cushion', { target_months: 'many', account_ids: [999] });
  assert.deepEqual([get().cushion.target_months, get().cushion.cash_cents], [3, $(6000)], 'strange settings fall back');
});

test('nothing is claimed without a balance or a full month, and gaps never look like cheap months', () => {
  assert.equal(goalsOverview(openDatabase(':memory:'), ENV, { today: TODAY }).cushion.state, 'no_accounts');
  const { db, tx, usualMonths, get } = setup();
  tx('2026-11-02', -50, 'TRAVEL');
  assert.deepEqual([get().cushion.state, get().cushion.months], ['no_history', undefined]);
  db.exec('DELETE FROM transactions');
  usualMonths(['06', '07']);
  assert.deepEqual([get().usual_month.spending_cents, get().usual_month.from, get().usual_month.month_count], [$(2500), '2026-06-01', 2], 'the last file was from July');
  db.exec('DELETE FROM balance_snapshots');
  assert.equal(get().cushion.state, 'no_balance');
});

test('card payments count as spending only when no card is in the app', () => {
  const { account, tx, usualMonths, get } = setup();
  usualMonths();
  for (const m of ['08', '09', '10']) tx(`2026-${m}-20`, -800, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  assert.deepEqual([get().usual_month.spending_cents, get().usual_month.card_payments_cents], [$(3300), $(800)]);
  account('Card', 700, { type: 'credit', subtype: 'credit card', kind: 'liability' });
  assert.deepEqual([get().usual_month.spending_cents, get().cushion.cards_owed_cents], [$(2500), $(700)]);
});

test('weekly amounts: dates first, then half of what is left over, shared', () => {
  const { usualMonths, get, add, goal } = setup();
  const dated = add({ date: addDays(TODAY, 70), saved: '300' });
  const open = add({ name: 'Laptop', target: '900' });
  assert.equal(goal(dated).weekly_cents, $(70));
  assert.deepEqual([goal(open).weekly_cents, get().dates_fit], [null, null], 'no history, no guess');
  usualMonths(); // $500 a month left over, $115 a week
  const o = get();
  assert.deepEqual([o.left_over_weekly_cents, o.dated_weekly_cents, o.dates_fit], [11538, $(70), true]);
  // Half of the other $45, between the laptop and the cushion, in steps of $5
  assert.deepEqual([goal(open).weekly_cents, o.cushion.weekly_cents], [$(10), $(10)]);
  assert.equal(goal(open).finish_date, addDays(TODAY, 90 * 7));
  add({ name: 'Car', target: '9000', date: addDays(TODAY, 70) });
  assert.deepEqual([get().dates_fit, goal(open).weekly_cents], [false, null], 'nothing is left to suggest');
});

test('on track, behind, late and reached, each alerting once', () => {
  const { db, add, change, goal, alerts } = setup();
  const id = add({ date: addDays(TODAY, 100) });
  const later = addDays(TODAY, 50);
  assert.equal(goal(id, addDays(TODAY, 10)).status, 'on_track', 'too soon to tell');
  assert.equal(goal(id, later).status, 'behind');
  assert.deepEqual(alerts(later), ['Trip is falling behind']);
  change(id, { add: '450' }, later);
  assert.equal(goal(id, later).status, 'on_track');
  assert.deepEqual(alerts(later), []);
  assert.equal(goal(id, addDays(TODAY, 100)).status, 'late');
  change(id, { add: '$550' }, later);
  assert.deepEqual([goal(id).status, goal(id).weekly_cents], ['reached', null]);
  assert.deepEqual(alerts(), ['Trip: you have saved enough']);
  putAway(db, { key: needsAttention(db, ENV, { today: TODAY }).items.find((a) => a.kind === 'goal').key }, { today: TODAY });
  assert.deepEqual(alerts(), []);
  change(id, { take: '1000' });
  change(id, { name: 'Big trip' }, later);
  assert.equal(goal(id, later).status, 'behind', 'a new name does not restart the plan');
  change(id, { date: addDays(TODAY, 200) }, later);
  assert.equal(goal(id, later).status, 'on_track', 'a new date does');
});

test('a goal can follow an account, one goal per account, and survives losing it', () => {
  const { db, account, usualMonths, get, add, change, goal } = setup();
  usualMonths();
  const pot = account('Trip pot', 1200, { subtype: 'savings' });
  const id = add({ target: '2000', account_id: pot });
  assert.deepEqual([goal(id).saved_cents, goal(id).account_name, get().cushion.cushion_cents], [$(1200), 'Trip pot', $(6000)]);
  assert.throws(() => add({ name: 'Other', account_id: pot }), /already used for Trip/);
  assert.throws(() => change(id, { add: '5' }), /follows an account/);
  change(id, { target: '1000' });
  assert.equal(get().cushion.cushion_cents, $(6200), 'what the goal does not need is free again');
  change(id, { done: true });
  assert.deepEqual([get().goals.length, get().done[0].name, get().cushion.cushion_cents], [0, 'Trip', $(7200)]);
  const second = add({ name: 'Other', account_id: pot });
  assert.throws(() => change(id, { done: false }), /already used for Other/);
  change(second, { account_id: null });
  assert.equal(goal(second).saved_cents, $(1200), 'carries on by hand from the same amount');
  change(id, { done: false });
  db.prepare('DELETE FROM accounts WHERE id = ?').run(pot);
  assert.deepEqual([goal(id).status, goal(id).saved_cents], ['no_balance', null]);
});

test('only sensible input is saved', () => {
  const { db, add, change, goal } = setup();
  for (const [input, message] of [
    [{ name: ' ' }, /name/], [{ name: 'x'.repeat(61) }, /name/], [{ target: '0' }, /amount you need/], [{ target: 'lots' }, /amount you need/],
    [{ date: TODAY }, /after today/], [{ date: '2027-02-31' }, /Choose a date/], [{ saved: '-5' }, /saved so far/], [{ account_id: 999 }, /one of your accounts/],
  ]) assert.throws(() => add(input), message, JSON.stringify(input));
  const id = add({ saved: '20', date: addDays(TODAY, 5) });
  assert.throws(() => change(id, { take: '20.01' }), /more than you have saved/);
  assert.throws(() => change(id, { add: '' }), /Enter an amount/);
  change(id, { name: 'Renamed', date: addDays(TODAY, 5) }, addDays(TODAY, 9));
  assert.deepEqual([goal(id).name, goal(id).saved_cents], ['Renamed', $(20)], 'a passed date can stay');
  assert.equal(change(999, {}), false);
  assert.deepEqual([deleteGoal(db, id), deleteGoal(db, id)], [true, false]);
  const columns = db.prepare("SELECT name FROM pragma_table_info('goals')").pluck().all();
  assert.deepEqual([...PORTABLE_TABLES.find((t) => t.name === 'goals').columns], columns, 'backups keep every column');
});

test('Simple view: add a goal, add money, undo, finish it and change the aim', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: ENV });
  db.exec('DELETE FROM goals');
  const app = createApp({ db, plaid: createFakePlaid({ env: ENV }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const type = (name, value) => cdp.evalJs(`document.querySelector('.fix-dlg [name=${name}]').value = ${JSON.stringify(value)}`);
  const row = (re) => cdp.waitFor(`${re}.test(document.querySelector('#gl-lines li')?.textContent ?? '')`);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/overview` });
  await cdp.waitFor(`/savings could cover/.test(document.querySelector('.key[href="#/goals"]')?.textContent)`);
  await click('.key[href="#/goals"]');
  await cdp.waitFor(`document.querySelectorAll('#gl-working li').length === 4 && !document.getElementById('gl-empty').hidden`);

  await click('#gl-add');
  await type('name', 'Boat');
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`/amount you need/.test(document.querySelector('.fix-dlg .ask-error').textContent)`);
  await type('target', '500');
  await type('saved', '100');
  await click('.fix-dlg button[type=submit]');
  await row('/Boat\\$100 of \\$500/');
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`), false);

  // Planning: a larger amount gets there sooner, and its day becomes the goal's date.
  await click('#gl-lines [aria-label="Plan Boat"]');
  const slide = (v) => cdp.evalJs(`(() => { const s = document.querySelector('.gl-plan input[type=range]'); s.value = ${v}; s.dispatchEvent(new Event('input')); return { text: document.querySelector('.gl-plan .bg-lead').textContent, chart: document.querySelector('.gl-plan svg') != null, wide: document.querySelector('.fix-dlg').scrollWidth <= document.querySelector('.fix-dlg').clientWidth }; })()`);
  const slow = await slide(5);
  const fast = await slide(40);
  assert.ok(slow.chart && fast.wide && slow.text !== fast.text, JSON.stringify({ slow, fast }));
  assert.deepEqual(await cdp.evalJs(`(() => { const p = goalPath(10000, 50000, 4000, '2027-01-01'); return [p.date, p.points.length, p.points.at(-1).cents, goalPath(0, 1e8, 500, '2027-01-01'), goalPath(0, 500, 0, '2027-01-01')]; })()`), ['2027-03-12', 11, 50000, null, null]);
  await click('.fix-dlg button[type=submit]');
  await row('/\\$40 a week gets there by/');

  await click('#gl-lines [aria-label="Add money to Boat"]');
  await type('amount', '400');
  await click('.fix-dlg button[type=submit]');
  await row('/\\$500 of \\$500You have saved enough/');
  await click('.toast-action');
  await row('/\\$100 of \\$500/');
  await cdp.waitFor(`/Put back/.test(document.body.textContent)`);
  await click('#gl-lines [aria-label="Add money to Boat"]');
  await type('amount', '400');
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`document.querySelector('#gl-lines [aria-label="Finish Boat"]') != null`);
  await click('#gl-lines [aria-label="Finish Boat"]');
  await cdp.waitFor(`/Boat/.test(document.getElementById('gl-done').textContent) && !document.querySelector('#gl-lines li')`);

  await cdp.evalJs(`(() => {
    document.getElementById('gl-aim').click();
    document.querySelector('#ask [name=months]').value = '12';
    document.getElementById('ask-ok').click();
  })()`);
  await cdp.waitFor(`/Aim: 12 months/.test(document.getElementById('gl-cushion').textContent)`);
  assert.deepEqual(cdp.getConsoleErrors().filter((e) => !/400/.test(JSON.stringify(e))), []);
});

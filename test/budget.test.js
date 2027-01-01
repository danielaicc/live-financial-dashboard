import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { ALL_SPENDING, budgetOverview, saveBudget } from '../src/services/budget.js';
import { correctTransaction } from '../src/services/corrections.js';
import { needsAttention, putAway } from '../src/services/attention.js';
import { buildDashboard } from '../src/services/dashboard.js';
import { report } from '../src/services/reports.js';
import { monthRange } from '../src/services/classification.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const TODAY = '2026-11-15'; // half of a 30-day month
const $ = (dollars) => Math.round(dollars * 100);

/** An empty household with one checking account. Every name is invented. */
function setup() {
  const db = openDatabase(':memory:');
  const account = (name, currency = 'USD') => Number(db.prepare(`INSERT INTO accounts (name, type, subtype, kind, currency)
    VALUES (?, 'depository', 'checking', 'asset', ?)`).run(name, currency).lastInsertRowid);
  const checking = account('Checking');
  let n = 0;
  const tx = (date, dollars, primary, detailed = null, on = checking) =>
    Number(db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary, category_detailed)
      VALUES (?, 'plaid', ?, ?, ?, 'Pretend Shop', ?, ?)`).run(on, `t${n++}`, date, $(dollars), primary, detailed).lastInsertRowid);
  const set = (changes, today = TODAY) => saveBudget(db, Object.entries(changes).map(([category, amount]) => ({ category, amount })), { today });
  const get = (opts = {}) => budgetOverview(db, 'production', { today: TODAY, ...opts });
  const line = (category, opts) => get(opts).lines.find((l) => l.category === category);
  const alerts = (today = TODAY) => needsAttention(db, 'production', { today }).items.filter((a) => a.kind === 'budget');
  return { db, account, tx, set, get, line, alerts };
}

test('bars match "Spending by category" exactly: refunds, transfers, corrections, interest and other currencies', () => {
  const { db, account, tx, set, get } = setup();
  tx('2026-11-02', -120, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
  tx('2026-11-03', -40, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT');
  tx('2026-11-05', 20, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES'); // refund
  tx('2026-11-05', -500, 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER');
  tx('2026-11-06', -15, 'BANK_FEES', 'BANK_FEES_INTEREST_CHARGE');
  tx('2026-11-06', -10, 'BANK_FEES', 'BANK_FEES_ATM_FEES');
  tx('2026-11-07', -999, 'FOOD_AND_DRINK', null, account('Euro account', 'EUR'));
  correctTransaction(db, 'production', tx('2026-11-08', -30, 'TRAVEL', 'TRAVEL_FLIGHTS'), { category: 'FOOD_AND_DRINK_GROCERIES' });
  set({ FOOD_AND_DRINK: '400', BANK_FEES: '20', FOOD_AND_DRINK_GROCERIES: '200' });

  const b = get();
  const range = monthRange('2026-11');
  for (const detailed of [false, true]) {
    const cats = new Map(report(db, 'production', { ...range, detailed }).by_category.map((c) => [c.category, c.spending_cents]));
    for (const l of b.lines) if (cats.has(l.category)) assert.equal(l.spent_cents, cats.get(l.category), l.category);
  }
  const spent = Object.fromEntries(b.lines.map((l) => [l.category, l.spent_cents]));
  assert.deepEqual(spent, { FOOD_AND_DRINK: $(170), FOOD_AND_DRINK_GROCERIES: $(130), BANK_FEES: $(10) });
  assert.deepEqual(b.totals, { budget_cents: $(420), spent_cents: $(180) }, 'groceries are part of food, not extra');
  assert.deepEqual(b.not_budgeted.categories, [{ category: 'CARD_INTEREST', label: 'Card interest', spent_cents: $(15) }]);
  assert.equal(b.spent_cents, report(db, 'production', range).summary.spending_cents);
  assert.deepEqual(b.left_out_accounts.map((a) => a.name), ['Euro account']);

  const d = buildDashboard(db, 'production', { today: TODAY });
  assert.deepEqual(d.budgets.categories.find((c) => c.category === 'FOOD_AND_DRINK'),
    { category: 'FOOD_AND_DRINK', label: 'Food and drink', budget_cents: $(400), spent_cents: $(170), status: 'on_pace' });
  assert.deepEqual(buildDashboard(db, 'production', { today: TODAY, month: '2027-02' }).budgets.categories, [], 'a month ahead has none yet');
});

test('a change counts from this month on; earlier months keep theirs; undo restores', () => {
  const { tx, set, get, line } = setup();
  tx('2026-09-10', -350, 'FOOD_AND_DRINK');
  set({ FOOD_AND_DRINK: '300' }, '2026-09-12');
  set({ FOOD_AND_DRINK: '$1,400.50' }, '2026-10-02');
  const { previous } = set({ FOOD_AND_DRINK: '' }); // removed in November
  assert.deepEqual(previous, [{ category: 'FOOD_AND_DRINK', amount: '1400.50' }]);

  assert.equal(line('FOOD_AND_DRINK'), undefined);
  assert.equal(get().is_set, false);
  assert.equal(line('FOOD_AND_DRINK', { month: '2026-10' }).budget_cents, 140050);
  assert.deepEqual([line('FOOD_AND_DRINK', { month: '2026-09' }).status, get({ month: '2026-09' }).totals.budget_cents], ['over', $(300)]);
  assert.equal(get({ month: '2026-08' }).is_set, false);
  assert.deepEqual(get().history.map((m) => [m.month, m.left_cents]), [['2026-10', 140050], ['2026-09', $(-50)]]);

  set(Object.fromEntries(previous.map((p) => [p.category, p.amount])));
  assert.equal(line('FOOD_AND_DRINK').budget_cents, 140050);
  assert.equal(get().first_month, '2026-09');
  assert.throws(() => get({ month: '2026-12' }), /this month or an earlier one/);
});

test('one amount for all spending works alone and leads the totals', () => {
  const { tx, set, get } = setup();
  tx('2026-11-03', -80, 'TRAVEL');
  tx('2026-11-04', -20, null);
  set({ [ALL_SPENDING]: '90', TRAVEL: '300' });
  const b = get();
  assert.deepEqual([b.all_spending.label, b.all_spending.spent_cents, b.all_spending.status], ['All spending', $(100), 'over']);
  assert.deepEqual(b.totals, { budget_cents: $(90), spent_cents: $(100) });
});

test('only real spending categories and sensible amounts are accepted, all or nothing', () => {
  const { set, get } = setup();
  for (const category of ['INCOME', 'TRANSFER_OUT_SAVINGS', 'NOT_SPENDING', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'BANK_FEES_INTEREST_CHARGE']) {
    assert.throws(() => set({ [category]: '10' }), /not counted as spending/, category);
  }
  assert.throws(() => set({ MADE_UP: '10' }), /from the list/);
  for (const amount of ['0', '-5', 'lots', '1.234', '99999999999']) assert.throws(() => set({ TRAVEL: '50', MEDICAL: amount }), /Enter an amount/, amount);
  assert.equal(get().is_set, false);
});

test('running ahead: compared with the days gone by, but not for a bill that always comes early', () => {
  const { tx, set, line } = setup();
  for (const m of ['08', '09', '10']) tx(`2026-${m}-01`, -1500, 'RENT_AND_UTILITIES');
  tx('2026-11-01', -1500, 'RENT_AND_UTILITIES');
  tx('2026-11-04', -170, 'FOOD_AND_DRINK');
  set({ RENT_AND_UTILITIES: '1600', FOOD_AND_DRINK: '300' });
  assert.deepEqual([line('RENT_AND_UTILITIES').status, line('RENT_AND_UTILITIES').usual_by_now_cents], ['on_pace', $(1600)]);
  assert.deepEqual([line('FOOD_AND_DRINK').status, line('FOOD_AND_DRINK').usual_by_now_cents], ['on_pace', $(150)], 'a little past the mark is fine');

  tx('2026-11-14', -80, 'FOOD_AND_DRINK');
  assert.deepEqual([line('FOOD_AND_DRINK').status, line('FOOD_AND_DRINK').heading_over_cents], ['ahead', $(100)]);
  assert.equal(line('FOOD_AND_DRINK', { today: '2026-11-04' }).status, 'on_pace', 'too early in the month to tell');
  assert.equal(line('FOOD_AND_DRINK', { today: '2026-11-30' }).status, 'on_pace', 'the month is over and it held');
  assert.equal(line('FOOD_AND_DRINK', { month: '2026-11', today: '2026-12-01' }).status, 'within');
});

test('the heads-up appears, moves from "on pace to go over" to "over", and clears', () => {
  const { db, tx, set, alerts } = setup();
  assert.deepEqual(alerts(), []);
  set({ FOOD_AND_DRINK: '300', TRAVEL: '100' });
  assert.deepEqual(alerts(), []);
  tx('2026-11-10', -250, 'FOOD_AND_DRINK');
  assert.deepEqual(alerts().map((a) => [a.title, a.detail, a.action.hash]), [['Food and drink is on pace to go over budget', '$250 spent of $300', '#/budget']]);
  assert.deepEqual(alerts('2026-11-28'), [], 'by the end of the month that is fine');

  putAway(db, { key: alerts()[0].key }, { today: TODAY });
  assert.deepEqual(alerts(), []);
  tx('2026-11-12', -60, 'FOOD_AND_DRINK');
  assert.deepEqual(alerts().map((a) => a.title), ['Food and drink is over budget'], 'going over is new, even after dismissing');
  const trip = tx('2026-11-12', -140, 'TRAVEL');
  assert.deepEqual(alerts().map((a) => [a.title, a.detail]), [['2 budgets are over', 'Food and drink, Travel']], 'one card, however many');

  correctTransaction(db, 'production', trip, { category: 'NOT_SPENDING' });
  set({ FOOD_AND_DRINK: '700' });
  assert.deepEqual(alerts(), [], 'clears by itself');
  tx('2026-11-13', -600, 'FOOD_AND_DRINK');
  assert.equal(alerts().length, 1);
  assert.deepEqual(alerts('2026-12-01'), [], 'a new month starts clean');
});

test('suggestions: the average of the last full months, rounded up, with rare spending marked', () => {
  const { tx, get } = setup();
  assert.deepEqual(get().suggestions.items, []);
  tx('2026-11-02', -90, 'MEDICAL');
  assert.deepEqual([get().suggestions.month_count, get().suggestions.items[0].amount_cents], [0, $(90)], 'the last 30 days when there is no full month');

  for (const [m, dollars] of [['08', 400], ['09', 430], ['10', 481]]) tx(`2026-${m}-03`, -dollars, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
  tx('2026-09-20', -900, 'TRAVEL');
  tx('2026-10-20', -300, null);
  const { suggestions, usual } = get();
  assert.equal(suggestions.month_count, 3);
  assert.deepEqual(suggestions.items.map((s) => [s.category, s.average_cents, s.amount_cents, s.is_regular]), [
    ['FOOD_AND_DRINK', $(437), $(440), true], ['TRAVEL', $(300), $(300), false],
  ]);
  assert.equal(usual.FOOD_AND_DRINK_GROCERIES, $(437));
  assert.equal(usual[ALL_SPENDING], Math.round($(2511) / 3));
});

test('Simple view: set the suggested budget, change it, undo, go back a month', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: 'production' });
  db.exec('DELETE FROM budgets');
  // Early in a month the sample may have no food spending yet.
  db.exec(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary)
    SELECT id, 'plaid', 'food-today', date('now', 'localtime'), -2500, 'Pretend Shop', 'FOOD_AND_DRINK' FROM accounts WHERE subtype = 'checking' LIMIT 1`);
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const food = () => budgetOverview(db, 'production').lines.find((l) => l.category === 'FOOD_AND_DRINK')?.budget_cents;

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/overview` });
  await cdp.waitFor(`document.querySelector('.key[href="#/budget"] strong')?.textContent === 'Set a budget'`);
  await click('.key[href="#/budget"]');
  await cdp.waitFor(`document.querySelectorAll('#bg-setup-lines li').length > 3`);
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`), false);
  await click('#bg-setup-save');
  await cdp.waitFor(`document.querySelector('#bg-lines [data-category="FOOD_AND_DRINK"]') != null && document.getElementById('bg-setup').hidden`);
  const first = food();
  assert.ok(first > 0);

  await click('#bg-lines [data-category="FOOD_AND_DRINK"] button');
  await cdp.waitFor(`document.querySelector('.fix-dlg[open] input[name=amount]') != null`);
  await cdp.evalJs(`document.querySelector('.fix-dlg input[name=amount]').value = 'lots'`);
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`/Enter an amount/.test(document.querySelector('.fix-dlg .ask-error').textContent)`);
  await cdp.evalJs(`document.querySelector('.fix-dlg input[name=amount]').value = '1234'`);
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`/of \\$1,234/.test(document.querySelector('#bg-lines [data-category="FOOD_AND_DRINK"]')?.textContent ?? '')`);
  assert.equal(food(), 123400);
  await click('.toast-action');
  await cdp.waitFor(`/ of \\$(?!1,234)/.test(document.querySelector('#bg-lines [data-category="FOOD_AND_DRINK"]')?.textContent ?? '')`);
  assert.equal(food(), first);

  await click('#bg-lines [data-category="FOOD_AND_DRINK"] button');
  await cdp.waitFor(`document.querySelector('.fix-dlg[open] .danger') != null`);
  await click('.fix-dlg .danger');
  await cdp.waitFor(`document.querySelector('#bg-lines [data-category="FOOD_AND_DRINK"]') == null && /Food and drink/.test(document.getElementById('bg-rest').textContent)`);
  assert.equal(food(), undefined);
  assert.deepEqual(cdp.getConsoleErrors().filter((e) => !/400/.test(JSON.stringify(e))), []);
});

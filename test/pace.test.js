import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { spendingPace } from '../src/services/pace.js';
import { report } from '../src/services/reports.js';
import { seedDemo } from '../demo/seed.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const ENV = 'production';
function setup() {
  const db = openDatabase(':memory:');
  const conn = db.prepare("INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name) VALUES ('plaid', 'production', 'i', 't', 'Pretend Bank')").run().lastInsertRowid;
  const account = (name, currency = 'USD') => Number(db.prepare("INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind, currency) VALUES (?, ?, ?, 'depository', 'checking', 'asset', ?)").run(conn, name, name, currency).lastInsertRowid);
  let n = 0;
  const tx = (on, date, dollars, primary = 'FOOD_AND_DRINK') => db.prepare("INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary) VALUES (?, 'plaid', ?, ?, ?, 'Shop', ?)").run(on, `t${n++}`, date, dollars * 100, primary);
  return { db, account, tx };
}

test('this month next to a usual one: averages full months, and handles short and long months', () => {
  const { db, account, tx } = setup();
  const a = account('Checking');
  const b = account('Other');
  const euro = account('Euro', 'EUR');
  tx(a, '2026-11-02', -100); tx(a, '2026-11-30', -50);
  tx(a, '2026-12-02', -200); tx(a, '2026-12-31', -60);
  tx(a, '2027-01-03', -30); tx(b, '2027-01-04', -10);
  tx(a, '2027-01-04', 500, 'INCOME'); tx(a, '2027-01-04', -400, 'TRANSFER_OUT'); tx(a, '2027-01-04', 5); // a refund
  tx(euro, '2027-01-03', -999);

  const p = spendingPace(db, ENV, { today: '2027-01-05' });
  assert.equal(p.usual_month_count, 2, 'October has no history');
  assert.equal(p.days.length, 31);
  assert.equal(p.spent_cents, report(db, ENV, { from: '2027-01-01', to: '2027-01-05' }).summary.spending_cents, 'the same as Reports');
  assert.equal(p.usual_by_now_cents, 15000);
  assert.equal(p.usual_month_cents, 20500, 'the whole of November and December');
  assert.equal(p.days[4].spent_cents, p.spent_cents);
  assert.equal(p.days[5].spent_cents, null, 'days to come are empty');

  // February is shorter, but what was spent on the 30th and 31st still counts at its end.
  const feb = spendingPace(db, ENV, { today: '2027-02-01' });
  assert.equal(feb.days.length, 28);
  assert.equal(feb.days.at(-1).usual_cents, feb.usual_month_cents);
  assert.equal(feb.usual_month_cents, Math.round((15000 + 26000 + p.spent_cents) / 3));

  assert.equal(spendingPace(db, ENV, { today: '2027-01-05', accountIds: [b] }).spent_cents, 1000);
  assert.equal(spendingPace(db, ENV, { today: '2027-01-05', accountIds: [] }).spent_cents, 0);
  assert.equal(spendingPace(db, ENV, { today: '2026-11-05' }).usual_month_cents, null, 'nothing to compare with yet');
  db.close();
});

test('Reports: this month is drawn next to a usual month, and by month for anything else', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db);
  const app = createApp({ db, plaid: createFakePlaid({ env: ENV }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let cdp = null;
  t.after(async () => { await cdp?.close(); server.close(); server.closeAllConnections?.(); db.close(); });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 740, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/reports` });
  await cdp.waitFor(`document.querySelector('#rp-pace-chart svg') != null && document.getElementById('rp-by-month').hidden`);
  assert.match(await cdp.evalJs(`document.getElementById('rp-pace-text').textContent`), /usual.* by this day\. You spent \$/);
  assert.ok(await cdp.evalJs(`document.documentElement.scrollWidth`) <= 320);
  await cdp.evalJs(`document.querySelector('[data-range="last_90"]').click()`);
  await cdp.waitFor(`document.getElementById('rp-pace').hidden && !document.getElementById('rp-by-month').hidden`);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

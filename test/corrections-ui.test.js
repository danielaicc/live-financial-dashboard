import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { report } from '../src/services/reports.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('Simple view: fix a category from Reports, make it a rule, undo it, and add cash by hand', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db, { environment: 'production' });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const set = (selector, value) => cdp.evalJs(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)};
    e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const flights = () => report(db, 'production', { category: 'TRAVEL_FLIGHTS', text: 'Corner' }).summary.transaction_count;

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `${base}/#/reports?range=all&text=Corner` });
  await cdp.waitFor(`document.querySelector('#rp-transactions .cat') != null`);
  const total = report(db, 'production', { text: 'Corner' }).summary.transaction_count;

  await click('#rp-transactions .cat');
  await cdp.waitFor(`document.querySelector('.fix-dlg[open]') != null`);
  await set('.fix-dlg select[name=category]', 'TRAVEL_FLIGHTS');
  await click('.fix-always input');
  await cdp.waitFor(`/${total} past transactions will change/.test(document.querySelector('.fix-effect').textContent)`);
  assert.equal(flights(), 0, 'nothing is saved before Save');
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`document.querySelector('.toast-action') != null && document.querySelector('#rp-transactions .cat')?.textContent === 'Flights'`);
  assert.equal(flights(), total);
  await click('.toast-action');
  await cdp.waitFor(`document.querySelector('#rp-transactions .cat')?.textContent === 'Food and drink'`);
  assert.equal(flights(), 0);

  await cdp.evalJs(`location.hash = '#/categories'`);
  await cdp.waitFor(`document.querySelectorAll('#ct-check button').length > 0 && !document.getElementById('ct-changes-section').hidden`);
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`), false);
  await click('#ct-add');
  await cdp.waitFor(`document.querySelector('.fix-dlg[open] input[inputmode=decimal]') != null`);
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`/amount/.test(document.querySelector('.fix-dlg .ask-error')?.textContent || '')`);
  await set('.fix-dlg input[inputmode=decimal]', '12.50');
  await set('.fix-dlg input[maxlength="120"]', 'Farmers market');
  await click('.fix-dlg button[type=submit]');
  await cdp.waitFor(`document.querySelector('.fix-dlg') == null && /Farmers market/.test(document.getElementById('ct-check').textContent)`);
  assert.equal(report(db, 'production', { text: 'Farmers market' }).transactions[0].amount_cents, -1250);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createLocalSampleData } from '../src/sample/local.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

async function open(t, chromePath, metrics = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }) {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }), sampleData: createLocalSampleData() });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(async () => {
    await cdp.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  await cdp.send('Emulation.setDeviceMetricsOverride', metrics);
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await cdp.waitFor(`document.querySelector('#welcome-import')?.getClientRects().length > 0`);
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  return { db, cdp, click };
}

test('first run: a phone in Simple view goes from the welcome to an imported file', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const { db, cdp, click } = await open(t, chromePath, { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth <= innerWidth`), true, 'no sideways scrolling');
  await click('#welcome-import');
  await cdp.waitFor(`document.querySelector('.view[data-view="import"]:not([hidden]) #im-bank-help select') != null`);
  const help = await cdp.evalJs(`(() => {
    const select = document.querySelector('#im-bank-help select');
    select.value = 'Chase';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return document.querySelector('#im-bank-help .bank-help-steps').textContent;
  })()`);
  assert.match(help, /CSV/);

  await cdp.evalJs(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['Date,Description,Amount\\n12/02/2026,CORNER MARKET,-18.40\\n12/05/2026,METRO PASS,-32.00\\n'], 'bank.csv', { type: 'text/csv' }));
    const input = document.getElementById('im-file');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.querySelector('.import-inline-add') != null`);
  // The suggested name is good enough: saving takes no typing.
  await click('.import-inline-add button[type="submit"]');
  await cdp.waitFor(`document.querySelector('#im-previews .import-card button.primary')?.textContent.includes('Import 2 transactions')`);
  await click('#im-previews .import-card button.primary');
  await cdp.waitFor(`document.querySelector('#im-previews .import-card a[href="#/overview"]') != null`);
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 2);
  assert.equal(await cdp.evalJs(`document.documentElement.dataset.experienceMode`), 'simple');

  // With data, the welcome is gone and what is left to do takes its place.
  await click('#im-previews .import-card a[href="#/overview"]');
  await cdp.waitFor(`document.getElementById('ov-welcome')?.textContent.includes('2 of 3 done')`);
  assert.equal(await cdp.evalJs(`document.querySelector('#welcome-import') === null`), true);
});

test('first run: sample data opens and closes, and a skipped welcome stays away', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const { db, cdp, click } = await open(t, chromePath);

  await click('#side-add-account');
  assert.equal(await cdp.evalJs(`document.querySelector('#add-menu a[href="#/import"]').getClientRects().length > 0`), true, 'The Add button offers a bank file in Simple view');
  await cdp.evalJs(`document.getElementById('add-menu').hidePopover()`);
  await click('#welcome-sample');
  await cdp.waitFor(`document.querySelector('#sample-banner:not([hidden])') != null && document.querySelector('#ov-grid')?.textContent.includes('Net worth')`);
  const during = await cdp.evalJs(`({ practice: !document.getElementById('practice-banner').hidden, text: document.getElementById('sample-banner').textContent })`);
  assert.equal(during.practice, false);
  assert.doesNotMatch(during.text, /user_good|Plaid/);
  assert.equal(db.prepare('SELECT COUNT(*) FROM accounts').pluck().get(), 0);

  await click('#sample-exit');
  await cdp.waitFor(`document.getElementById('sample-banner')?.hidden && document.querySelector('#welcome-dismiss')?.getClientRects().length > 0`);
  await click('#welcome-dismiss');
  await cdp.waitFor(`document.querySelector('#welcome-import') === null`);
  await cdp.send('Page.reload');
  await cdp.waitFor(`document.getElementById('ov-welcome')?.textContent.includes('Nothing here yet')`);
  assert.equal(await cdp.evalJs(`document.querySelector('#welcome-import') === null`), true);
});

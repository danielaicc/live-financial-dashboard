/** The SimpleFIN steps on Banks & sync, on a phone, from an empty dashboard to a disconnected feed. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createSimpleFinClient } from '../src/providers/simplefin.js';
import { createBankFeedRoutes, createBankFeeds } from '../src/services/bankFeeds.js';
import { createFakePlaid } from './fake-plaid.js';
import { createFakeSimpleFin, feedAccount, feedTxn, SETUP_TOKEN } from './fake-simplefin.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('a phone connects SimpleFIN, says what each account is, and disconnects', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  const today = new Date().toISOString().slice(0, 10);
  const fake = createFakeSimpleFin({
    accounts: [
      feedAccount('A1', 'Everyday Checking (1234)', '1500.25', [feedTxn('t1', today, '-42.10', 'GROCERY STORE')]),
      feedAccount('A2', 'Rewards Visa (9876)', '200.10'),
      { ...feedAccount('A3', 'Bonus points', '52000'), currency: 'https://points.example/miles' },
    ],
  });
  let secret = null;
  const bankFeeds = createBankFeeds({
    db, provider: createSimpleFinClient({ fetchImpl: fake.fetchImpl }), environment: 'production',
    readSecret: () => secret, saveSecret: (v) => { secret = v; },
  });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }), bankFeeds, routes: [createBankFeedRoutes({ bankFeeds })] });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(async () => {
    await cdp.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  const run = (js) => cdp.evalJs(js);
  const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const paste = async (text) => {
    await run(`document.querySelector('#sf-token').value = ${JSON.stringify(text)}`);
    await click('#sf-connect');
  };
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/settings` });
  await cdp.waitFor(`document.querySelector('#sf-token')?.getClientRects().length > 0`);
  assert.match(await run(`document.querySelector('#bank-feeds-panel').textContent`), /doesn't send card interest rates or payment due dates/);

  // A bad token says so next to the box and moves nothing.
  await paste('nope');
  await cdp.waitFor(`document.querySelector('#sf-token-error').textContent.includes('setup token')`);

  await paste(SETUP_TOKEN);
  await cdp.waitFor(`document.querySelectorAll('#sf-accounts > li').length === 3`);
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'no sideways scrolling');
  const list = await run(`document.querySelector('#sf-accounts').innerText`);
  assert.match(list, /You owe \$200\.10/);
  assert.match(list, /Points or miles/);
  await click('#sf-save');
  await cdp.waitFor(`document.querySelector('#sf-connection')?.textContent.includes('2 accounts') && document.querySelector('#bank-feeds-section').hidden`);
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);
  assert.equal(await run(`document.querySelector('#env-badge').textContent`), 'Real accounts');

  await click('#sf-remove');
  await cdp.waitFor(`document.querySelector('dialog[open] #ask-ok') != null`);
  await click('dialog[open] #ask-ok');
  await cdp.waitFor(`document.querySelector('#sf-connection') === null && document.querySelector('#sf-token') != null`);
  assert.equal(secret, null);
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1, 'history is kept by default');
});

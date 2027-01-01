import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('All accounts, a page for each, and the list in the laptop menu', { timeout: 60_000 }, async (t) => {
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
  const js = (code) => cdp.evalJs(code);
  const text = (selector) => js(`document.querySelector(${JSON.stringify(selector)}).innerText`);
  const size = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const open = (hash) => js(`location.hash = ${JSON.stringify(hash)}`);
  const loaded = (name) => cdp.waitFor(`document.getElementById('ac-title').textContent === ${JSON.stringify(name)} && document.querySelector('#ac-chart svg') && document.querySelectorAll('#ac-recent .tr-row, #ac-recent p').length > 0`);
  const idOf = (name) => js(`meta.accounts.find((a) => a.display_name === ${JSON.stringify(name)}).id`);

  await size(1280, 900);
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/accounts` });
  await cdp.waitFor(`document.querySelectorAll('.ac-row').length > 0`);
  const count = await js('meta.accounts.length');
  assert.equal(await js(`document.querySelectorAll('.ac-row').length`), count);
  assert.equal(await js(`document.querySelectorAll('#side-accounts a').length`), count, 'the menu lists every account');
  assert.equal(await js(`Math.round(document.querySelector('.side-foot').getBoundingClientRect().bottom) <= innerHeight`), true, 'the switches stay in reach');

  // A card: what it owes, its details, and its own transactions.
  const card = await idOf('Travel card');
  await js(`document.querySelector('.ac-row[href="#/account?id=${card}"]').click()`);
  await loaded('Travel card');
  assert.equal(await text('#ac-label'), 'Owed now');
  assert.equal(await text('#ac-balance'), await js(`money(meta.accounts.find((a) => a.id === ${card}).balance_cents)`));
  assert.match(await text('#ac-facts'), /Limit used[\s\S]*Payment due[\s\S]*Interest rate[\s\S]*Spent/);
  assert.equal(await js(`document.querySelector('#side-accounts a[aria-current=page]').textContent.startsWith('Travel card')`), true);
  assert.equal(await js(`document.querySelector('#page-tabs .active').textContent`), 'All accounts');
  const yearly = await text('#ac-delta');
  await js(`document.querySelector('#ac-ranges [data-days="30"]').click()`);
  await cdp.waitFor(`/30 days/.test(document.getElementById('ac-delta').textContent)`);
  assert.match(yearly, /in a year/);

  // Rename it, label it, and it shows everywhere. Then hide it and bring it back.
  const submit = (fill) => js(`(() => { document.getElementById('ac-edit').click(); const f = document.querySelector('#ask form'); ${fill}; f.requestSubmit(document.getElementById('ask-ok')); })()`);
  await submit(`f.elements.nickname.value = 'Trips'`);
  await loaded('Trips');
  assert.equal(await js(`document.querySelector('#side-accounts a.active .sa-name').textContent`), 'Trips');
  await js(`document.getElementById('ac-all').click()`);
  await cdp.waitFor(`document.querySelectorAll('#tr-list .tr-row').length > 8`);
  assert.equal(await js(`[...document.querySelectorAll('#tr-list .tr-row small')].every((e) => e.textContent.includes('Trips'))`), true);
  await open(`#/account?id=${card}`);
  await loaded('Trips');
  await submit('f.elements.hide.checked = true');
  await cdp.waitFor(`currentView === 'accounts' && document.querySelectorAll('.ac-row').length === ${count - 1}`);
  await open(`#/account?id=${card}`);
  await cdp.waitFor(`currentView === 'accounts' && /hidden/.test(document.body.innerText)`);

  // One person's view: an account that is not theirs brings everyone back.
  const sams = await idOf('Cash back card');
  const alex = await js(`String(meta.people.find((p) => p.name === 'Alex').id)`);
  await js(`document.querySelector('#who-pick [data-person="${alex}"]').click()`);
  await cdp.waitFor(`Household.person === ${JSON.stringify(alex)} && document.querySelectorAll('.ac-row').length < ${count - 1}`);
  await open(`#/account?id=${sams}`);
  await loaded('Cash back card');
  assert.equal(await js('Household.person'), null);

  // Every kind of account opens, on a narrow phone, without running off the side.
  await size(320, 740);
  for (const a of await js('meta.accounts.map((x) => ({ id: x.id, name: x.display_name }))')) {
    await open(`#/account?id=${a.id}`);
    await loaded(a.name);
    assert.equal(await js('document.documentElement.scrollWidth'), 320, a.name);
  }
  assert.equal(await js(`Math.min(...[...document.querySelectorAll('#ac-ranges button, #ac-edit')].map((e) => e.getBoundingClientRect().height)) >= 44`), true);

  // The old address of one account still works.
  await open(`#/overview?scope=acct:${sams}`);
  await cdp.waitFor(`currentView === 'overview'`);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { seedDemo } from '../demo/seed.js';
import { correctMany, getTransaction, listChanges, undoChange } from '../src/services/corrections.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const ENV = 'production';
const GROCERIES = 'FOOD_AND_DRINK_GROCERIES';
const seeded = () => {
  const db = openDatabase(':memory:');
  seedDemo(db);
  return db;
};

test('several transactions change as one, with one undo, or not at all', () => {
  const db = seeded();
  const ids = db.prepare('SELECT id FROM transactions ORDER BY date DESC LIMIT 3').all().map((r) => r.id);
  const before = ids.map((id) => getTransaction(db, ENV, id).category_detailed);
  const count = listChanges(db).length;

  const change = correctMany(db, ENV, [...ids, ids[0]], GROCERIES);
  assert.deepEqual(ids.map((id) => getTransaction(db, ENV, id).category_detailed), ids.map(() => GROCERIES));
  assert.equal(listChanges(db).length, count + 1);
  assert.match(listChanges(db)[0].summary, /^3 transactions: Groceries$/);
  undoChange(db, change.change_id);
  assert.deepEqual(ids.map((id) => getTransaction(db, ENV, id).category_detailed), before);

  for (const [list, category] of [[[], GROCERIES], ['x', GROCERIES], [['x'], GROCERIES], [ids, 'NOPE'], [ids, ''], [ids, undefined], [[...ids, 999999], GROCERIES], [Array.from({ length: 501 }, (_, i) => i + 1), GROCERIES]]) {
    assert.throws(() => correctMany(db, ENV, list, category), { name: /Error/ });
  }
  assert.deepEqual(ids.map((id) => getTransaction(db, ENV, id).category_detailed), before, 'one bad id leaves the rest alone');
  db.close();
});

test('Transactions page: search, filter, days, show more, and change several with undo', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = seeded();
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
  const rows = () => cdp.evalJs(`document.querySelectorAll('.tr-row').length`);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 740, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/transactions` });
  await cdp.waitFor(`document.querySelectorAll('.tr-row').length === 100`);

  const phone = await cdp.evalJs(`(() => {
    const height = (sel) => Math.min(...[...document.querySelectorAll(sel)].map((e) => e.getBoundingClientRect().height));
    return { wide: document.documentElement.scrollWidth, bar: height('.tr-bar button'), tabs: [...document.querySelectorAll('.tabbar a span')].every((e) => e.scrollWidth <= e.closest('a').clientWidth),
      days: document.querySelectorAll('.tr-day h2').length, lists: document.querySelectorAll('.tr-day').length };
  })()`);
  assert.ok(phone.wide <= 320 && phone.bar >= 43.99 && phone.tabs, JSON.stringify(phone));
  assert.ok(phone.days > 10 && phone.days === phone.lists, 'every day has its own heading');

  await click('#tr-more');
  await cdp.waitFor(`document.querySelectorAll('.tr-row').length === 200`);
  assert.equal(await cdp.evalJs(`new Set([...document.querySelectorAll('.tr-row')].map((r) => r.dataset.id)).size`), 200);
  assert.equal(await cdp.evalJs(`[...document.querySelectorAll('.tr-day h2')].length === new Set([...document.querySelectorAll('.tr-day h2')].map((e) => e.textContent)).size`), true, 'a day split over two pages is still one day');

  // Typing narrows the list and keeps the box focused; the address can be shared.
  await cdp.evalJs(`(() => { const i = document.getElementById('tr-text'); i.focus(); i.value = 'blue door'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await cdp.waitFor(`location.hash === '#/transactions?text=blue+door' && [...document.querySelectorAll('.tr-name')].every((n) => n.textContent === 'Blue Door Bistro')`);
  assert.equal(await cdp.evalJs(`document.activeElement.id`), 'tr-text');
  const found = await rows();

  // A filter shows as a button that removes it.
  await click('#tr-filter');
  await cdp.evalJs(`(() => { const s = document.getElementById('tr-range'); s.value = 'last_90'; s.dispatchEvent(new Event('change')); })()`);
  await cdp.waitFor(`document.querySelector('#tr-chips .chip')?.textContent === 'Last 90 days' && document.querySelectorAll('.tr-row').length < ${found}`);
  assert.equal(await cdp.evalJs(`document.getElementById('tr-filter-count').textContent`), '1');
  await click('#tr-chips .chip');
  await cdp.waitFor(`document.getElementById('tr-chips').hidden && document.querySelectorAll('.tr-row').length === ${found}`);

  // Change two, then undo.
  await click('#tr-select');
  await cdp.waitFor(`document.querySelectorAll('.tr-check input').length === ${found} && document.getElementById('tr-bulk-change').disabled`);
  await cdp.evalJs(`document.querySelectorAll('.tr-check input')[0].click(); document.querySelectorAll('.tr-row')[1].click()`);
  assert.equal(await cdp.evalJs(`document.getElementById('tr-bulk-count').textContent`), '2 selected');
  await click('#tr-bulk-change');
  await cdp.evalJs(`document.querySelector('.fix-dlg select').value = '${GROCERIES}'; document.querySelector('.fix-dlg form').requestSubmit()`);
  const named = `[...document.querySelectorAll('.tr-cat')].filter((c) => c.textContent === 'Groceries').length`;
  await cdp.waitFor(`${named} === 2 && document.getElementById('tr-bulk').hidden`);
  assert.equal(listChanges(db)[0].summary, '2 transactions: Groceries');
  await cdp.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Undo' && b.getClientRects().length).click()`);
  await cdp.waitFor(`${named} === 0`);

  // Pressing one opens it in a panel where it can be changed straight away.
  const first = await cdp.evalJs(`document.querySelector('.tr-row').dataset.id`);
  const row = `document.querySelector('.tr-row[data-id="${first}"]')`;
  await cdp.evalJs(`${row}.querySelector('.tr-name').click()`);
  await cdp.waitFor(`document.getElementById('tx-dlg').open && document.querySelector('#tx-dlg-edit:not([hidden]) select') != null`);
  const panel = await cdp.evalJs(`(() => { const d = document.getElementById('tx-dlg'); return Promise.all(d.getAnimations().map((a) => a.finished)).then(() => { const r = d.getBoundingClientRect(); return { left: r.left, width: r.width, bottom: r.bottom, top: r.top, inside: d.scrollWidth <= d.clientWidth }; }); })()`);
  assert.ok(panel.left === 0 && panel.width === 320 && Math.abs(panel.bottom - 740) < 1 && panel.top > 30 && panel.inside, `a sheet at the bottom of a phone: ${JSON.stringify(panel)}`);
  await cdp.evalJs(`document.querySelector('#tx-dlg-edit select').value = '${GROCERIES}'; document.getElementById('tx-dlg-edit').requestSubmit()`);
  await cdp.waitFor(`!document.getElementById('tx-dlg').open && ${row}.querySelector('.tr-cat').textContent === 'Groceries'`);

  // Nothing found offers a way back.
  await cdp.evalJs(`location.hash = '#/transactions?text=zzzz'`);
  await cdp.waitFor(`document.querySelector('.tr-none button') != null`);
  await click('.tr-none button');
  await cdp.waitFor(`document.querySelectorAll('.tr-row').length === 100`);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

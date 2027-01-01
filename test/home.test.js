import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

async function open(t) {
  const chromePath = requireChrome(t);
  if (!chromePath) return null;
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
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    cdp, base,
    size: (width, height, mobile = false) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }),
    visible: () => cdp.evalJs(`[...document.querySelectorAll('#ov-grid > .widget')].filter((w) => w.getClientRects().length).map((w) => w.dataset.widget)`),
    saved: async () => (await (await fetch(`${base}/api/ui-settings/overview-layout`)).json()).value,
    save: (value) => fetch(`${base}/api/ui-settings/overview-layout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value }) }),
  };
}
const READY = `document.querySelectorAll('#ov-keys .key').length === 3 && document.querySelector('#ov-spark .spark') != null && document.querySelector('#ov-flow .flow') != null`;

test('Home: four panels that fit about one screen, and money in adds up to where it went', { timeout: 60_000 }, async (t) => {
  const p = await open(t);
  if (!p) return;
  const { cdp, base } = p;
  await p.size(1440, 900);
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(READY);
  assert.deepEqual(await p.visible(), ['balance', 'attention', 'keys', 'flow']);
  const height = await cdp.evalJs(`document.documentElement.scrollHeight`);
  assert.ok(height < 1250, `Home is ${height}px tall`);
  assert.equal(await cdp.evalJs(`document.getElementById('ov-new-layout').hidden`), true, 'nothing to offer without an older layout');

  const sums = await cdp.evalJs(`(() => {
    const add = (sel) => [...document.querySelectorAll(sel)].reduce((sum, e) => sum + Number(e.textContent.replace(/[^0-9.]/g, '')), 0);
    return { from: add('.flow-from strong'), to: add('.flow-to strong') };
  })()`);
  assert.ok(sums.from > 0 && Math.abs(sums.from - sums.to) <= 7, `both sides match, give or take rounding: ${JSON.stringify(sums)}`);

  // Phone: no sideways scrolling, and rows big enough for a thumb.
  await p.size(320, 740, true);
  await cdp.send('Page.reload', {});
  await cdp.waitFor(READY);
  const phone = await cdp.evalJs(`({ wide: document.documentElement.scrollWidth, row: Math.min(...[...document.querySelectorAll('.flow-to li')].map((e) => e.getBoundingClientRect().height)), act: Math.min(...[...document.querySelectorAll('.at-actions > *')].map((e) => e.getBoundingClientRect().height)) })`);
  assert.ok(phone.wide <= 320 && phone.row >= 43.99 && phone.act >= 43.99, JSON.stringify(phone));

  // A category opens its transactions.
  const name = await cdp.evalJs(`document.querySelector('.flow-to button .flow-name').textContent`);
  await cdp.evalJs(`document.querySelector('.flow-to button').click()`);
  await cdp.waitFor(`location.hash.startsWith('#/transactions') && location.hash.includes('category=') && document.querySelectorAll('.tr-row').length > 0`);
  assert.ok(name.length > 2);

  // One account: its history and activity show too.
  await cdp.evalJs(`location.hash = '#/overview?scope=acct:' + meta.accounts.find((a) => a.is_card).id`);
  await cdp.waitFor(`document.querySelector('[data-widget="networth"]').hidden === false && document.querySelectorAll('#ov-recent tr').length > 1`);
  assert.deepEqual(await p.visible(), ['balance', 'flow', 'month', 'networth', 'recent']);
  await cdp.evalJs(`location.hash = '#/overview'`);
  await cdp.waitFor(`document.querySelector('[data-widget="networth"]').hidden && document.querySelector('[data-widget="keys"]').hidden === false`);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

test('Home: a layout someone arranged stays until they choose the new one', { timeout: 60_000 }, async (t) => {
  const p = await open(t);
  if (!p) return;
  const { cdp, base } = p;
  const mine = { widgets: ['balance', 'payday', 'budget', 'goals', 'briefing'].map((id) => ({ id, size: 'full', hidden: false })) };
  await p.save(mine);
  await p.size(1280, 800);
  const press = (text) => cdp.evalJs(`[...document.querySelectorAll('#ov-new-layout button')].find((b) => b.textContent === ${JSON.stringify(text)}).click()`);
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  const MINE = `document.querySelector('#ov-new-layout:not([hidden]) button')?.textContent === 'Show me' && document.querySelector('[data-widget="payday"]').hidden === false`;
  await cdp.waitFor(MINE);
  // Every panel they had still fills in.
  await cdp.waitFor(`['ov-payday', 'ov-budget', 'ov-goals', 'ov-briefing'].every((id) => document.getElementById(id).textContent.length > 20)`);
  const before = await p.visible();
  assert.equal(before[0], 'attention', 'alerts stay on top');

  await press('Show me');
  await cdp.waitFor(READY);
  assert.deepEqual(await p.visible(), ['balance', 'attention', 'keys', 'flow']);
  assert.deepEqual(await p.saved(), mine, 'looking saves nothing');
  await press('Go back to mine');
  await cdp.waitFor(MINE);
  assert.deepEqual(await p.visible(), before);

  await press('Show me');
  await cdp.waitFor(READY);
  await press('Use this');
  await cdp.waitFor(`document.getElementById('ov-new-layout').hidden && fetch('/api/ui-settings/overview-layout').then((r) => r.json()).then((d) => d.value.version === 2)`);
  await cdp.send('Page.reload', {});
  await cdp.waitFor(READY);
  assert.equal(await cdp.evalJs(`document.getElementById('ov-new-layout').hidden`), true, 'asked only once');
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

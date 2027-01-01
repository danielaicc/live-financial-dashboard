import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('menu: seven sections with tabs, old addresses, the Add button and a short laptop screen', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const size = (width, height, mobile = false) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  const shown = (view) => cdp.waitFor(`document.querySelector('.view[data-view="${view}"]:not([hidden])') != null && document.querySelector('#page-tabs .active')?.dataset.view === '${view}'`);

  await size(1280, 560);
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/goals` });
  await shown('goals');

  // Every page belongs to exactly one section, and its old address lights it up.
  const pages = await cdp.evalJs(`Object.keys(VIEWS).map((view) => ({ view, in: Object.values(Nav.SECTIONS).filter((s) => s.pages.some((p) => p.view === view)).length }))`);
  assert.deepEqual(pages.filter((p) => p.in !== 1), []);
  assert.deepEqual(await cdp.evalJs(`[...document.querySelectorAll('#nav .active')].map((a) => a.textContent)`), ['Plan']);
  assert.equal(await cdp.evalJs(`document.querySelector('#page-tabs .active').getAttribute('aria-current')`), 'page');

  // A short screen scrolls the menu instead of squashing its buttons.
  const heights = await cdp.evalJs(`['.jump', '#side-add-account'].map((s) => document.querySelector(s).getBoundingClientRect().height)`);
  assert.ok(heights.every((height) => height >= 34), `buttons keep their height: ${heights}`);

  // Add: three ways in, and it closes once one is picked.
  await cdp.evalJs(`document.getElementById('side-add-account').click()`);
  await cdp.waitFor(`document.getElementById('add-menu').matches(':popover-open')`);
  const box = await cdp.evalJs(`(() => { const m = document.getElementById('add-menu').getBoundingClientRect(); const b = document.getElementById('side-add-account').getBoundingClientRect(); return { gap: m.top - b.bottom, bottom: m.bottom, items: document.querySelectorAll('#add-menu .sheet-nav > *').length }; })()`);
  assert.ok(box.gap >= 0 && box.gap < 20 && box.bottom <= 560, JSON.stringify(box));
  assert.equal(box.items, 3);
  await cdp.evalJs(`document.querySelector('#add-menu a[href="#/import"]').click()`);
  await shown('import');
  assert.equal(await cdp.evalJs(`document.getElementById('add-menu').matches(':popover-open')`), false);

  // Phone: four sections and More, which lights up for what it holds.
  await size(320, 640, true);
  assert.equal(await cdp.evalJs(`document.querySelector('[data-more]').classList.contains('active')`), true);
  await cdp.evalJs(`document.querySelector('.tabbar [data-section="accounts"]').click()`);
  await shown('accounts');
  await cdp.evalJs(`location.hash = '#/loans'`);
  await shown('loans');
  const phone = await cdp.evalJs(`(() => { const t = document.querySelector('#page-tabs .active').getBoundingClientRect(); return { left: t.left, right: t.right, height: t.height, wide: document.documentElement.scrollWidth, more: document.querySelector('[data-more]').classList.contains('active') }; })()`);
  assert.ok(phone.left >= 0 && phone.right <= 320, `the open tab is in view: ${JSON.stringify(phone)}`);
  assert.ok(phone.height >= 43.99 && phone.wide <= 320, JSON.stringify(phone));
  assert.equal(phone.more, false);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

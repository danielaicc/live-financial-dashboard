import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('Hide amounts: dots everywhere, kept after a reload, and back with one tap', { timeout: 60_000 }, async (t) => {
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
  const home = `http://127.0.0.1:${server.address().port}/#/overview`;
  const ready = `document.querySelector('[data-widget="balance"] .sheet-legend strong') && document.querySelectorAll('.at-actions').length > 0`;
  // Anything a person could read as money, in text or in a label read aloud.
  const amounts = () => js(`(() => {
    const view = document.querySelector('.view:not([hidden])'); const found = [];
    const walk = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) if (/\\$\\s?\\d/.test(walk.currentNode.data)) found.push(walk.currentNode.data.trim());
    for (const e of view.querySelectorAll('[aria-label], [title]')) for (const a of ['aria-label', 'title']) if (/\\$\\s?\\d/.test(e.getAttribute(a) ?? '')) found.push(e.getAttribute(a));
    return found.concat([...document.querySelectorAll('#side-accounts .num')].map((e) => e.textContent).filter((x) => /\\d/.test(x)));
  })()`);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: home });
  await cdp.waitFor(ready);
  assert.deepEqual(await js(`['$1,234.56 left', 'CA$120 to $2.46k', 'CHF\\u00a01,200', '21.24% APR', 'Jan 14, 2027', '••4821'].map(Privacy.mask)`),
    ['$•••• left', 'CA$•••• to $••••', 'CHF\u00a0••••', '21.24% APR', 'Jan 14, 2027', '••4821']);
  assert.ok((await amounts()).length > 10);

  await js(`document.querySelector('.sidebar [data-hide-amounts]').click()`);
  assert.deepEqual(await amounts(), []);
  assert.equal(await js(`document.querySelector('.sidebar [data-hide-amounts]').getAttribute('aria-pressed')`), 'true');

  // New pages and sentences written by the server are covered too.
  for (const [view, done] of [['briefing', `document.querySelectorAll('#wb-changes li').length > 0`], ['transactions', `document.querySelectorAll('.tr-row').length > 0`],
    ['accounts', `document.querySelectorAll('.ac-row').length > 0`], ['budget', `document.querySelectorAll('#bg-lines .bg-bar').length > 0`], ['loans', `document.querySelectorAll('.loan-card').length > 0`]]) {
    await js(`location.hash = '#/${view}'`);
    await cdp.waitFor(`currentView === '${view}' && ${done}`);
    assert.deepEqual(await amounts(), [], view);
  }

  // Still hidden after a reload; the phone button shows them again, without a reload.
  await js(`location.hash = '#/overview'; window.__old = true; location.reload()`);
  await cdp.waitFor(`!window.__old && document.readyState === 'complete' && typeof Privacy !== 'undefined' && ${ready}`);
  assert.deepEqual(await amounts(), []);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 740, deviceScaleFactor: 1, mobile: true });
  const button = await js(`(() => { const r = document.querySelector('.topbar [data-hide-amounts]').getBoundingClientRect(); return { width: r.width, height: r.height, wide: document.documentElement.scrollWidth }; })()`);
  assert.ok(button.width >= 36 && button.height >= 36 && button.wide <= 320, JSON.stringify(button));
  await js(`document.querySelector('.topbar [data-hide-amounts]').click()`);
  assert.ok((await amounts()).length > 10);
  assert.equal(await js(`document.body.textContent.includes('$••••')`), false);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

test('each page has one filled button at most', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  seedDemo(db);
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let cdp = null;
  t.after(async () => { await cdp?.close(); server.close(); server.closeAllConnections?.(); db.close(); });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/overview` });
  await cdp.waitFor(`document.querySelectorAll('#side-accounts a').length > 0`);
  for (const view of ['overview', 'transactions', 'categories', 'calendar', 'payday', 'budget', 'goals', 'accounts', 'cards', 'investments', 'assets', 'loans', 'reports', 'interest', 'import']) {
    await cdp.evalJs(`location.hash = '#/${view}'`);
    await cdp.waitFor(`currentView === '${view}' && !document.querySelector('.view[data-view="${view}"]').hidden`);
    const filled = await cdp.evalJs(`[...document.querySelectorAll('.sidebar .primary, .topbar .primary, .view[data-view="${view}"] .primary')].filter((b) => b.checkVisibility() && getComputedStyle(b).backgroundColor !== 'rgba(0, 0, 0, 0)').map((b) => b.textContent.trim())`);
    assert.ok(filled.length <= 1, `${view}: ${filled.join(', ')}`);
  }
});

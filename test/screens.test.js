import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createWebLogin } from '../src/webAuth.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, isTransientNavigationError, requireChrome } from './cdp-helper.js';

const SAVE_SCREENSHOTS = process.env.SAVE_SCREENSHOTS === '1';
const SCREENSHOT_DIR = path.resolve('test-screenshots');

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const SCREENS = [
  { view: 'transactions', ready: `document.querySelectorAll('.tr-row').length > 0` },
  { view: 'overview', ready: `document.querySelectorAll('#ov-tiles .stat').length >= 3` },
  { view: 'reports', ready: `document.querySelectorAll('#rp-transactions tr').length > 0` },
  { view: 'calendar', ready: `document.querySelectorAll('#cal-days button').length > 0 && document.querySelectorAll('#cal-recurring li').length > 0` },
  { view: 'payday', ready: `document.querySelectorAll('#pd-working li').length === 5 && Boolean(document.querySelector('#pd-chart svg'))` },
  { view: 'briefing', ready: `document.querySelectorAll('#wb-changes li').length > 0 && document.querySelectorAll('#wb-due li').length > 0` },
  { view: 'budget', ready: `document.querySelectorAll('#bg-lines .bg-bar').length === 6` },
  { view: 'goals', ready: `document.querySelectorAll('#gl-lines .bg-bar').length === 2 && document.querySelectorAll('#gl-working li').length === 5` },
  { view: 'interest', ready: `document.querySelectorAll('#in-cards tr').length > 0` },
  { view: 'accounts', ready: `document.querySelectorAll('.ac-row').length > 0` },
  { view: 'cards', ready: `document.querySelectorAll('#cd-accounts tr').length > 0 && document.getElementById('cd-payoff-section')?.hidden === false` },
  { view: 'assets', ready: `document.querySelectorAll('#as-summary .stat').length > 0` },
  { view: 'credit', ready: `document.querySelectorAll('#cr-latest > *').length > 0 && document.querySelectorAll('#cr-live-stats .stat').length > 0` },
  { view: 'loans', ready: `document.querySelectorAll('#manual-entries tr').length > 0 && document.querySelectorAll('.loan-card').length === 2` },
  { view: 'investments', ready: `document.querySelectorAll('#inv-accounts tbody tr').length === 5 && document.querySelectorAll('#inv-mix .hbar').length === 5` },
  { view: 'import', ready: `document.querySelectorAll('#im-account-kind option').length > 0` },
  { view: 'settings', ready: `document.querySelectorAll('#connections li').length > 0` },
];

// Each page is reached the way a person would: its section in the menu, then its tab.
const MENU = {
  home: ['overview', 'briefing'], transactions: ['transactions', 'categories'], upcoming: ['calendar', 'payday'], plan: ['budget', 'goals'],
  accounts: ['accounts', 'cards', 'investments', 'assets', 'loans', 'credit'], reports: ['reports', 'interest'], settings: ['settings', 'import'],
};
async function openFromMenu(cdp, view) {
  const section = Object.keys(MENU).find((key) => MENU[key].includes(view));
  await cdp.evalJs(`document.querySelector('#nav a[data-section="${section}"]').click()`);
  await cdp.waitFor(`document.querySelector('#nav a[data-section="${section}"]').classList.contains('active') && document.querySelector('#page-tabs a[data-view="${view}"]') != null`);
  await cdp.evalJs(`document.querySelector('#page-tabs a[data-view="${view}"]').click()`);
}

test('Issue #30 screens: every menu view renders cleanly on desktop and phone with zero console errors', { timeout: 90_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  seedDemo(db, { environment: 'production' });
  const plaid = createFakePlaid({ env: 'production' });
  const app = createApp({ db, plaid, capabilities: { linkSessions: true } });
  const { server, base } = await startServer(app);
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });

  // 1. Desktop (1280x800): switch to Advanced mode so every page has a tab, and open every page from the menu
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(`document.querySelectorAll('#ov-tiles .stat').length >= 3`);
  await cdp.evalJs(`document.querySelector('.sidebar [data-mode-set="advanced"]').click()`);
  await cdp.waitFor(`document.documentElement.dataset.experienceMode === 'advanced'`);

  for (const s of SCREENS) {
    await openFromMenu(cdp, s.view);
    await cdp.waitFor(`document.querySelector('.view[data-view="${s.view}"]:not([hidden])') != null && (${s.ready})`);
    const check = await cdp.evalJs(`({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      heading: (document.querySelector('.view[data-view="${s.view}"] h1')?.textContent || '').trim(),
    })`);
    assert.equal(check.overflow, false, `Desktop ${s.view} should have no horizontal overflow`);
    assert.ok(check.heading.length > 0, `Desktop ${s.view} should display a heading`);
    if (SAVE_SCREENSHOTS) {
      await cdp.screenshot(path.join(SCREENSHOT_DIR, `desktop-${s.view}.png`));
    }
  }
  assert.deepEqual(cdp.getConsoleErrors(), [], 'Desktop screens must have zero console/runtime errors');

  // 2. Phone (390x844): visit every view at phone width, check layout & zero console errors
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
    screenOrientation: { type: 'portraitPrimary', angle: 0 },
  });
  await cdp.send('Page.navigate', { url: `${base}/?phone=1#/overview` });
  await cdp.waitFor(`document.querySelector('.view[data-view="overview"]:not([hidden])') != null && document.querySelectorAll('#ov-tiles .stat').length >= 3`);

  for (const s of SCREENS) {
    await cdp.evalJs(`location.hash = '#/${s.view}'`);
    await cdp.waitFor(`document.querySelector('.view[data-view="${s.view}"]:not([hidden])') != null && (${s.ready})`);
    const overflow = await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`);
    assert.equal(overflow, false, `Phone ${s.view} should have no horizontal overflow`);
    if (SAVE_SCREENSHOTS) {
      await cdp.screenshot(path.join(SCREENSHOT_DIR, `phone-${s.view}.png`));
    }
  }
  assert.deepEqual(cdp.getConsoleErrors(), [], 'Phone screens must have zero console/runtime errors');
});

test('Issue #30 flows: add account by hand, import CSV, filter Reports & verify CSV download, undo import', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: { enabled: false, env: 'production' } });
  const { server, base } = await startServer(app);
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/#/import` });
  await cdp.waitFor(`document.querySelectorAll('#im-account-kind option').length > 0 && document.querySelector('#im-history tr') != null`);

  // 1. Add an account by hand
  await cdp.evalJs(`(() => {
    const wrap = document.getElementById('im-account-wrap');
    wrap.open = true;
    const form = document.getElementById('im-account-form');
    form.elements.institution.value = 'Riverbank';
    form.elements.name.value = 'Everyday Checking';
    form.elements.kind.value = 'checking';
    form.elements.balance.value = '1250.00';
    form.requestSubmit();
  })()`);
  await cdp.waitFor(`document.getElementById('im-accounts').textContent.includes('Everyday Checking')`);

  // 2. Import a made-up CSV file into the new account
  const csvBody = [
    'Date,Description,Amount',
    '2026-11-18,AURORA BAKERY TEST,-42.50',
    '2026-11-19,CEDAR HARDWARE TEST,-18.25',
  ].join('\n');
  await cdp.evalJs(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(csvBody)}], 'riverbank-nov.csv', { type: 'text/csv' }));
    const inp = document.getElementById('im-file');
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.querySelector('#im-previews button.primary') != null`);
  await cdp.evalJs(`document.querySelector('#im-previews button.primary').click()`);
  await cdp.waitFor(`document.getElementById('im-history').textContent.includes('riverbank-nov.csv')`);

  // 3. Open Reports, set date range, see imported transactions, and verify CSV download matches
  await cdp.evalJs(`location.hash = '#/reports'`);
  await cdp.waitFor(`document.querySelector('.view[data-view="reports"]:not([hidden])') != null`);
  await cdp.evalJs(`(() => {
    const from = document.getElementById('rp-from');
    const to = document.getElementById('rp-to');
    from.value = '2026-11-01';
    to.value = '2026-11-30';
    from.dispatchEvent(new Event('change', { bubbles: true }));
    to.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.getElementById('rp-transactions').textContent.includes('AURORA BAKERY TEST')`);

  const csvHref = await cdp.evalJs(`document.getElementById('rp-csv').getAttribute('href')`);
  assert.ok(csvHref && csvHref.startsWith('/api/report.csv'), `Expected CSV export href, got ${csvHref}`);
  const csvText = await (await fetch(`${base}${csvHref}`)).text();
  assert.ok(csvText.includes('AURORA BAKERY TEST'), 'Downloaded CSV must include imported transaction');
  assert.ok(csvText.includes('42.50'), 'Downloaded CSV must include imported amount');

  // 4. Undo the import from Import screen -> transactions disappear from Reports
  await cdp.evalJs(`location.hash = '#/import'`);
  await cdp.waitFor(`document.querySelector('#im-history button') != null`);
  await cdp.evalJs(`document.querySelector('#im-history button').click()`);
  await cdp.waitFor(`document.getElementById('ask')?.open === true`);
  await cdp.evalJs(`document.getElementById('ask-ok').click()`);
  await cdp.waitFor(`!document.getElementById('ask').open && !document.getElementById('im-history').textContent.includes('riverbank-nov.csv')`);

  await cdp.evalJs(`location.hash = '#/reports'`);
  await cdp.waitFor(`document.querySelector('.view[data-view="reports"]:not([hidden])') != null && !document.getElementById('rp-transactions').textContent.includes('AURORA BAKERY TEST')`);
  assert.deepEqual(cdp.getConsoleErrors(), [], 'Import/Reports/Undo flow must have zero console errors');
});

test('Issue #30 auth: wrong password error, sign in, and sign out on desktop and phone', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  seedDemo(db, { environment: 'production' });
  const webLogin = createWebLogin({ db, password: 'screen-test-password-30', always: true });
  const app = createApp({ db, plaid: { enabled: false, env: 'production' }, webLogin });
  const { server, base } = await startServer(app);
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });

  // 1. Desktop: redirected to /login.html, wrong password rejected, right password signs in, sign out redirects back
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/` });
  await cdp.waitFor(`location.pathname === '/login.html' && typeof document.getElementById('login-form')?.onsubmit === 'function'`);

  await cdp.evalJs(`(() => {
    document.getElementById('password').value = 'wrong-password-1234';
    document.getElementById('login-btn').click();
  })()`);
  await cdp.waitFor(`document.getElementById('login-error')?.hidden === false && document.getElementById('login-btn')?.disabled === false`);
  const errText = await cdp.evalJs(`document.getElementById('login-error').textContent`);
  assert.ok(errText.trim().length > 0, 'Wrong password must display an error message');
  assert.equal(await cdp.evalJs(`location.pathname`), '/login.html');

  await cdp.evalJs(`(() => {
    document.getElementById('password').value = 'screen-test-password-30';
    document.getElementById('login-btn').click();
  })()`);
  await cdp.waitFor(`location.pathname === '/' && document.querySelectorAll('#ov-tiles .stat').length >= 3`);
  assert.equal(await cdp.evalJs(`document.getElementById('signout-btn').hidden`), false);

  await cdp.evalJs(`document.getElementById('signout-btn').click()`);
  await cdp.waitFor(`location.pathname === '/login.html' && typeof document.getElementById('login-form')?.onsubmit === 'function'`);

  // 2. Phone width: sign in and sign out via More sheet (#signout-btn-2)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await cdp.evalJs(`(() => {
    document.getElementById('password').value = 'screen-test-password-30';
    document.getElementById('login-btn').click();
  })()`);
  await cdp.waitFor(`location.pathname === '/' && document.querySelectorAll('#ov-tiles .stat').length >= 3`);
  await cdp.evalJs(`document.querySelector('[data-more]').click()`);
  await cdp.waitFor(`document.getElementById('signout-btn-2')?.hidden === false`);
  await cdp.evalJs(`document.getElementById('signout-btn-2').click()`);
  await cdp.waitFor(`location.pathname === '/login.html'`);

  assert.deepEqual(cdp.getConsoleErrors(), [], 'Auth flow must have zero console/runtime errors');
});

test('Issue #30 demo: built live demo opens and clicks through every screen with zero console errors', { timeout: 90_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const site = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-demo-screens-'));
  t.after(() => fs.rmSync(site, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  execFileSync(process.execPath, [path.resolve('demo/build.mjs'), site], { stdio: 'ignore' });

  const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.join(site, name);
    if (!file.startsWith(site) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(`document.getElementById('demo-banner') != null && document.querySelectorAll('#ov-tiles .stat').length >= 3`, 15_000);
  await cdp.evalJs(`document.querySelector('.sidebar [data-mode-set="advanced"]').click()`);
  await cdp.waitFor(`document.documentElement.dataset.experienceMode === 'advanced'`);

  for (const s of SCREENS) {
    await openFromMenu(cdp, s.view);
    await cdp.waitFor(`document.querySelector('.view[data-view="${s.view}"]:not([hidden])') != null && (${s.ready})`);
  }
  assert.deepEqual(cdp.getConsoleErrors(), [], 'Live demo must have zero console/runtime errors across all screens');
});

test('Issue #30 guard: CDP error detector catches deliberate script exceptions and console.error calls, and waitFor survives mid-poll navigation', { timeout: 60_000 }, async (t) => {
  assert.equal(isTransientNavigationError(new Error('Inspected target navigated or closed')), true);
  assert.equal(isTransientNavigationError(new Error('Execution context was destroyed.')), true);
  assert.equal(isTransientNavigationError(new Error('Cannot find context with specified id')), true);
  assert.equal(isTransientNavigationError(new Error('ReferenceError: foo is not defined')), false);
  assert.equal(isTransientNavigationError(new Error('Chrome DevTools connection closed')), false);

  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(() => cdp.close());

  await cdp.send('Page.navigate', { url: 'data:text/html,<script>console.error("deliberate-test-err"); setTimeout(() => { nonExistentSymbolForTest(); }, 0);</script>' });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const errs = cdp.getConsoleErrors();
    if (
      errs.some((e) => e.kind === 'console.error' && e.text.includes('deliberate-test-err')) &&
      errs.some((e) => e.kind === 'exception' && e.text.includes('nonExistentSymbolForTest'))
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const errs = cdp.getConsoleErrors();
  assert.ok(errs.some((e) => e.kind === 'console.error' && e.text.includes('deliberate-test-err')), `Expected console.error capture, got ${JSON.stringify(errs)}`);
  assert.ok(errs.some((e) => e.kind === 'exception' && e.text.includes('nonExistentSymbolForTest')), `Expected uncaught exception capture, got ${JSON.stringify(errs)}`);

  // Verify waitFor survives a real client-side document replacement mid-poll (same pattern as /login.html -> /).
  const navServer = http.createServer((req, res) => {
    if (req.url === '/landed') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<div id="landed">ok</div>');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<script>setTimeout(() => location.replace("/landed"), 30);</script>');
    }
  });
  await new Promise((resolve) => navServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    navServer.close();
    navServer.closeAllConnections?.();
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${navServer.address().port}/start` });
  await cdp.waitFor(`document.getElementById('landed')?.textContent === 'ok'`);
});


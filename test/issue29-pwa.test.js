import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createWebLogin } from '../src/webAuth.js';
import { seedDemo } from '../demo/seed.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('Issue #29 HTTP & auth: manifest, PNG icons, offline page, and sw.js are served signed-out while keeping data protected', async (t) => {
  const db = openDatabase(':memory:');
  const webLogin = createWebLogin({ db, password: 'pwa-test-password-29', always: true });
  const app = createApp({ db, plaid: { enabled: false, env: 'production' }, webLogin });
  const { server, base } = await startServer(app);
  t.after(() => {
    server.close();
    db.close();
  });

  // Protected endpoints stay locked while signed out
  const rootRes = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(rootRes.status, 302);
  assert.equal((await fetch(`${base}/api/overview`)).status, 401);

  // Manifest works signed-out and declares standalone + PNG icons
  const manRes = await fetch(`${base}/manifest.webmanifest`);
  assert.equal(manRes.status, 200);
  const manifest = await manRes.json();
  assert.equal(manifest.name, 'Finances');
  assert.equal(manifest.short_name, 'Finances');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.ok(manifest.icons.some((i) => i.src === '/icon-192.png' && i.sizes === '192x192'));
  assert.ok(manifest.icons.some((i) => i.src === '/icon-512.png' && i.sizes === '512x512'));
  assert.ok(manifest.icons.some((i) => i.src === '/icon-maskable-512.png' && i.purpose === 'maskable'));

  const cfCoreSrc = fs.readFileSync(path.resolve('cloudflare/do-core.js'), 'utf8');

  // All PNG icons are real PNGs and allowed before sign-in on Node & Cloudflare
  for (const iconPath of ['/icon-180.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']) {
    const r = await fetch(`${base}${iconPath}`);
    assert.equal(r.status, 200, `${iconPath} should return 200 signed out`);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), `${iconPath} must be a valid PNG`);
    assert.ok(cfCoreSrc.includes(`'${iconPath}'`), `${iconPath} must be in Cloudflare PUBLIC_FILES`);
  }

  for (const p of ['/manifest.webmanifest', '/offline.html', '/sw.js']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, `${p} should return 200 signed out`);
    assert.ok(cfCoreSrc.includes(`'${p}'`), `${p} must be in Cloudflare PUBLIC_FILES`);
  }

  const offlineHtml = await (await fetch(`${base}/offline.html`)).text();
  assert.match(offlineHtml, /Your dashboard's computer seems to be off or asleep/i);
  assert.match(offlineHtml, /Nothing financial is stored on this phone/i);

  // Demo build omits sw.js, offline.html, and manifest.webmanifest
  const tmpDemo = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-demo-pwa-'));
  t.after(() => fs.rmSync(tmpDemo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  execFileSync(process.execPath, [path.resolve('demo/build.mjs'), tmpDemo], { stdio: 'ignore' });
  assert.equal(fs.existsSync(path.join(tmpDemo, 'sw.js')), false, 'Demo build should not ship sw.js');
  assert.equal(fs.existsSync(path.join(tmpDemo, 'offline.html')), false, 'Demo build should not ship offline.html');
  assert.equal(fs.existsSync(path.join(tmpDemo, 'manifest.webmanifest')), false, 'Demo build should not ship manifest');
});

test('Issue #29 browser: phone install guide, zero financial data in Cache Storage, and friendly offline page with working Retry', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  seedDemo(db, { environment: 'production' });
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

  await cdp.send('Network.enable');

  // 1. Phone width: "Put it on your phone" banner appears, opens guide dialog, and dismisses cleanly
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(`document.getElementById('phone-install-banner')?.hidden === false`);
  const phoneOverflow = await cdp.evalJs(`document.documentElement.scrollWidth <= window.innerWidth`);
  assert.equal(phoneOverflow, true, 'Phone install banner must not cause horizontal overflow');

  await cdp.evalJs(`document.getElementById('phone-install-open').click()`);
  await cdp.waitFor(`document.getElementById('phone-guide-dlg')?.open === true`);
  const guideText = await cdp.evalJs(`document.getElementById('phone-guide-dlg').textContent`);
  assert.match(guideText, /iPhone \(Safari\)/);
  assert.match(guideText, /Android \(Chrome\)/);
  assert.match(guideText, /Nothing financial is stored on your phone/i);
  await cdp.evalJs(`document.getElementById('phone-guide-ok').click()`);
  await cdp.waitFor(`document.getElementById('phone-guide-dlg')?.open === false`);

  // Dismiss banner and verify it stays hidden on reload
  await cdp.evalJs(`document.getElementById('phone-install-dismiss').click()`);
  await cdp.waitFor(`document.getElementById('phone-install-banner')?.hidden === true`);

  // 2. Browse financial views so /api/overview, /api/report, /api/meta run, wait for SW activation
  await cdp.send('Page.navigate', { url: `${base}/#/reports` });
  await cdp.waitFor(`document.querySelectorAll('#rp-transactions tr').length > 0`);
  await cdp.waitFor(`(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    return Boolean(reg && reg.active && navigator.serviceWorker.controller);
  })()`, 15_000);

  // 3. Inspect Cache Storage: MUST contain /offline.html and ZERO /api/* or data pages
  const cachedPaths = await cdp.evalJs(`(async () => {
    const names = await caches.keys();
    const urls = [];
    for (const n of names) {
      const cache = await caches.open(n);
      const reqs = await cache.keys();
      for (const r of reqs) urls.push(new URL(r.url).pathname);
    }
    return urls.sort();
  })()`);
  assert.ok(cachedPaths.includes('/offline.html'), `offline.html must be cached (got ${JSON.stringify(cachedPaths)})`);
  assert.equal(
    cachedPaths.some((p) => p.startsWith('/api/') || p === '/' || p === '/index.html' || p.startsWith('/mcp')),
    false,
    `No API or financial data page may ever be cached (got ${JSON.stringify(cachedPaths)})`
  );

  // 4. Stop the server (computer asleep/off) -> reloading / serves the friendly offline page from the service worker
  const port = server.address().port;
  let activeServer = server;
  t.after(() => {
    try { activeServer?.close(); activeServer?.closeAllConnections?.(); } catch { /* ignore */ }
  });
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
  activeServer = null;

  await cdp.send('Page.reload');
  await cdp.waitFor(`document.getElementById('offline-retry') != null`);
  const offlineTitle = await cdp.evalJs(`document.querySelector('h1')?.textContent || ''`);
  assert.match(offlineTitle, /Your dashboard's computer seems to be off or asleep/i);

  // 5. Bring the server back up on the same port -> clicking Retry loads the real dashboard
  activeServer = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  await cdp.evalJs(`document.getElementById('offline-retry').click()`);
  await cdp.waitFor(`document.querySelector('[data-view="reports"]:not([hidden]), [data-view="overview"]:not([hidden])') != null`);
});

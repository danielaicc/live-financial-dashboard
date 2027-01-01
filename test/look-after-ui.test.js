import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('look after itself: pick folders, turn on the backup, and review a watched file on a phone', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-look-after-ui-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'Downloads'), { recursive: true });
  const file = path.join(home, 'Downloads', 'bank.csv');
  fs.writeFileSync(file, 'Date,Description,Amount\n12/02/2026,CORNER MARKET,-18.40\n');
  fs.utimesSync(file, new Date('2026-12-05'), new Date('2026-12-05'));
  // The picker starts from the home folder of whoever runs the dashboard.
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const homeBefore = process.env[homeKey];
  const runtime = createRuntime({
    env: { PORT: '0', UPDATE_CHECK: 'false' }, loadDotenv: false, dataDir: path.join(root, 'data'), updates: null, inDocker: false,
    log: () => {}, warn: () => {}, error: () => {},
  });
  const { main } = await runtime.start();
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  process.env[homeKey] = home;
  t.after(async () => {
    process.env[homeKey] = homeBefore;
    await cdp.close();
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const pickDownloads = async () => {
    await cdp.waitFor(`[...document.querySelectorAll('.fd-item')].some((b) => b.textContent === 'Downloads')`);
    await cdp.evalJs(`[...document.querySelectorAll('.fd-item')].find((b) => b.textContent === 'Downloads').click()`);
    await cdp.waitFor(`document.getElementById('fd-use').textContent.includes('Downloads')`);
    await click('#fd-use');
  };

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${main.port}/#/import` });
  await cdp.waitFor(`document.getElementById('im-watch-choose')?.getClientRects().length > 0`);
  await click('#im-watch-choose');
  await pickDownloads();
  await cdp.waitFor(`document.querySelector('#im-ready-list button.primary') != null`);
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth <= innerWidth`), true, 'no sideways scrolling');
  await click('#im-ready-list button.primary');
  await cdp.waitFor(`document.querySelector('.import-inline-add button[type="submit"]') != null`);
  await click('.import-inline-add button[type="submit"]');
  await cdp.waitFor(`document.querySelector('#im-previews .import-card button.primary')?.textContent.includes('Import 1 transaction')`);
  await click('#im-previews .import-card button.primary');
  await cdp.waitFor(`document.getElementById('im-ready').hidden`);

  await cdp.evalJs(`location.hash = '#/settings?show=backups'`);
  await cdp.waitFor(`document.getElementById('ab-setup')?.getClientRects().length > 0`);
  await click('#ab-setup');
  await click('#ab-pick');
  await pickDownloads();
  await cdp.waitFor(`document.getElementById('ab-where').textContent.includes('Downloads')`);
  await cdp.evalJs(`(() => {
    for (const id of ['ab-pass', 'ab-confirm']) document.getElementById(id).value = 'a long passphrase';
    document.querySelector('#ab-form button[type="submit"]').click();
  })()`);
  await cdp.waitFor(`document.querySelector('.ab-facts') != null`);
  const saved = fs.readdirSync(path.join(home, 'Downloads', 'Finance Dashboard backups'));
  assert.equal(saved.filter((f) => f.endsWith('.pfdbak')).length, 1);
});

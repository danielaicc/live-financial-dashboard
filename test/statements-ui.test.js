/** PDF statements on the Import page, in a real browser. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime.js';
import { createPdfReader } from '../src/services/pdfReader.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';
import * as samples from './sample-statements.js';

test('drop PDF statements: import one that adds up, fix one that does not, on a phone', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-pdf-ui-'));
  const runtime = createRuntime({
    env: { PORT: '0', UPDATE_CHECK: 'false' }, loadDotenv: false, dataDir: dir, updates: null,
    log: () => {}, warn: () => {}, error: () => {},
  });
  const { main } = await runtime.start();
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(async () => {
    await cdp.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const api = (url, body) => fetch(`http://127.0.0.1:${main.port}${url}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  await api('/api/accounts', { name: 'Everyday', institution: 'Chase', kind: 'checking', mask: '4321' });
  await api('/api/accounts', { name: 'Lakeside', institution: 'Lakeside Bank', kind: 'checking', mask: '3131' });

  const drop = (name, bytes) => cdp.evalJs(`previewFile(new File([Uint8Array.from(atob('${bytes.toString('base64')}'), (c) => c.charCodeAt(0))], '${name}'))`);
  const card = `document.querySelector('#im-previews .import-card')`;
  const go = `${card}.querySelector('.import-card > .actions .primary')`;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${main.port}/#/import` });
  await cdp.waitFor(`typeof meta !== 'undefined' && meta?.accounts?.length === 2 && document.getElementById('im-drop').getClientRects().length > 0`);

  await drop('december.pdf', samples.chaseChecking());
  await cdp.waitFor(`${card}?.querySelector('.st-check.ok') != null`);
  assert.equal(await cdp.evalJs(`${go}.textContent`), 'Import 9 transactions');
  // The browser and the server's own reader must agree, or a watched file would be offered again.
  const reader = createPdfReader();
  const text = await reader.read(new Uint8Array(samples.chaseChecking()));
  reader.close();
  assert.equal(await cdp.evalJs(`Statements.read(new File([Uint8Array.from(atob('${samples.chaseChecking().toString('base64')}'), (c) => c.charCodeAt(0))], 'a.pdf'))`), text);
  await cdp.evalJs(`${go}.click()`);
  await cdp.waitFor(`${card}.textContent.includes('Added 9 transactions')`);

  await drop('may.pdf', samples.missingRow());
  await cdp.waitFor(`${card}?.querySelector('.st-edit .st-check.off')?.textContent.includes('$40.00 apart')`);
  assert.equal(await cdp.evalJs(`${go}.disabled`), true, 'cannot import before checking');
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth <= innerWidth`), true, 'no sideways scrolling');
  await cdp.evalJs(`(() => {
    const button = (text) => [...${card}.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
    button('Add a row').click();
    const row = [...${card}.querySelectorAll('.st-edit-row')].at(-1);
    row.children[1].value = 'Library fine';
    row.children[3].value = '40';
    row.children[3].dispatchEvent(new Event('input', { bubbles: true }));
    ${card}._refreshPreview(null); // as when an account is picked or added meanwhile
  })()`);
  await cdp.waitFor(`${card}.querySelectorAll('.st-edit-row').length === 3 && !${card}.querySelector('.busy')`);
  await cdp.waitFor(`${card}.querySelector('.st-edit .st-check.ok') != null`);
  await cdp.evalJs(`[...${card}.querySelectorAll('button')].find((b) => b.textContent === 'Use these rows').click()`);
  await cdp.waitFor(`${go}.textContent === 'Import 3 transactions' && !${go}.disabled`);
  await cdp.evalJs(`${go}.click()`);
  await cdp.waitFor(`${card}.textContent.includes('Added 3 transactions')`);

  await drop('both.pdf', samples.creditUnion());
  await cdp.waitFor(`document.querySelectorAll('.import-card').length === 4 && ${card}.textContent.includes('account 1 of 2')`);
  await drop('scan.pdf', samples.scanned());
  await cdp.waitFor(`${card}.querySelector('.error')?.textContent.includes('scan')`);
});

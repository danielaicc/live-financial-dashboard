import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { investmentsOverview } from '../src/services/investments.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

test('Investments on a phone: add a holding, a file from a broker, and new prices', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const set = (selector, value) => cdp.evalJs(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)};
    e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const now = () => investmentsOverview(db, 'production');
  const saved = (text) => cdp.waitFor(`document.querySelector('dialog[open]') == null && document.getElementById('inv-accounts').textContent.includes(${JSON.stringify(text)})`);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#/investments` });
  await cdp.waitFor(`document.getElementById('inv-empty')?.hidden === false && document.getElementById('inv-add').onclick != null`);

  await click('#inv-add');
  await cdp.waitFor(`document.querySelector('dialog[open] [name=name]') != null`);
  await set('dialog[open] [name=name]', 'Roth IRA');
  await click('#ask-ok');
  await cdp.waitFor(`document.querySelector('dialog[open] [name=symbol]') != null`);
  await set('dialog[open] [name=symbol]', 'VTI');
  await click('#ask-ok');
  await cdp.waitFor(`/shares and the price/.test(document.querySelector('dialog[open]').textContent)`);
  await set('dialog[open] [name=shares]', '10');
  await set('dialog[open] [name=price]', '300');
  await click('#ask-ok');
  await saved('$3,000.00');
  assert.equal(now().total_cents, 300000);

  await cdp.evalJs(`(() => { const input = document.getElementById('inv-file'); const d = new DataTransfer();
    d.items.add(new File(['Account Name,Symbol,Description,Quantity,Last Price,Current Value\\nBrokerage,BND,Pretend bonds,10,70,700\\n'], 'positions.csv'));
    input.files = d.files; input.dispatchEvent(new Event('change')); })()`);
  await cdp.waitFor(`/Pretend bonds|BND/.test(document.getElementById('inv-preview').textContent)`);
  assert.equal(now().total_cents, 300000, 'nothing is saved before the person agrees');
  await set('#inv-preview select', 'new');
  await click('#inv-preview button.primary');
  await saved('$700.00');
  assert.equal(now().total_cents, 370000);

  const roth = now().accounts.find((a) => a.name === 'Roth IRA').id;
  await click(`[data-focus-key=prices-${roth}]`);
  await cdp.waitFor(`document.querySelector('dialog[open] input[inputmode=decimal]') != null`);
  await set('dialog[open] input[inputmode=decimal]', '310');
  await click('#ask-ok');
  await saved('$3,100.00');
  assert.equal(now().total_cents, 380000);
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`), false);
  assert.deepEqual(cdp.getConsoleErrors(), []);
});

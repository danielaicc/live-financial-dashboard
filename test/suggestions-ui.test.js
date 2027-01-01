import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createRuntime } from '../src/runtime.js';
import { getTransaction } from '../src/services/corrections.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const PASSWORD = 'suggestions-strong-password-1';

test('allow suggestions, an AI app suggests, approve on the Categories page, undo', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-suggest-ui-'));
  let clock = Date.now();
  const quiet = () => {};
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', REQUIRE_LOGIN: 'true', APP_PASSWORD: PASSWORD, MCP_ENABLED: 'true', MCP_STANDALONE: 'false', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false, dataDir: dir, now: () => clock,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: quiet, warn: quiet, error: quiet,
  });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const { db } = runtime.current;
  const environment = runtime.current.config.plaid.env;
  seedDemo(db, { environment });
  const ids = db.prepare("SELECT id FROM transactions WHERE description LIKE 'TST* HOLLOW%' ORDER BY id").pluck().all();
  const state = () => ids.map((id) => getTransaction(db, environment, id).category_detailed);

  const post = (p, body, headers) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const cookie = (await post('/login', { password: PASSWORD })).headers.get('set-cookie').split(';')[0];
  const { token } = await (await post('/api/mcp/tokens', { name: 'My laptop' }, { Cookie: cookie })).json();
  const connect = async () => {
    const c = new Client({ name: 'x', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return c;
  };
  const ai = await connect();
  assert.ok(!(await ai.listTools()).tools.some((x) => x.name.startsWith('suggest_')), 'off until allowed');

  // Turning it on needs a recent sign-in, like the other AI settings.
  clock += 60 * 60 * 1000;
  assert.equal((await (await post('/api/mcp/settings', { suggestions: true }, { Cookie: cookie })).json()).code, 'REAUTH_REQUIRED');
  assert.equal((await post('/api/mcp/settings', { suggestions: 'yes' }, { Cookie: cookie })).ok, false);

  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const click = (selector) => cdp.evalJs(`document.querySelector(${JSON.stringify(selector)}).click()`);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.send('Page.navigate', { url: `${base}/login.html` });
  await cdp.waitFor(`typeof document.getElementById('login-form')?.onsubmit === 'function'`);
  await cdp.evalJs(`document.getElementById('password').value = ${JSON.stringify(PASSWORD)}; document.getElementById('login-form').requestSubmit()`);
  await cdp.waitFor(`location.pathname !== '/login.html'`);
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(`document.getElementById('ai-suggest-toggle') != null`);
  await click('#ai-suggest-toggle');
  await cdp.waitFor(`document.getElementById('ai-suggest-toggle')?.getAttribute('aria-pressed') === 'true'`);

  const r = await ai.callTool({ name: 'suggest_transaction_changes', arguments: {
    changes: ids.map((id) => ({ transaction_id: id, category: 'FOOD_AND_DRINK_RESTAURANT', name: '<b>Hollow</b>' })), reason: 'Looks like a restaurant',
  } });
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(state(), [null, null]);

  // The AI app's access does not work on the dashboard's own routes.
  for (const p of ['/api/suggestions/1/approve', '/api/mcp/settings']) {
    assert.equal((await post(p, { transaction_ids: ids, suggestions: true }, { Authorization: `Bearer ${token}` })).status, 401, p);
  }
  await ai.close();
  assert.deepEqual(state(), [null, null]);

  await cdp.evalJs(`location.hash = '#/categories'`);
  await cdp.waitFor(`document.querySelectorAll('.sg-card input').length === 2`);
  const card = await cdp.evalJs(`document.querySelector('.sg-card').textContent`);
  assert.match(card, /My laptop suggested this/);
  assert.match(card, /Looks like a restaurant/);
  assert.match(card, /Uncategorized → Restaurant, now called “<b>Hollow<\/b>”/, 'shown as text, not as HTML');
  assert.equal(await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`), false);
  await click('.sg-card input');
  assert.equal(await cdp.evalJs(`document.querySelector('.sg-card .primary').textContent`), 'Approve 1 change');
  await click('.sg-card .primary');
  await cdp.waitFor(`document.querySelector('.toast-action') != null && document.getElementById('ct-suggestions-section').hidden`);
  assert.deepEqual(state().filter(Boolean), ['FOOD_AND_DRINK_RESTAURANT']);
  await click('.toast-action');
  await cdp.waitFor(`/Undone/.test(document.getElementById('ct-changes').textContent)`);
  assert.deepEqual(state(), [null, null]);
});

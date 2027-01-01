import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { TOOLS } from '../src/mcp/core.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const PASSWORD = 'ui-test-strong-password-123';

function mkTmpDir(prefix = 'pfd-mcp-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForNav(cdp, expr, timeoutMs = 10_000) {
  await cdp.waitFor(expr, timeoutMs);
}

test('Issue #76 browser UI: toggle, tabs/copy cards, one-time token cleared on reload, client revoke, D9 step-up, and demo hiding', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir();
  let clockMs = Date.now();
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'true',
      APP_PASSWORD: PASSWORD,
      MCP_STANDALONE: 'false',
      RENDER: 'true',
      RENDER_EXTERNAL_HOSTNAME: 'ui-mcp.onrender.com',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  // Also spin up a direct createApp server WITHOUT mcpSetup capability (like Live Demo).
  const demoDb = openDatabase(':memory:');
  const demoApp = createApp({ db: demoDb, plaid: createFakePlaid() });
  let demoServer = null;
  let cdp = null;

  t.after(async () => {
    await cdp?.close();
    await runtime.stop();
    demoServer?.close();
    demoDb.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  demoServer = await new Promise((resolve) => {
    const s = demoApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const demoBase = `http://127.0.0.1:${demoServer.address().port}`;

  // Seed an OAuth client so Connected AI apps list shows one.
  const db = runtime.current.db;
  db.exec(
    `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id TEXT PRIMARY KEY,
      info_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`
  );
  db.prepare(`INSERT INTO mcp_oauth_clients (client_id, info_json) VALUES (?, ?)`).run(
    'client-ui-claude-1',
    JSON.stringify({ client_id: 'client-ui-claude-1', client_name: 'Claude iPhone' })
  );

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-mcp-ui-cdp-', signal: t.signal });

  // 1. Navigate to #/settings -> redirected to /login.html -> wait for login-form.onsubmit and sign in.
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await waitForNav(
    cdp,
    `location.pathname === '/login.html' && Boolean(document.getElementById('password') && document.getElementById('password').offsetParent !== null) && typeof document.getElementById('login-form')?.onsubmit === 'function'`
  );
  await cdp.evalJs(`(() => {
    const input = document.getElementById('password');
    input.value = ${JSON.stringify(PASSWORD)};
    document.getElementById('login-form').requestSubmit();
  })()`);
  await waitForNav(cdp, `location.pathname !== '/login.html'`);
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });

  await cdp.waitFor(`(() => { const s = document.getElementById('mcp-section'); return Boolean(s && !s.hidden && document.getElementById('mcp-connector-url')); })()`);

  // 2. Verify Connector URL & initial Off state.
  const initial = await cdp.evalJs(`({
    url: document.getElementById('mcp-connector-url').textContent,
    badge: document.getElementById('mcp-state-badge').textContent,
    toggleText: document.getElementById('mcp-toggle').textContent,
    connected: document.getElementById('mcp-connected-list')?.textContent || '',
  })`);
  assert.equal(initial.url, 'https://ui-mcp.onrender.com/mcp');
  assert.equal(initial.badge, 'Off');
  assert.equal(initial.toggleText, 'Turn on AI access');
  assert.ok(initial.connected.includes('Claude iPhone'));

  // 3. Toggle AI access ON.
  await cdp.evalJs(`document.getElementById('mcp-toggle').click()`);
  await cdp.waitFor(`document.getElementById('mcp-state-badge')?.textContent === 'On'`);

  // 3b. The Connect Claude button carries the documented link with this dashboard's address.
  const connect = await cdp.evalJs(`(() => {
    const a = document.getElementById('ai-connect-claude');
    return {
      href: a.href, target: a.target, rel: a.rel,
      prompts: [...document.querySelectorAll('#ai-prompts [data-prompt]')].map((li) => li.dataset.prompt),
      tools: [...document.querySelectorAll('.mcp-tools-list code')].map((c) => c.textContent),
      moreOpen: document.getElementById('mcp-more').open,
    };
  })()`);
  const link = new URL(connect.href);
  assert.equal(link.origin + link.pathname, 'https://claude.ai/customize/connectors');
  assert.deepEqual(Object.fromEntries(link.searchParams), {
    modal: 'add-custom-connector',
    connectorName: 'Finances',
    connectorUrl: 'https://ui-mcp.onrender.com/mcp',
  });
  assert.equal(connect.target, '_blank');
  assert.match(connect.rel, /noopener/);
  assert.deepEqual(connect.prompts, ['weekly_briefing', 'monthly_review', 'find_waste', 'prepare_for_taxes']);
  assert.deepEqual(connect.tools, TOOLS.map((x) => x.name), 'the page lists exactly the tools the server has');
  assert.equal(connect.moreOpen, false, 'manual setup stays out of the way');

  // 4. Verify CLI and stdio tabs contain exact URL and stdio.js path.
  await cdp.evalJs(`document.getElementById('mcp-tab-cli').click()`);
  await cdp.waitFor(`Boolean(document.getElementById('mcp-cli-code'))`);
  const cliText = await cdp.evalJs(`document.getElementById('mcp-cli-code').textContent`);
  assert.equal(cliText, 'claude mcp add --transport http finances https://ui-mcp.onrender.com/mcp');

  await cdp.evalJs(`document.getElementById('mcp-tab-stdio').click()`);
  await cdp.waitFor(`Boolean(document.getElementById('mcp-stdio-code'))`);
  const stdioJson = JSON.parse(await cdp.evalJs(`document.getElementById('mcp-stdio-code').textContent`));
  assert.equal(stdioJson.mcpServers.finances.command, 'node');
  assert.ok(stdioJson.mcpServers.finances.args[0].endsWith(path.join('src', 'mcp', 'stdio.js')));

  // 5. Mint a static Bearer token -> shown ONCE -> disappears on reload.
  await cdp.evalJs(`document.getElementById('mcp-tab-token').click()`);
  await cdp.waitFor(`Boolean(document.getElementById('mcp-token-form'))`);
  await cdp.evalJs(`(() => {
    const input = document.getElementById('mcp-token-name');
    input.value = 'My Laptop CLI';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('mcp-token-form').requestSubmit();
  })()`);
  await cdp.waitFor(`Boolean(document.getElementById('mcp-new-token-value'))`);
  const mintedToken = await cdp.evalJs(`document.getElementById('mcp-new-token-value').textContent`);
  assert.ok(mintedToken.startsWith('pfd_mcp_'));

  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.waitFor(`Boolean(document.getElementById('mcp-connected-list'))`);
  const afterReload = await cdp.evalJs(`({
    tokenBox: document.getElementById('mcp-new-token-box'),
    listText: document.getElementById('mcp-connected-list').textContent,
  })`);
  assert.equal(afterReload.tokenBox, null, 'one-time token box must disappear after reload');
  assert.ok(afterReload.listText.includes('My Laptop CLI'));
  assert.ok(!afterReload.listText.includes(mintedToken));

  // 6. Disconnect the OAuth client via confirmation dialog.
  await cdp.evalJs(`document.querySelector('[data-client-id="client-ui-claude-1"] button').click()`);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open)`);
  await cdp.evalJs(`document.getElementById('ask-ok').click()`);
  await cdp.waitFor(`!document.querySelector('[data-client-id="client-ui-claude-1"]')`);

  // 7. D9 step-up: advance clock past 15 min -> Turn off opens #ask password prompt -> retries automatically.
  clockMs += 16 * 60 * 1000;
  await cdp.evalJs(`document.getElementById('mcp-toggle').click()`);
  await cdp.waitFor(`document.getElementById('ask')?.open && document.getElementById('ask-title')?.textContent === 'Confirm your password'`);
  await cdp.evalJs(`(() => {
    const pw = document.querySelector('#ask input[name="password"]');
    pw.value = ${JSON.stringify(PASSWORD)};
    document.getElementById('ask-ok').click();
  })()`);
  await cdp.waitFor(`document.getElementById('mcp-state-badge')?.textContent === 'Off'`);

  // 7b. From Off, the one button turns access on and opens Claude.
  await cdp.evalJs(`window.__opened = []; window.open = (u) => { window.__opened.push(u); return null; }; document.getElementById('ai-connect-claude').click()`);
  await cdp.waitFor(`document.getElementById('mcp-state-badge')?.textContent === 'On' && window.__opened.length === 1`);
  assert.equal(await cdp.evalJs(`window.__opened[0] === document.getElementById('ai-connect-claude').href`), true);

  // 8. Without capabilities.mcpSetup (Live Demo), #mcp-section stays hidden.
  await cdp.send('Page.navigate', { url: `${demoBase}/#/settings` });
  await cdp.waitFor(`(() => { const v = document.querySelector('.view[data-view="settings"]'); return Boolean(v && !v.hidden); })()`);
  const demoHidden = await cdp.evalJs(`document.getElementById('mcp-section')?.hidden === true`);
  assert.equal(demoHidden, true, 'MCP setup section must stay hidden when capabilities.mcpSetup is false');
});

test('Connect Claude on a new computer: password first, then a web address, then the button', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', MCP_STANDALONE: 'false', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const state = (want) => cdp.waitFor(`document.getElementById('ai-connect')?.dataset.state === '${want}'`);

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-ai-connect-cdp-', signal: t.signal });
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });

  await state('needs-password');
  assert.equal(await cdp.evalJs(`document.documentElement.dataset.experienceMode`), 'simple');
  await cdp.evalJs(`document.getElementById('ai-go-password').click()`);
  assert.equal(await cdp.evalJs(`document.activeElement.id`), 'pw-new');
  await cdp.evalJs(`(() => {
    for (const id of ['pw-new', 'pw-confirm']) document.getElementById(id).value = ${JSON.stringify(PASSWORD)};
    document.getElementById('pw-form').requestSubmit();
  })()`);

  await state('needs-address');
  await cdp.evalJs(`document.getElementById('ai-go-address').click()`);
  assert.equal(await cdp.evalJs(`document.activeElement.id`), 'mcp-public-url-input');
  await cdp.evalJs(`(() => {
    const input = document.getElementById('mcp-public-url-input');
    input.value = 'https://finance.example.com';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.form.requestSubmit();
  })()`);

  await state('off');
  assert.equal(await cdp.evalJs(`document.getElementById('ai-connect-claude').textContent`), 'Connect Claude');
  assert.equal(await cdp.evalJs(`document.getElementById('mcp-more').open`), true, 'the open section stays open');
});

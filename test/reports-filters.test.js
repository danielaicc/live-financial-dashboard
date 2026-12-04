import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addFileAccount } from '../src/services/accounts.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import { createFakePlaid } from './fake-plaid.js';

function seedReportDb() {
  const db = openDatabase(':memory:');
  const accountId = addFileAccount(db, { name: 'Everyday Checking', kind: 'checking', institution: 'Demo Bank' });
  const csv = [
    'Date,Description,Amount',
    '2026-01-15,Blue Bottle Coffee,-6.50',
    '2026-02-10,Corner Coffee Roasters,-14.00',
    '2026-02-18,Downtown Hardware,-75.00',
    '2026-03-05,City Rent Payment,-750.00',
    '2026-03-12,Laptop Purchase,-1250.00',
    '2026-03-20,Paycheck Deposit,2500.00',
  ].join('\n');
  const parsed = readFile({ filename: 'seed.csv', content: csv }, { isCard: false });
  const plan = planImport(db, { accountId, parsed });
  commitImport(db, { filename: 'seed.csv', content: csv, parsed, plan });
  return db;
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function createCdpClient(chromePath) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-chrome-'));
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Chrome DevTools did not start: ${stderr}`)), 10_000);
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const browserWs = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    browserWs.addEventListener('open', resolve, { once: true });
    browserWs.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  browserWs.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      browserWs.send(JSON.stringify(payload));
    });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);

  const evalJs = async (expression) => {
    const res = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  const waitFor = async (predicateExpr, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evalJs(predicateExpr)) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for: ${predicateExpr}`);
  };

  const close = async () => {
    try {
      await Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 500))]);
    } catch {
      // Ignore if already closed.
    }
    try {
      browserWs.close();
    } catch {
      // Ignore.
    }
    await Promise.race([
      new Promise((r) => proc.once('exit', r)),
      new Promise((r) => setTimeout(r, 500)),
    ]);
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore.
      }
      await Promise.race([
        new Promise((r) => proc.once('exit', r)),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore leftover OS temp lock on exit.
    }
  };

  return { send: (m, p) => send(m, p, sessionId), evalJs, waitFor, close };
}

test('Issue #34 API: /api/report accepts $ and comma amounts in min/max and swaps reversed from/to dates', async () => {
  const db = seedReportDb();
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. $50 and 1,000 accepted (matches $75 hardware + $750 rent = 2 rows).
    const r1 = await fetch(`${base}/api/report?from=2026-01-01&to=2026-12-31&min=${encodeURIComponent('$50')}&max=${encodeURIComponent('1,000')}`);
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.summary.transaction_count, 2);
    assert.deepEqual(
      b1.transactions.map((t) => t.description).sort(),
      ['City Rent Payment', 'Downtown Hardware']
    );

    // 2. $1,200.00 accepted (matches $1,250 laptop + $2,500 paycheck).
    const r2 = await fetch(`${base}/api/report?from=2026-01-01&to=2026-12-31&min=${encodeURIComponent('$1,200.00')}`);
    assert.equal(r2.status, 200);
    assert.equal((await r2.json()).summary.transaction_count, 2);

    // 3. Invalid amounts still rejected with 400.
    assert.equal((await fetch(`${base}/api/report?min=abc`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?min=-50`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?max=12.345`)).status, 400);

    // 4. Reversed from > to swaps dates instead of returning 0 rows.
    const rSwapped = await fetch(`${base}/api/report?from=2026-03-31&to=2026-01-01`);
    assert.equal(rSwapped.status, 200);
    assert.equal((await rSwapped.json()).summary.transaction_count, 6);
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #34 browser: fast typing across Min/Max/Search/Direction, jump palette clearing Search, $50/1,000 inputs, and reversed dates', { timeout: 25_000 }, async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('No local Chrome/Chromium binary available in this environment');
    return;
  }

  const db = seedReportDb();
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cdp = await createCdpClient(chromePath);

  try {
    await cdp.send('Page.navigate', { url: `${base}/#/reports?range=all` });
    await cdp.waitFor(`document.querySelector('#rp-tx-title')?.textContent?.includes('6')`);

    // 1. Type "500" in Min -> immediately Tab -> type "1000" in Max (faster than 450ms debounce).
    await cdp.evalJs(`(() => {
      const min = document.getElementById('rp-min');
      const max = document.getElementById('rp-max');
      min.focus();
      min.value = '500';
      min.dispatchEvent(new Event('input', { bubbles: true }));
      max.focus();
      max.value = '1000';
      max.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    await cdp.waitFor(`location.hash.includes('min=500') && location.hash.includes('max=1000') && document.getElementById('rp-tx-title').textContent.includes('1')`);
    const state1 = await cdp.evalJs(`({
      min: document.getElementById('rp-min').value,
      max: document.getElementById('rp-max').value,
      title: document.getElementById('rp-tx-title').textContent,
      hash: location.hash,
    })`);
    assert.equal(state1.min, '500');
    assert.equal(state1.max, '1000');
    assert.match(state1.title, /1$/);

    // 2. Type "$50" in Min and "1,000" in Max -> both accepted with no error banner, showing 2 rows.
    await cdp.evalJs(`(() => {
      const min = document.getElementById('rp-min');
      const max = document.getElementById('rp-max');
      min.focus();
      min.value = '$50';
      min.dispatchEvent(new Event('input', { bubbles: true }));
      max.focus();
      max.value = '1,000';
      max.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.getElementById('rp-tx-title').textContent.includes('2')`);
    const errCount = await cdp.evalJs(`document.querySelectorAll('#toasts .toast.error').length`);
    assert.equal(errCount, 0, '$50 and 1,000 must not show an error toast');

    // 3. Reset, then type "coffee" in Search and immediately choose Direction = "out" (before debounce fires).
    await cdp.evalJs(`document.getElementById('rp-reset').click()`);
    await cdp.waitFor(`!location.hash.includes('min=') && document.getElementById('rp-min').value === ''`);
    await cdp.send('Page.navigate', { url: `${base}/#/reports?range=all` });
    await cdp.waitFor(`document.getElementById('rp-tx-title').textContent.includes('6')`);

    await cdp.evalJs(`(() => {
      const txt = document.getElementById('rp-text');
      const dir = document.getElementById('rp-direction');
      txt.focus();
      txt.value = 'coffee';
      txt.dispatchEvent(new Event('input', { bubbles: true }));
      dir.value = 'out';
      dir.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor(`location.hash.includes('text=coffee') && location.hash.includes('direction=out') && document.getElementById('rp-tx-title').textContent.includes('2')`);

    // 4. While Search has "coffee" and is focused, open the jump palette and pick "Spending last month" -> Search box MUST clear!
    await cdp.evalJs(`(() => {
      document.getElementById('rp-text').focus();
      document.querySelector('[data-open-palette]').click();
    })()`);
    await cdp.waitFor(`document.getElementById('palette')?.open === true`);
    await cdp.evalJs(`(() => {
      const q = document.getElementById('palette-q');
      q.value = 'Spending last month';
      q.dispatchEvent(new Event('input', { bubbles: true }));
      q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await cdp.waitFor(`location.hash.includes('range=last_month') && location.hash.includes('type=spending')`);
    const afterJump = await cdp.evalJs(`({
      textVal: document.getElementById('rp-text').value,
      hash: location.hash,
    })`);
    assert.equal(afterJump.textVal, '', 'Search box must be cleared when jump palette navigates to a new report view');
    assert.equal(afterJump.hash.includes('text='), false);

    // 5. Reversed dates (From later than To) swap automatically in both UI inputs and results.
    await cdp.evalJs(`(() => {
      const from = document.getElementById('rp-from');
      from.value = '2026-03-31';
      from.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor(`location.hash.includes('from=2026-03-31')`);
    await cdp.evalJs(`(() => {
      const to = document.getElementById('rp-to');
      to.value = '2026-01-01';
      to.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.getElementById('rp-from').value === '2026-01-01' && document.getElementById('rp-to').value === '2026-03-31' && location.hash.includes('from=2026-01-01') && location.hash.includes('to=2026-03-31')`);
    await cdp.waitFor(`document.getElementById('rp-tx-title').textContent.includes('5')`);
  } finally {
    await cdp.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

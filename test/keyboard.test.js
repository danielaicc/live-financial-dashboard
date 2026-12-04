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
import { addManualEntry } from '../src/services/manualEntries.js';
import { createFakePlaid } from './fake-plaid.js';

function seedKeyboardDb() {
  const db = openDatabase(':memory:');
  const checkingId = addFileAccount(db, { name: 'Everyday Checking', kind: 'checking', institution: 'Demo Bank' });
  const cardId = addFileAccount(db, { name: 'Blue Card', kind: 'credit_card', institution: 'Card Bank' });

  const today = new Date();
  const ym = (offsetMonths) => {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offsetMonths, 10));
    return d.toISOString().slice(0, 10);
  };

  const checkingCsv = [
    'Date,Description,Amount',
    `${ym(-2)},Blue Bottle Coffee,-12.50`,
    `${ym(-1)},Corner Coffee Shop,-18.00`,
    `${ym(0)},Grocery Market,-95.00`,
  ].join('\n');
  const parsedChk = readFile({ filename: 'chk.csv', content: checkingCsv }, { isCard: false });
  commitImport(db, { filename: 'chk.csv', content: checkingCsv, parsed: parsedChk, plan: planImport(db, { accountId: checkingId, parsed: parsedChk }) });

  const cardCsv = [
    'Transaction Date,Post Date,Description,Category,Type,Amount,Memo',
    `${ym(-1).slice(5, 7)}/15/${ym(-1).slice(0, 4)},${ym(-1).slice(5, 7)}/16/${ym(-1).slice(0, 4)},INTEREST CHARGE ON PURCHASES,Fees & Adjustments,Fee,-24.50,`,
    `${ym(0).slice(5, 7)}/05/${ym(0).slice(0, 4)},${ym(0).slice(5, 7)}/06/${ym(0).slice(0, 4)},INTEREST CHARGE ON PURCHASES,Fees & Adjustments,Fee,-19.75,`,
  ].join('\n');
  const parsedCard = readFile({ filename: 'card.csv', content: cardCsv }, { isCard: true });
  commitImport(db, { filename: 'card.csv', content: cardCsv, parsed: parsedCard, plan: planImport(db, { accountId: cardId, parsed: parsedCard }) });

  addManualEntry(db, {
    type: 'loan',
    counterparty: 'Alex',
    description: 'Car repair loan',
    amount: 1000,
    date: ym(-1),
  });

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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-kbd-chrome-'));
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: '/dev/null' },
    }
  );

  const cleanupProc = () => {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Ignore.
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore.
    }
  };

  let wsUrl;
  let browserWs;
  try {
    wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`Chrome DevTools did not start: ${stderr}`)), 20_000);
      timer.unref?.();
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

    browserWs = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      browserWs.addEventListener('open', resolve, { once: true });
      browserWs.addEventListener('error', reject, { once: true });
    });
  } catch (err) {
    try {
      browserWs?.close();
    } catch {
      // Ignore.
    }
    cleanupProc();
    throw err;
  }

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
  await send('Page.bringToFront', {}, sessionId);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, sessionId);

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

  const pressKey = async (key, code = key, keyCode = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, sessionId);
    if (key === 'Enter') {
      await send('Input.dispatchKeyEvent', { type: 'char', key, code, text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: keyCode }, sessionId);
    }
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode }, sessionId);
  };

  const waitFor = async (predicateExpr, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evalJs(predicateExpr)) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    const diag = await evalJs(`JSON.stringify({
      hash: location.hash,
      hasFocus: document.hasFocus(),
      active: document.activeElement?.tagName + '#' + (document.activeElement?.id || ''),
      askOpen: document.getElementById('ask')?.open,
      askRet: document.getElementById('ask')?.returnValue,
      toasts: document.getElementById('toasts')?.textContent,
    })`).catch(() => '');
    throw new Error(`Timed out waiting for: ${predicateExpr} (state: ${diag})`);
  };

  const close = async () => {
    try {
      await Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 500))]);
    } catch {
      // Ignore.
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
      // Ignore leftover temp lock.
    }
  };

  return { send: (m, p) => send(m, p, sessionId), evalJs, pressKey, waitFor, close };
}

test('Issue #33 static: dialog Cancel is type=button (OK is sole submit) and .drop input is not display:none', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/styles.css', 'utf8');
  assert.match(html, /<button type="button" id="ask-cancel"[^>]*>Cancel<\/button>/);
  assert.match(html, /<button type="submit" value="ok"[^>]*id="ask-ok"/);
  assert.doesNotMatch(css, /\.drop input\s*\{\s*display:\s*none;/);
});

test('Issue #33 browser: Enter saves dialogs, skip link stays on page, file chooser is focusable, focus restores, clickable rows and chart tooltips work by keyboard', { timeout: 40_000 }, async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip('No local Chrome/Chromium binary available in this environment');
    return;
  }

  const db = seedKeyboardDb();
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath);
    // --- 1. Dialog Enter saves (Loans repayment) + focus returns to opener ---
    await cdp.send('Page.navigate', { url: `${base}/#/loans` });
    await cdp.waitFor(`document.querySelector('#manual-entries button[data-focus-key^="repay-"]') != null`);

    // Cancel returns focus to the button that opened the dialog.
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('#manual-entries button[data-focus-key^="repay-"]');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.evalJs(`document.getElementById('ask-cancel').click()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === false`);
    const focusedAfterCancel = await cdp.evalJs(`document.activeElement?.getAttribute('data-focus-key')`);
    assert.match(String(focusedAfterCancel), /^repay-/, 'cancelling dialog must return focus to opener button');

    // Re-open, type 200, press Enter -> saves repayment and restores focus to the button!
    await cdp.evalJs(`document.activeElement.click()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('#ask-fields input[name="amount"]');
      inp.focus();
      inp.value = '200';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && document.getElementById('manual-entries')?.textContent?.includes('800')`);
    const focusedAfterSave = await cdp.evalJs(`document.activeElement?.getAttribute('data-focus-key')`);
    assert.match(String(focusedAfterSave), /^repay-/, 'saving dialog must return focus to opener button instead of top of page');

    // --- 2. Skip to content stays on Reports with filters intact ---
    await cdp.send('Page.navigate', { url: `${base}/#/reports?range=all&text=coffee` });
    await cdp.waitFor(`document.getElementById('rp-tx-title')?.textContent?.includes('2')`);
    await cdp.evalJs(`document.querySelector('.skip').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await new Promise((r) => setTimeout(r, 120));
    const afterSkip = await cdp.evalJs(`({
      hash: location.hash,
      activeId: document.activeElement?.id,
      reportsVisible: !document.querySelector('.view[data-view="reports"]').hidden,
    })`);
    assert.equal(afterSkip.activeId, 'main', 'Skip to content must move focus to #main');
    assert.equal(afterSkip.reportsVisible, true, 'Skip to content must stay on Reports');
    assert.match(afterSkip.hash, /text=coffee/, 'Skip to content must preserve Reports filters in hash');

    // --- 3. Clickable "By card or account" row on Reports is focusable and Enter activates it ---
    await cdp.waitFor(`document.querySelector('#rp-accounts tr.clickable[tabindex="0"]') != null`);
    await cdp.evalJs(`document.querySelector('#rp-accounts tr.clickable').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`location.hash.includes('scope=acct')`);

    // --- 4. Clickable "Interest by card" row on Interest is focusable and Enter activates it ---
    await cdp.send('Page.navigate', { url: `${base}/#/interest?range=last_12m` });
    await cdp.waitFor(`document.querySelector('#in-cards tr.clickable[tabindex="0"]') != null`);
    await cdp.evalJs(`document.querySelector('#in-cards tr.clickable').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`location.hash.includes('type=interest_fees') && location.hash.includes('scope=acct')`);

    // --- 5. Import file chooser is keyboard-reachable and Set balance dialog saves on Enter ---
    await cdp.send('Page.navigate', { url: `${base}/#/import` });
    await cdp.waitFor(`document.getElementById('im-file') != null`);
    const fileFocusable = await cdp.evalJs(`(() => {
      const inp = document.getElementById('im-file');
      const style = getComputedStyle(inp);
      inp.focus();
      return {
        display: style.display,
        isFocused: document.activeElement === inp,
        dropFocusWithin: document.getElementById('im-drop').matches(':focus-within'),
      };
    })()`);
    assert.notEqual(fileFocusable.display, 'none', 'Import file input must not be display:none');
    assert.equal(fileFocusable.isFocused, true, 'Import file input must accept keyboard focus');
    assert.equal(fileFocusable.dropFocusWithin, true, 'Drop zone must highlight on :focus-within');

    await cdp.evalJs(`(() => {
      const btn = document.querySelector('#im-accounts button[data-focus-key^="balance-"]');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('#ask-fields input[name="balance"]');
      inp.focus();
      inp.value = '500';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && document.getElementById('im-accounts').textContent.includes('$500')`);
    const balFocus = await cdp.evalJs(`document.activeElement?.getAttribute('data-focus-key')`);
    assert.match(String(balFocus), /^balance-/, 'saving Set balance must return focus to the button');

    // --- 6. Trend chart has 1 roving tab stop and shows tooltip on focus / ArrowLeft ---
    await cdp.send('Page.navigate', { url: `${base}/#/overview` });
    await cdp.waitFor(`document.querySelectorAll('#ov-trend .col').length >= 2`);
    const chartCheck = await cdp.evalJs(`(() => {
      const cols = [...document.querySelectorAll('#ov-trend .col')];
      const tabbable = cols.filter((c) => c.getAttribute('tabindex') === '0');
      tabbable[0].focus();
      const tip = document.getElementById('chart-tip');
      return {
        totalCols: cols.length,
        tabbableCount: tabbable.length,
        tipHidden: tip.hidden,
        tipText: tip.textContent,
      };
    })()`);
    assert.equal(chartCheck.tabbableCount, 1, 'trend chart must expose 1 roving tab stop, not one per month');
    assert.equal(chartCheck.tipHidden, false, 'focusing a trend chart bar must show the tooltip');
    assert.ok(chartCheck.tipText.length > 0, 'tooltip must show month values on focus');

    await cdp.pressKey('ArrowLeft', 'ArrowLeft', 37);
    const afterArrow = await cdp.evalJs(`({
      tipHidden: document.getElementById('chart-tip').hidden,
      tipText: document.getElementById('chart-tip').textContent,
    })`);
    assert.equal(afterArrow.tipHidden, false);
    assert.notEqual(afterArrow.tipText, chartCheck.tipText, 'ArrowLeft must move focus and update tooltip');

    await cdp.evalJs(`document.activeElement.blur()`);
    const afterBlur = await cdp.evalJs(`document.getElementById('chart-tip').hidden`);
    assert.equal(afterBlur, true, 'blurring the chart must hide the tooltip');
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

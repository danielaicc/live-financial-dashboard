import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addFileAccount } from '../src/services/accounts.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function seedReportsDb() {
  const db = openDatabase(':memory:');
  const acctId = addFileAccount(db, { name: 'Everyday Checking', kind: 'checking', institution: 'Demo Bank' });
  const csv = [
    'Date,Description,Amount',
    '2026-10-05,Blue Bottle Coffee,-12.50',
    '2026-10-12,Corner Grocery,-65.00',
    '2026-10-18,Blue Kettle Roasters,-22.00',
    '2026-11-02,Downtown Coffee Shop,-8.50',
    '2026-11-10,Rent Payment,-1200.00',
    '2026-11-15,Laptop Store,-750.00',
    '2026-11-20,Furniture Outlet,-600.00',
    '2026-12-01,Morning Coffee,-5.00',
    '2026-12-02,Electric Bill,-85.00',
    '2026-12-03,Winter Coat,-210.00',
    '2026-12-10,Airline Tickets,-650.00',
    '2026-12-12,Holiday Market,-95.00',
  ].join('\n');
  const parsed = readFile({ filename: 'txns.csv', content: csv }, { isCard: false });
  const plan = planImport(db, { accountId: acctId, parsed });
  commitImport(db, { filename: 'txns.csv', content: csv, parsed, plan });
  return db;
}

test('Issue #34 API: min/max accept $ and thousands commas, reject repeated params and bad commas, and do not swap reversed dates on server', async () => {
  const db = seedReportsDb();
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Formatted $ and thousands commas accepted on /api/report and /api/report.csv.
    const formatted = await fetch(`${base}/api/report?min=${encodeURIComponent('$50')}&max=${encodeURIComponent('1,000')}`);
    assert.equal(formatted.status, 200);
    const body = await formatted.json();
    assert.equal(body.transactions.length, 7);
    for (const t of body.transactions) {
      assert.ok(Math.abs(t.amount_cents) >= 5000 && Math.abs(t.amount_cents) <= 100000);
    }

    const csvRes = await fetch(`${base}/api/report.csv?min=${encodeURIComponent('$50')}&max=${encodeURIComponent('1,000')}`);
    assert.equal(csvRes.status, 200);
    const csvLines = (await csvRes.text()).trim().split('\n');
    assert.equal(csvLines.length, 8, 'header + 7 matching rows');

    // Repeated min or max query params must return 400 (never glued together into "56" or "1,000").
    assert.equal((await fetch(`${base}/api/report?min=5&min=6`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?min=1&min=000`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?max=500&max=1000`)).status, 400);

    // Misplaced commas (not thousands separators) must return 400.
    assert.equal((await fetch(`${base}/api/report?min=12,50`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?min=abc`)).status, 400);

    // Reversed dates are NOT swapped on the server (returns 0 rows, matching AI tools).
    const reversed = await fetch(`${base}/api/report?from=2026-12-04&to=2026-11-01`);
    assert.equal(reversed.status, 200);
    assert.equal((await reversed.json()).transactions.length, 0);

    const reversedCsv = await fetch(`${base}/api/report.csv?from=2026-12-04&to=2026-11-01`);
    assert.equal(reversedCsv.status, 200);
    assert.equal((await reversedCsv.text()).trim().split('\n').length, 1, 'header only when from > to');
  } finally {
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

test('Issue #34 browser: typed Min/Max kept, jump clears Search, real keyboard date typing stays in box with From>To note, stale response ignored, leaving Reports cancels timer, focused box not overwritten', { timeout: 45_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = seedReportsDb();
  const innerApp = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });

  // Controllable per-query delay hook for testing stale responses (reportRenderSeq)
  // and in-flight reload while the user keeps typing. Also tracks in-flight /api/report
  // requests so Step 3's burst of date-input requests settles cleanly before Step 4.
  const gates = new Map();
  const activeReleases = new Set();
  const seenReportQueries = [];
  let inFlightReports = 0;
  const idleWaiters = new Set();
  const notifyIfIdle = () => {
    if (inFlightReports === 0) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  };
  const waitReportsIdle = (timeoutMs = 15_000) => {
    if (inFlightReports === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer;
      const onIdle = () => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        idleWaiters.delete(onIdle);
        reject(new Error(`Timed out waiting for ${inFlightReports} in-flight /api/report request(s) to finish`));
      }, timeoutMs);
      timer.unref?.();
      idleWaiters.add(onIdle);
    });
  };
  const armGate = (textKey) => {
    let onHit;
    let release;
    const hitPromise = new Promise((r) => {
      onHit = r;
    });
    const gatePromise = new Promise((r) => {
      release = () => {
        activeReleases.delete(release);
        r();
      };
      activeReleases.add(release);
    });
    gates.set(textKey, { onHit, promise: gatePromise });
    return { hitPromise, release };
  };

  const wrapper = express();
  wrapper.use(async (req, res, next) => {
    if (req.path === '/api/report') {
      inFlightReports += 1;
      seenReportQueries.push(req.url);
      let done = false;
      const markDone = () => {
        if (done) return;
        done = true;
        inFlightReports -= 1;
        notifyIfIdle();
      };
      res.once('finish', markDone);
      res.once('close', markDone);

      const textParam = String(req.query.text || '');
      const gate = gates.get(textParam);
      if (gate) {
        gates.delete(textParam);
        gate.onHit();
        await gate.promise;
      }
    }
    innerApp(req, res, next);
  });

  const server = await new Promise((resolve) => {
    const s = wrapper.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath, { prefix: 'pfd-rep-chrome-', signal: t.signal });

    // 1. Type 500 in Min, Tab, 1000 in Max -> both kept and applied.
    await cdp.send('Page.navigate', { url: `${base}/#/reports?range=all` });
    await cdp.waitFor(`document.getElementById('rp-tx-title')?.textContent?.includes('12')`, 15_000);

    await cdp.evalJs(`document.getElementById('rp-filters-toggle').click()`);
    await cdp.evalJs(`document.getElementById('rp-min').focus()`);
    await cdp.typeText('500');
    await cdp.pressKey('Tab', 'Tab', 9);
    await cdp.typeText('1000');
    await cdp.waitFor(`location.hash.includes('min=500') && location.hash.includes('max=1000')`, 15_000);
    await cdp.waitFor(`document.getElementById('rp-tx-title')?.textContent?.includes('3')`, 15_000);
    const minMax = await cdp.evalJs(`({ min: document.getElementById('rp-min').value, max: document.getElementById('rp-max').value })`);
    assert.deepEqual(minMax, { min: '500', max: '1000' });

    // 2. Search "coffee", then jump palette "Spending last month" -> Search box clears.
    await cdp.send('Page.navigate', { url: `${base}/#/reports?range=all` });
    await cdp.waitFor(`document.getElementById('rp-tx-title')?.textContent?.includes('12')`, 15_000);
    await cdp.evalJs(`document.getElementById('rp-text').focus()`);
    await cdp.typeText('coffee');
    await cdp.waitFor(`location.hash.includes('text=coffee') && document.getElementById('rp-tx-title')?.textContent?.includes('3')`, 15_000);

    await cdp.evalJs(`document.querySelector('[data-open-palette]').click()`);
    await cdp.waitFor(`document.getElementById('palette')?.open === true`, 15_000);
    await cdp.evalJs(`(() => {
      const items = [...document.querySelectorAll('#palette-list li')];
      const target = items.find((li) => /Spending last month/i.test(li.textContent));
      if (!target) throw new Error('Spending last month palette item not found');
      target.click();
    })()`);
    await cdp.waitFor(`location.hash.includes('range=last_month') && !location.hash.includes('text=')`, 15_000);
    const searchAfterJump = await cdp.evalJs(`document.getElementById('rp-text').value`);
    assert.equal(searchAfterJump, '', 'jump navigation must clear stale text from Search input');

    // 3. Real keyboard typing in <input type="date"> stays in its box!
    // Start with custom range 2026-12-01..2026-12-04, focus To, type 12122026 -> From stays 2026-12-01, To becomes 2026-12-12.
    await cdp.send('Page.navigate', { url: `${base}/#/reports?range=custom&from=2026-12-01&to=2026-12-04` });
    await cdp.waitFor(`document.getElementById('rp-from').value === '2026-12-01' && document.getElementById('rp-to').value === '2026-12-04'`, 15_000);
    await cdp.evalJs(`document.getElementById('rp-to').focus()`);
    await cdp.typeText('12122026', { delayMs: 15 });
    await cdp.waitFor(`document.getElementById('rp-to').value === '2026-12-12'`, 15_000);
    const afterToType = await cdp.evalJs(`({
      from: document.getElementById('rp-from').value,
      to: document.getElementById('rp-to').value,
      noteHidden: document.getElementById('rp-date-note').hidden,
    })`);
    assert.deepEqual(afterToType, { from: '2026-12-01', to: '2026-12-12', noteHidden: true });

    // Type reversed range with real keystrokes: From 12042026, To 11012026 -> both stay as typed and inline note explains From > To!
    await cdp.evalJs(`document.getElementById('rp-from').focus()`);
    await cdp.typeText('12042026', { delayMs: 15 });
    await cdp.evalJs(`document.getElementById('rp-to').focus()`);
    await cdp.typeText('11012026', { delayMs: 15 });
    await cdp.waitFor(
      `document.getElementById('rp-from').value === '2026-12-04' &&
       document.getElementById('rp-to').value === '2026-11-01' &&
       !document.getElementById('rp-date-note').hidden &&
       !document.querySelector('.view[data-view="reports"]')?.hasAttribute('aria-busy') &&
       document.getElementById('rp-tx-title')?.textContent?.includes('0')`,
      15_000
    );
    // Typing 3 full dates fires ~20+ /api/report requests across Chromium's 6-connection
    // per-origin pool; wait for those requests to finish on the server before Step 4 so
    // the "grocery" request is not queued behind them on a busy CI runner.
    await waitReportsIdle();
    const reversedState = await cdp.evalJs(`({
      from: document.getElementById('rp-from').value,
      to: document.getElementById('rp-to').value,
      noteText: document.getElementById('rp-date-note').textContent,
    })`);
    assert.equal(reversedState.from, '2026-12-04');
    assert.equal(reversedState.to, '2026-11-01');
    assert.match(reversedState.noteText, /From.*after.*To/i);

    const waitHit = (p, label, timeoutMs = 15_000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const recent = seenReportQueries.slice(-5).join(', ') || '(none)';
          reject(new Error(`Timed out waiting for server hit: ${label} (recent /api/report: ${recent})`));
        }, timeoutMs);
        timer.unref?.();
        p.then(
          (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
      });

    // 4. Stale response arriving late is ignored (reportRenderSeq).
    const slowGate = armGate('grocery');
    await cdp.evalJs(`location.hash = '#/reports?range=all&text=grocery'`);
    await waitHit(slowGate.hitPromise, 'grocery');
    // Immediately navigate to unfiltered Reports before the slow "grocery" response returns.
    await cdp.evalJs(`location.hash = '#/reports?range=all'`);
    await cdp.waitFor(
      `document.getElementById('rp-tx-title')?.textContent?.includes('12') &&
       document.getElementById('rp-text').value === '' &&
       !document.querySelector('.view[data-view="reports"]')?.hasAttribute('aria-busy')`,
      15_000
    );
    // Release the older "grocery" response now and wait for the server to finish sending it -> MUST be ignored!
    slowGate.release();
    await waitReportsIdle();
    await cdp.evalJs(`new Promise((r) => setTimeout(r, 30))`);
    const afterStale = await cdp.evalJs(`({
      title: document.getElementById('rp-tx-title').textContent,
      text: document.getElementById('rp-text').value,
    })`);
    assert.match(afterStale.title, /\(12\)|12/, 'late response for older search must not overwrite newer unfiltered list');
    assert.equal(afterStale.text, '');

    // 5. Leaving Reports cancels the pending typing debounce timer.
    await cdp.evalJs(`document.getElementById('rp-text').focus()`);
    await cdp.typeText('winter');
    // Immediately navigate away to Overview before the 450ms debounce fires.
    await cdp.evalJs(`location.hash = '#/overview'`);
    await cdp.waitFor(`location.hash === '#/overview'`, 15_000);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(
      await cdp.evalJs(`location.hash`),
      '#/overview',
      'pending Reports typing timer must be cancelled when leaving Reports'
    );

    // 6. Focused box being typed into is NOT overwritten when a debounced reload fires mid-typing.
    await cdp.evalJs(`location.hash = '#/reports?range=all'`);
    await cdp.waitFor(
      `document.getElementById('rp-tx-title')?.textContent?.includes('12') &&
       !document.querySelector('.view[data-view="reports"]')?.hasAttribute('aria-busy')`,
      15_000
    );

    const blueGate = armGate('blue');
    await cdp.evalJs(`document.getElementById('rp-text').focus()`);
    await cdp.typeText('blue ');
    // Wait for the 450ms debounce to fire and hit the server with text=blue (trimmed),
    // which calls setupReportControls while #rp-text is focused. Without the focused-input
    // guard, setting .value = 'blue' would strip the trailing space so typing 'kettle'
    // next would produce 'bluekettle'.
    await waitHit(blueGate.hitPromise, 'blue');
    await cdp.typeText('kettle');
    blueGate.release();
    await cdp.waitFor(`location.hash.includes('blue+kettle') || location.hash.includes('blue%20kettle')`, 15_000);
    await cdp.waitFor(`document.getElementById('rp-tx-title')?.textContent?.includes('1')`, 15_000);
    const typedVal = await cdp.evalJs(`document.getElementById('rp-text').value`);
    assert.equal(typedVal, 'blue kettle', 'focused search box must keep the exact text typed without losing spaces or characters');
  } finally {
    for (const release of [...activeReleases]) release();
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

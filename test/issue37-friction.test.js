import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addPlaidConnection } from '../src/services/connections.js';
import { syncConnection } from '../src/services/sync.js';
import { setNickname } from '../src/services/accountSettings.js';
import { report } from '../src/services/reports.js';
import { parseAmount, parseCsv, parseDate, readFile } from '../src/services/imports.js';
import { createFakePlaid, txn } from './fake-plaid.js';
import { seedDemo } from '../demo/seed.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('Issue #37 unit/API: semicolon CSVs, day-first dates, includeSyncedOverlap, and expanded Reports search', async () => {
  // 1. Semicolon CSV + European decimal commas + file-wide day-first dates
  const euroCsv = [
    'Date;Description;Amount',
    '25/01/2024;LOCAL BAKERY;-12,50',
    '05/01/2024;CORNER CAFE;-4,25',
    '14.02.2024;CITY TRANSIT;-1.234,56',
  ].join('\n');
  assert.equal(parseCsv(euroCsv).length, 4);
  assert.equal(parseDate('05.03.2024'), '2024-03-05');
  assert.equal(parseDate('25-01-2024'), '2024-01-25');
  assert.equal(parseAmount('-1.234,56', { decimalComma: true }), -123456);
  const parsedEuro = readFile({ filename: 'euro-bank.csv', content: euroCsv });
  assert.equal(parsedEuro.rows.length, 3);
  assert.equal(parsedEuro.rows[0].date, '2024-01-25');
  assert.equal(parsedEuro.rows[0].amount_cents, -1250);
  assert.equal(parsedEuro.rows[1].date, '2024-01-05', 'ambiguous 05/01/2024 follows file-wide day-first detection');
  assert.equal(parsedEuro.rows[1].amount_cents, -425);
  assert.equal(parsedEuro.rows[2].date, '2024-02-14');
  assert.equal(parsedEuro.rows[2].amount_cents, -123456);

  // 2. Linked-account overlap: includeSyncedOverlap imports missing rows while skipping exact Plaid matches
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  plaid.pages.set(null, {
    added: [
      txn('p1', {
        account_id: 'acc-card',
        date: '2024-11-05',
        amount: 42.5,
        name: 'MAPLE ROASTERS #88',
        merchant_name: 'Maple Roasters',
        personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' },
      }),
      txn('p2', {
        account_id: 'acc-checking',
        date: '2024-12-01',
        amount: -2500,
        name: 'NORTHSTAR PAYROLL',
        merchant_name: 'Northstar',
        personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' },
      }),
    ],
    nextCursor: 'c1',
    hasMore: false,
  });
  const connId = await addPlaidConnection(db, plaid, 'public-37');
  await syncConnection(db, plaid, connId);
  const ids = Object.fromEntries(db.prepare('SELECT provider_account_id, id FROM accounts').all().map((r) => [r.provider_account_id, r.id]));
  setNickname(db, ids['acc-card'], 'Travel Sapphire');

  // Expanded Reports search: nickname, institution, category words, and exact dollar amount
  assert.equal(report(db, 'production', { text: 'Travel Sapphire' }).page.total, 1, 'matches account nickname');
  assert.equal(report(db, 'production', { text: 'Food & Drink' }).page.total, 1, 'matches human category with ampersand');
  assert.equal(report(db, 'production', { text: 'coffee' }).page.total, 1, 'matches detailed category word');
  assert.equal(report(db, 'production', { text: '$42.50' }).page.total, 1, 'matches dollar amount');
  assert.equal(report(db, 'production', { text: '2500' }).page.total, 1, 'matches whole-dollar amount');

  const app = createApp({ db, plaid });
  const { server, base } = await startServer(app);
  try {
    const post = async (urlPath, body) => {
      const res = await fetch(base + urlPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    const overlapCsv = [
      'Date,Description,Amount',
      '11/05/2024,MAPLE ROASTERS #88,-42.50', // matches Plaid p1 -> always skipped
      '11/20/2024,MISSING FROM PLAID,-19.75', // inside Plaid range, not in DB -> skippable by default, importable with includeSyncedOverlap
    ].join('\n');

    const defaultPreview = await post('/api/import/preview', {
      filename: 'card.csv',
      content: overlapCsv,
      accountId: ids['acc-card'],
    });
    assert.equal(defaultPreview.status, 200);
    assert.equal(defaultPreview.body.new_count, 0);
    assert.equal(defaultPreview.body.already_synced, 2);
    assert.equal(defaultPreview.body.synced_range_unmatched, 1);

    const forcePreview = await post('/api/import/preview', {
      filename: 'card.csv',
      content: overlapCsv,
      accountId: ids['acc-card'],
      includeSyncedOverlap: true,
    });
    assert.equal(forcePreview.status, 200);
    assert.equal(forcePreview.body.new_count, 1, 'unmatched row is now queued for import');
    assert.equal(forcePreview.body.already_synced, 1, 'exact Plaid match is still skipped');

    const commit = await post('/api/import/commit', {
      filename: 'card.csv',
      content: overlapCsv,
      accountId: ids['acc-card'],
      includeSyncedOverlap: true,
    });
    assert.equal(commit.status, 200);
    assert.equal(commit.body.added, 1);
    const matched = db.prepare(`SELECT COUNT(*) FROM transactions WHERE description = 'MISSING FROM PLAID'`).pluck().get();
    assert.equal(matched, 1);
    const mapleCount = db.prepare(`SELECT COUNT(*) FROM transactions WHERE amount_cents = -4250`).pluck().get();
    assert.equal(mapleCount, 1, 'exact Plaid match was never duplicated');
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #37 browser: transaction detail sheet, expanded Jump palette, default Upcoming payments, and Import card UX', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  seedDemo(db);
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const { server, base } = await startServer(app);
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${base}/#/overview` });
    await cdp.waitFor(`document?.querySelectorAll?.('#ov-recent tr.clickable')?.length > 0`);

    // 1. Upcoming payments widget is visible by default when cards have due dates
    const upcomingState = await cdp.evalJs(`(() => {
      const w = document.querySelector('[data-widget="upcoming"]');
      return { hidden: w.hidden, items: document.querySelectorAll('#ov-upcoming li').length };
    })()`);
    assert.equal(upcomingState.hidden, false, 'Upcoming payments should be shown by default when due dates exist');
    assert.ok(upcomingState.items > 0, 'Upcoming payments list should be populated');

    // 2. Clicking a transaction row opens the transaction detail sheet (#tx-dlg) and Escape/Close restores focus
    const txSheet = await cdp.evalJs(`(() => {
      const btn = document.querySelector('#ov-recent tr.clickable .row-link');
      btn.click();
      const dlg = document.getElementById('tx-dlg');
      const info = {
        open: dlg.open,
        title: document.getElementById('tx-dlg-title').textContent.trim(),
        fields: [...document.querySelectorAll('#tx-dlg-fields dt')].map((el) => el.textContent.trim()),
        actions: [...document.querySelectorAll('#tx-dlg-actions button')].map((el) => el.textContent.trim()),
      };
      document.getElementById('tx-dlg-close').click();
      return { ...info, closedAfter: !dlg.open, restoredFocus: document.activeElement === btn };
    })()`);
    assert.equal(txSheet.open, true, 'Clicking a transaction row must open #tx-dlg');
    assert.ok(txSheet.title.length > 0);
    assert.ok(txSheet.fields.includes('Description') && txSheet.fields.includes('Account') && txSheet.fields.includes('Source'));
    assert.ok(txSheet.actions.some((a) => a.startsWith('See all from ')), `Expected merchant filter action, got ${JSON.stringify(txSheet.actions)}`);
    assert.equal(txSheet.closedAfter, true);
    assert.equal(txSheet.restoredFocus, true, 'Closing detail sheet should restore focus to the row button');

    // 3. Jump palette finds settings, export/csv, budget, and live transaction results opening #tx-dlg
    await cdp.evalJs(`document.querySelector('[data-open-palette]').click()`);
    await cdp.waitFor(`document.getElementById('palette').open`);

    const paletteKeywords = await cdp.evalJs(`(() => {
      const input = document.getElementById('palette-q');
      const labelsFor = (q) => {
        input.value = q;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return [...document.querySelectorAll('#palette-list [role="option"]')].map((el) => el.textContent.trim());
      };
      return {
        settings: labelsFor('settings'),
        exportCsv: labelsFor('export'),
        csv: labelsFor('csv'),
        budget: labelsFor('budget'),
      };
    })()`);
    assert.ok(paletteKeywords.settings.some((s) => s.includes('Banks & sync')), `settings should find Banks & sync: ${JSON.stringify(paletteKeywords.settings)}`);
    assert.ok(paletteKeywords.exportCsv.some((s) => s.includes('Export transactions (CSV)')), `export should find CSV export: ${JSON.stringify(paletteKeywords.exportCsv)}`);
    assert.ok(paletteKeywords.csv.some((s) => s.includes('Export transactions (CSV)')), `csv should find CSV export: ${JSON.stringify(paletteKeywords.csv)}`);
    assert.ok(paletteKeywords.budget.some((s) => s.includes('Monthly spending breakdown')), `budget should find spending breakdown: ${JSON.stringify(paletteKeywords.budget)}`);

    // Live transaction search inside Jump palette
    const sampleMerchant = await cdp.evalJs(`document.querySelector('#ov-recent tr.clickable .row-link').textContent.trim()`);
    const searchTerm = sampleMerchant.split(/\s+/)[0];
    await cdp.evalJs(`(() => {
      const input = document.getElementById('palette-q');
      input.value = ${JSON.stringify(searchTerm)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.waitFor(`[...document.querySelectorAll('#palette-list li.group')].some((g) => g.textContent === 'Transactions')`);
    const openedFromPalette = await cdp.evalJs(`(() => {
      const groups = [...document.querySelectorAll('#palette-list li')];
      const txIdx = groups.findIndex((el) => el.classList.contains('group') && el.textContent === 'Transactions');
      groups[txIdx + 1].click();
      const dlg = document.getElementById('tx-dlg');
      const ok = dlg.open;
      if (dlg.open) dlg.close();
      return ok;
    })()`);
    assert.equal(openedFromPalette, true, 'Clicking a transaction in Jump palette must open #tx-dlg');
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

test('Issue #37 browser: Import without dropping twice and linked-account "Import anyway" UX', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const { server, base } = await startServer(app);
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${base}/#/import` });
    await cdp.waitFor(`document?.querySelector?.('[data-view="import"]:not([hidden])') != null && document.querySelector('#im-history tr') != null && document.querySelector('#im-account-kind option') != null`);

    // 1. With ZERO accounts, drop a semicolon + day-first CSV and add an account right inside the preview card
    await cdp.evalJs(`(() => {
      const csv = 'Date;Description;Amount\\n25/01/2025;CORNER MARKET;-18,40\\n05/01/2025;METRO PASS;-32,00\\n';
      const dt = new DataTransfer();
      dt.items.add(new File([csv], 'euro-checking.csv', { type: 'text/csv' }));
      const input = document.getElementById('im-file');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.querySelector('#im-previews .import-card button.primary')?.textContent?.includes('Choose an account first')`);

    // Click inline "+ Add account" button inside the preview card and submit
    await cdp.evalJs(`(() => {
      const btn = [...document.querySelectorAll('#im-previews .import-card button')].find((b) => b.textContent.includes('Add account'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.querySelector('#im-previews .import-inline-add input[name="name"]') != null`);
    await cdp.evalJs(`(() => {
      const form = document.querySelector('#im-previews .import-inline-add');
      form.querySelector('input[name="name"]').value = 'Main Checking';
      form.querySelector('input[name="institution"]').value = 'EuroBank';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    })()`);
    await cdp.waitFor(`document.querySelector('#im-previews .import-card button.primary')?.textContent?.includes('Import 2 transactions')`);

    const ready = await cdp.evalJs(`(() => ({
      btnText: document.querySelector('#im-previews .import-card button.primary').textContent.trim(),
      disabled: document.querySelector('#im-previews .import-card button.primary').disabled,
    }))()`);
    assert.equal(ready.btnText, 'Import 2 transactions');
    assert.equal(ready.disabled, false, 'File stayed ready after inline Add account without re-dropping');

    // Commit and verify linked-account overlap wording + "Import anyway"
    const acctId = db.prepare(`SELECT id FROM accounts WHERE name = 'Main Checking'`).pluck().get();
    db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, currency, description) VALUES (?, 'plaid', 'plaid-seed-1', '2025-02-01', -1000, 'USD', 'EXISTING PLAID ROW')`).run(acctId);

    await cdp.evalJs(`(() => {
      const csv = 'Date,Description,Amount\\n02/15/2025,UNSYNCED CHARGE,-27.50\\n';
      const dt = new DataTransfer();
      dt.items.add(new File([csv], 'feb-overlap.csv', { type: 'text/csv' }));
      const input = document.getElementById('im-file');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.querySelector('#im-previews .import-card')?.textContent?.includes('inside the dates your bank link covers')`);
    const beforeCheck = await cdp.evalJs(`(() => {
      const card = document.querySelector('#im-previews .import-card');
      return {
        text: card.textContent,
        hasCheckbox: Boolean(card.querySelector('.import-overlap-opt input[type="checkbox"]')),
        primaryText: card.querySelector('button.primary').textContent.trim(),
      };
    })()`);
    assert.ok(beforeCheck.text.includes('inside the dates your bank link covers'), 'Must use honest date-range wording');
    assert.ok(!beforeCheck.text.includes('already synced from the bank'), 'Old misleading wording must be gone');
    assert.equal(beforeCheck.hasCheckbox, true, 'Must offer Import anyway checkbox');
    assert.equal(beforeCheck.primaryText, 'Nothing new to import');

    await cdp.evalJs(`document.querySelector('#im-previews .import-card .import-overlap-opt input[type="checkbox"]').click()`);
    await cdp.waitFor(`document.querySelector('#im-previews .import-card button.primary')?.textContent?.includes('Import 1 transaction')`);
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

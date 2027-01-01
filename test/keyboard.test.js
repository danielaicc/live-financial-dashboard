import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addFileAccount } from '../src/services/accounts.js';
import { saveGroup } from '../src/services/accountSettings.js';
import { commitImport, planImport, readFile } from '../src/services/imports.js';
import { addManualEntry } from '../src/services/manualEntries.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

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

  const keepLoan = addManualEntry(db, {
    type: 'loan',
    counterparty: 'Sam',
    description: 'Keep me loan',
    amount: 500,
    date: ym(-2),
  });
  const repayLoan = addManualEntry(db, {
    type: 'loan',
    counterparty: 'Alex',
    description: 'Car repair loan',
    amount: 1000,
    date: ym(-1),
  });

  return { db, keepLoan, repayLoan, ym };
}

async function tabUntil(cdp, matchExpr, { maxTabs = 20, label = matchExpr } = {}) {
  for (let i = 0; i < maxTabs; i++) {
    await cdp.pressKey('Tab', 'Tab', 9);
    if (await cdp.evalJs(matchExpr)) return i + 1;
  }
  const active = await cdp.evalJs(`document.activeElement?.tagName + '#' + (document.activeElement?.id || '') + '.' + (document.activeElement?.className || '')`);
  assert.fail(`Could not reach ${label} within ${maxTabs} real Tab presses (stopped at ${active})`);
}

test('Issue #33 static: dialog Cancel is type=button (OK is sole submit), .drop input is not display:none, and chart focus stroke renders at full opacity', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/styles.css', 'utf8');
  assert.match(html, /<button type="button" id="ask-cancel"[^>]*>Cancel<\/button>/);
  assert.match(html, /<button type="submit" value="ok"[^>]*id="ask-ok"/);
  assert.doesNotMatch(css, /\.drop input\s*\{\s*display:\s*none;/);
  assert.match(css, /\.chart \.col:focus-visible \.col-bg\s*\{[^}]*stroke-opacity:\s*1/);
});

test('Issue #33 browser: dialogs, race fix, modal trap, real Tab reachability, table row buttons, focus restoration, and high-contrast chart keyboard nav', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const { db, keepLoan, repayLoan, ym } = seedKeyboardDb();
  const innerApp = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });

  const postLog = [];
  const wrapper = express();
  wrapper.use((req, res, next) => {
    if (req.method === 'POST') postLog.push(req.path);
    innerApp(req, res, next);
  });

  const server = await new Promise((resolve) => {
    const s = wrapper.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath, { prefix: 'pfd-kbd-chrome-', signal: t.signal });

    // --- 1. Dialog stale-close race fix + modal focus trap + Enter saves ---
    await cdp.send('Page.navigate', { url: `${base}/#/loans` });
    await cdp.waitFor(`document.querySelector('#manual-entries button[data-focus-key="repay-${repayLoan.id}"]') != null`);

    // Verify modal dialog (showModal, not show): :modal matches and Tab cannot escape behind the dialog.
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('#manual-entries button[data-focus-key="repay-${repayLoan.id}"]');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    const isModal = await cdp.evalJs(`document.getElementById('ask').matches(':modal')`);
    assert.equal(isModal, true, 'ask dialog must open with showModal()');
    for (let i = 0; i < 6; i++) {
      await cdp.pressKey('Tab', 'Tab', 9);
      const inside = await cdp.evalJs(`document.getElementById('ask').contains(document.activeElement)`);
      assert.equal(inside, true, 'Tab inside modal dialog must never reach the page behind');
    }
    await cdp.evalJs(`document.getElementById('ask-cancel').click()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === false`);
    assert.equal(
      await cdp.evalJs(`document.activeElement?.getAttribute('data-focus-key')`),
      `repay-${repayLoan.id}`,
      'cancelling dialog must return focus to opener button'
    );

    // Same-script race: cancel Delete on keepLoan and IMMEDIATELY open Record repayment on repayLoan,
    // then submit with Enter. Without activeAskCleanup + if (dlg.open) return, keepLoan gets deleted!
    postLog.length = 0;
    await cdp.evalJs(`(() => {
      const rows = [...document.querySelectorAll('#manual-entries tr')];
      const keepRow = rows.find((r) => r.textContent.includes('Keep me loan'));
      const delBtn = [...keepRow.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Delete');
      const repayBtn = document.querySelector('#manual-entries button[data-focus-key="repay-${repayLoan.id}"]');
      delBtn.click();
      document.getElementById('ask-cancel').click();
      repayBtn.focus();
      repayBtn.click();
      const inp = document.querySelector('#ask-fields input[name="amount"]');
      inp.focus();
      inp.value = '200';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && document.getElementById('manual-entries')?.textContent?.includes('800')`);
    assert.deepEqual(
      postLog,
      [`/api/manual-entries/${repayLoan.id}/repayments`],
      'only the repayment POST must fire — cancelled Delete must never execute'
    );
    const keepStillThere = await cdp.evalJs(`document.getElementById('manual-entries').textContent.includes('Keep me loan')`);
    assert.equal(keepStillThere, true, 'cancelled Delete entry must remain untouched');
    await cdp.waitFor(`document.activeElement !== document.body`); // focus returns once the whole page is redrawn
    assert.equal(
      await cdp.evalJs(`document.activeElement?.getAttribute('data-focus-key')`),
      `repay-${repayLoan.id}`,
      'saving dialog with Enter must return focus to opener button'
    );

    // --- 2. Focus return after Add a loan and Delete entry ---
    await cdp.evalJs(`(() => {
      const wrap = document.getElementById('me-form-wrap');
      wrap.open = true;
      const f = document.getElementById('me-form');
      f.elements.counterparty.value = 'Morgan';
      f.elements.description.value = 'Temp loan to delete';
      f.elements.amount.value = '75';
      f.requestSubmit();
    })()`);
    await cdp.waitFor(`document.getElementById('manual-entries').textContent.includes('Temp loan to delete')`);
    await cdp.waitFor(`document.activeElement?.tagName === 'SUMMARY'`);
    const afterAddLoanFocus = await cdp.evalJs(`document.activeElement?.tagName + ':' + document.activeElement?.closest('details')?.id`);
    assert.equal(afterAddLoanFocus, 'SUMMARY:me-form-wrap', 'Add a loan must return focus to the disclosure summary');

    await cdp.evalJs(`(() => {
      const row = [...document.querySelectorAll('#manual-entries tr')].find((r) => r.textContent.includes('Temp loan to delete'));
      const btn = [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Delete');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && !document.getElementById('manual-entries').textContent.includes('Temp loan to delete')`);
    await cdp.waitFor(`document.activeElement !== document.body`);
    const afterDelLoanFocus = await cdp.evalJs(`({
      tag: document.activeElement?.tagName,
      inManualEntries: Boolean(document.activeElement?.closest('#manual-entries')),
      summaryId: document.activeElement?.closest('details')?.id || null,
    })`);
    assert.ok(
      afterDelLoanFocus.inManualEntries || afterDelLoanFocus.summaryId === 'me-form-wrap',
      `Delete entry must move focus to a remaining Loans control or disclosure summary (got ${JSON.stringify(afterDelLoanFocus)})`
    );

    // --- 3. Skip to content stays on Reports with filters intact ---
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

    // --- 4. Table rows keep table semantics; reached by real Tab; Space & Enter activate ---
    await cdp.waitFor(`document.querySelector('#rp-accounts button.row-link') != null`);
    const rpRowSemantics = await cdp.evalJs(`(() => {
      const tr = document.querySelector('#rp-accounts tr.clickable');
      const btn = tr.querySelector('td:first-child button.row-link');
      return {
        rowRole: tr.getAttribute('role'),
        rowTabIndex: tr.getAttribute('tabindex'),
        hasButtonInFirstCell: Boolean(btn),
      };
    })()`);
    assert.equal(rpRowSemantics.rowRole, null, 'Reports table row must NOT override table semantics with role="button"');
    assert.equal(rpRowSemantics.rowTabIndex, null, 'Reports table row itself should not be a tab stop');
    assert.equal(rpRowSemantics.hasButtonInFirstCell, true, 'First cell must contain a real button.row-link');

    // Reach the Reports account row button by real Tab presses and activate with Space!
    await cdp.evalJs(`document.getElementById('rp-filters-toggle').focus()`);
    await tabUntil(cdp, `document.activeElement?.matches('#rp-accounts button.row-link')`, {
      maxTabs: 12,
      label: '#rp-accounts button.row-link',
    });
    await cdp.pressKey(' ', 'Space', 32);
    await cdp.waitFor(`location.hash.includes('scope=acct')`);

    // Interest by card: keep table semantics, reach by real Tab, activate with Enter!
    await cdp.send('Page.navigate', { url: `${base}/#/interest?range=last_12m` });
    await cdp.waitFor(`document.querySelector('#in-cards button.row-link') != null`);
    const inRowRole = await cdp.evalJs(`document.querySelector('#in-cards tr.clickable').getAttribute('role')`);
    assert.equal(inRowRole, null, 'Interest table row must NOT have role="button"');
    await cdp.evalJs(`document.getElementById('in-range').focus()`);
    await tabUntil(cdp, `document.activeElement?.matches('#in-cards button.row-link')`, {
      maxTabs: 12,
      label: '#in-cards button.row-link',
    });
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`location.hash.includes('type=interest_fees') && location.hash.includes('scope=acct')`);

    // --- 5. Import: file chooser reached by real Tab + focus return for Import, Undo, Add/Balance/Delete account ---
    await cdp.send('Page.navigate', { url: `${base}/#/import` });
    await cdp.waitFor(`!document.querySelector('.view[data-view="import"]').hidden && document.querySelector('#im-accounts button[data-focus-key^="balance-"]') != null`);
    await cdp.evalJs(`document.getElementById('main').focus()`);
    await tabUntil(cdp, `document.activeElement?.id === 'im-file'`, {
      maxTabs: 10,
      label: '#im-file file chooser',
    });
    const fileVisual = await cdp.evalJs(`({
      display: getComputedStyle(document.getElementById('im-file')).display,
      dropHighlight: document.getElementById('im-drop').matches(':has(input:focus-visible)'),
    })`);
    assert.notEqual(fileVisual.display, 'none', 'Import file input must not be display:none');
    assert.equal(fileVisual.dropHighlight, true, 'Drop zone must highlight when file input receives keyboard focus');

    // Import a made-up CSV file -> commit -> focus must move to a real control (not body).
    await cdp.evalJs(`(() => {
      const dt = new DataTransfer();
      const csv = 'Date,Description,Amount\\n${ym(0)},Keyboard Test Bakery,-7.25\\n';
      dt.items.add(new File([csv], 'kbd-test.csv', { type: 'text/csv' }));
      const inp = document.getElementById('im-file');
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor(`document.querySelector('#im-previews select') != null`);
    await cdp.evalJs(`(() => {
      const sel = document.querySelector('#im-previews select');
      if (!sel.value && sel.options.length > 1) {
        sel.value = sel.options[1].value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`);
    await cdp.waitFor(`document.querySelector('#im-previews button.primary:not(:disabled)') != null`);
    await cdp.evalJs(`document.querySelector('#im-previews button.primary').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('im-history').textContent.includes('kbd-test.csv') && (Boolean(document.activeElement?.closest('#im-history')) || document.activeElement?.id === 'im-file')`).catch(() => {});
    const afterImportFocus = await cdp.evalJs(`({
      tag: document.activeElement?.tagName,
      id: document.activeElement?.id || null,
      inHistory: Boolean(document.activeElement?.closest('#im-history')),
    })`);
    assert.ok(
      afterImportFocus.inHistory || afterImportFocus.id === 'im-file',
      `Importing transactions must move focus to an Undo button or #im-file (got ${JSON.stringify(afterImportFocus)})`
    );

    // Undo import -> focus button first (as a user would), confirm -> focus must move to next Undo button or #im-file.
    await cdp.evalJs(`(() => {
      const row = [...document.querySelectorAll('#im-history tr')].find((r) => r.textContent.includes('kbd-test.csv'));
      const btn = row.querySelector('button');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && !document.getElementById('im-history').textContent.includes('kbd-test.csv') && (Boolean(document.activeElement?.closest('#im-history')) || document.activeElement?.id === 'im-file')`).catch(() => {});
    const afterUndoFocus = await cdp.evalJs(`({
      tag: document.activeElement?.tagName,
      id: document.activeElement?.id || null,
      inHistory: Boolean(document.activeElement?.closest('#im-history')),
    })`);
    assert.ok(
      afterUndoFocus.inHistory || afterUndoFocus.id === 'im-file',
      `Undo import must move focus to next Undo button or #im-file (got ${JSON.stringify(afterUndoFocus)})`
    );

    // Add an account -> focus returns to #im-account-wrap summary.
    await cdp.evalJs(`(() => {
      const wrap = document.getElementById('im-account-wrap');
      wrap.open = true;
      const f = document.getElementById('im-account-form');
      f.elements.institution.value = 'Temp Bank';
      f.elements.name.value = 'Temp Savings';
      f.requestSubmit();
    })()`);
    await cdp.waitFor(`document.getElementById('im-accounts').textContent.includes('Temp Savings')`);
    assert.equal(
      await cdp.evalJs(`document.activeElement?.tagName + ':' + document.activeElement?.closest('details')?.id`),
      'SUMMARY:im-account-wrap',
      'Add an account must return focus to the disclosure summary'
    );

    // Set balance with Enter -> focus returns to balance button.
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
    assert.match(
      String(await cdp.evalJs(`document.activeElement?.getAttribute('data-focus-key')`)),
      /^balance-/,
      'saving Set balance must return focus to the button'
    );

    // Delete account -> focus Delete button first, confirm -> focus moves to #im-account-wrap summary.
    await cdp.evalJs(`(() => {
      const row = [...document.querySelectorAll('#im-accounts tr')].find((r) => r.textContent.includes('Temp Savings'));
      const btn = [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Delete');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && !document.getElementById('im-accounts').textContent.includes('Temp Savings')`);
    await cdp.waitFor(`document.activeElement?.tagName === 'SUMMARY'`);
    assert.equal(
      await cdp.evalJs(`document.activeElement?.tagName + ':' + document.activeElement?.closest('details')?.id`),
      'SUMMARY:im-account-wrap',
      'Delete account must return focus to the disclosure summary'
    );

    // --- 6. Cards: New group + Delete group focus return ---
    await cdp.send('Page.navigate', { url: `${base}/#/cards` });
    await cdp.waitFor(`!document.querySelector('.view[data-view="cards"]').hidden && document.querySelector('#cd-new input[type="checkbox"]') != null`);
    await cdp.evalJs(`(() => {
      const wrap = document.getElementById('cd-new-wrap');
      wrap.open = true;
      const f = document.getElementById('cd-new');
      f.elements.name.value = 'Temp Group';
      f.querySelector('input[type="checkbox"]').checked = true;
      f.requestSubmit();
    })()`);
    await cdp.waitFor(`[...document.querySelectorAll('#cd-groups input.group-name')].some((i) => i.value === 'Temp Group')`);
    await cdp.waitFor(`document.activeElement?.tagName === 'SUMMARY'`);
    assert.equal(
      await cdp.evalJs(`document.activeElement?.tagName + ':' + document.activeElement?.closest('details')?.id`),
      'SUMMARY:cd-new-wrap',
      'New group must return focus to the disclosure summary'
    );

    // Focus Delete group button first (as a user would), confirm -> focus must land on #cd-new-wrap summary.
    await cdp.evalJs(`(() => {
      const card = [...document.querySelectorAll('#cd-groups .group-card')].find((c) => c.querySelector('input.group-name')?.value === 'Temp Group');
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Delete');
      btn.focus();
      btn.click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask')?.open === true`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask')?.open === false && ![...document.querySelectorAll('#cd-groups input.group-name')].some((i) => i.value === 'Temp Group')`);
    await cdp.waitFor(`document.activeElement?.tagName === 'SUMMARY'`);
    assert.equal(
      await cdp.evalJs(`document.activeElement?.tagName + ':' + document.activeElement?.closest('details')?.id`),
      'SUMMARY:cd-new-wrap',
      'Delete group must move focus to New group disclosure summary when no groups remain'
    );

    // --- 7. Trend chart: 1 roving tab stop, high-contrast focus stroke in both themes, ArrowLeft, Escape, blur ---
    await fetch(`${base}/api/ui-settings/experience-mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'advanced' }) });
    await cdp.evalJs(`setExperienceMode('advanced')`);
    await cdp.send('Page.navigate', { url: `${base}/#/overview` });
    await cdp.waitFor(`document.querySelectorAll('#ov-trend .col').length >= 2 && document.querySelector('#ov-networth .line-svg, #ov-networth .chart-empty') !== null`);

    // Reach trend chart by keyboard focus and inspect focus-visible stroke in both light and dark themes.
    await cdp.evalJs(`document.querySelector('#ov-trend').previousElementSibling?.focus?.();`);
    await cdp.evalJs(`document.getElementById('ov-trend').querySelector('.col[tabindex="0"]').focus()`);
    // Send ArrowLeft so Chrome applies :focus-visible via keyboard interaction.
    await cdp.pressKey('ArrowLeft', 'ArrowLeft', 37);

    const chartCheck = await cdp.evalJs(`(() => {
      const cols = [...document.querySelectorAll('#ov-trend .col')];
      const tabbable = cols.filter((c) => c.getAttribute('tabindex') === '0');
      const active = document.activeElement;
      const bg = active.querySelector('.col-bg');
      const readStyles = () => {
        const s = getComputedStyle(bg);
        return { opacity: s.opacity, strokeOpacity: s.strokeOpacity, stroke: s.stroke, strokeWidth: s.strokeWidth };
      };
      document.documentElement.dataset.theme = 'light';
      const light = readStyles();
      document.documentElement.dataset.theme = 'dark';
      const dark = readStyles();
      delete document.documentElement.dataset.theme;
      const tip = document.getElementById('chart-tip');
      return {
        tabbableCount: tabbable.length,
        tipHidden: tip.hidden,
        tipText: tip.textContent,
        light,
        dark,
      };
    })()`);
    assert.equal(chartCheck.tabbableCount, 1, 'trend chart must expose 1 roving tab stop');
    assert.equal(chartCheck.tipHidden, false, 'focusing a trend chart bar must show the tooltip');
    assert.ok(chartCheck.tipText.length > 0, 'tooltip must show month values on focus');
    for (const [themeName, st] of [['light', chartCheck.light], ['dark', chartCheck.dark]]) {
      assert.equal(st.opacity, '1', `${themeName} theme: .col-bg opacity must be 1 so focus stroke is not dimmed`);
      assert.equal(st.strokeOpacity, '1', `${themeName} theme: focus stroke must render at full opacity`);
      assert.notEqual(st.stroke, 'none', `${themeName} theme: focus stroke must be visible`);
      assert.ok(parseFloat(st.strokeWidth) >= 1.5, `${themeName} theme: focus stroke width must be clearly visible`);
    }

    // ArrowLeft updates tooltip to another month.
    const prevTip = chartCheck.tipText;
    await cdp.pressKey('ArrowLeft', 'ArrowLeft', 37);
    const afterArrow = await cdp.evalJs(`({
      tipHidden: document.getElementById('chart-tip').hidden,
      tipText: document.getElementById('chart-tip').textContent,
    })`);
    assert.equal(afterArrow.tipHidden, false);
    assert.notEqual(afterArrow.tipText, prevTip, 'ArrowLeft must move focus and update tooltip');

    // Escape hides tooltip while the column stays focused.
    await cdp.pressKey('Escape', 'Escape', 27);
    const afterEsc = await cdp.evalJs(`({
      tipHidden: document.getElementById('chart-tip').hidden,
      stillFocused: document.activeElement?.classList?.contains('col'),
    })`);
    assert.equal(afterEsc.tipHidden, true, 'Escape must hide chart tooltip');
    assert.equal(afterEsc.stillFocused, true, 'Escape should keep focus on the column');

    // Blur hides tooltip.
    await cdp.pressKey('ArrowRight', 'ArrowRight', 39);
    assert.equal(await cdp.evalJs(`document.getElementById('chart-tip').hidden`), false);
    await cdp.evalJs(`document.activeElement.blur()`);
    assert.equal(await cdp.evalJs(`document.getElementById('chart-tip').hidden`), true, 'blurring the chart must hide the tooltip');
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

test('Issue #51: holding Enter on Delete, Delete group, or Undo leaves the confirmation dialog open with zero requests sent; a fresh Enter press confirms', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const { db } = seedKeyboardDb();
  const cardRow = db.prepare(`SELECT id FROM accounts WHERE type = 'credit' LIMIT 1`).get();
  saveGroup(db, { name: 'Everyday Cards', accountIds: [cardRow.id] });

  const destructiveRequests = [];
  const wrapper = express();
  wrapper.use((req, res, next) => {
    if (req.method === 'POST' && (req.path.endsWith('/delete') || req.path.endsWith('/undo'))) {
      destructiveRequests.push(`${req.method} ${req.path}`);
    }
    next();
  });
  wrapper.use(createApp({ db, plaid: createFakePlaid() }));

  const server = await new Promise((resolve) => {
    const s = wrapper.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp;

  // Sends an initial Enter keyDown followed by repeated autoRepeat keyDown events (holding the key down).
  const holdEnterDown = async (repeats = 6) => {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      unmodifiedText: '\r',
      windowsVirtualKeyCode: 13,
      autoRepeat: false,
    });
    for (let i = 0; i < repeats; i++) {
      await new Promise((r) => setTimeout(r, 25));
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        text: '\r',
        unmodifiedText: '\r',
        windowsVirtualKeyCode: 13,
        autoRepeat: true,
      });
    }
  };
  const releaseEnter = async () => {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
    });
  };

  const waitForRequests = async (minCount, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (destructiveRequests.length >= minCount) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail(`Timed out waiting for ${minCount} destructive request(s) (got ${destructiveRequests.length})`);
  };

  try {
    cdp = await createCdpClient(chromePath, { prefix: 'pfd-hold-enter-', signal: t.signal });
    await cdp.send('Page.bringToFront');

    // 1. Loans & gifts -> Delete: holding Enter opens dialog and leaves it open with zero delete requests.
    await cdp.send('Page.navigate', { url: `${base}/#/loans` });
    await cdp.waitFor(`[...document.querySelectorAll('#manual-entries button')].some((b) => b.textContent.trim() === 'Delete')`);
    await cdp.evalJs(`[...document.querySelectorAll('#manual-entries button')].find((b) => b.textContent.trim() === 'Delete').focus()`);

    await holdEnterDown(6);
    await new Promise((r) => setTimeout(r, 60));
    const loansHeld = await cdp.evalJs(`({
      open: document.getElementById('ask').open,
      okFocused: document.activeElement?.id === 'ask-ok',
    })`);
    assert.equal(loansHeld.open, true, 'Loans Delete dialog must stay open while Enter is held');
    assert.equal(loansHeld.okFocused, true, 'focus must be on the confirm button while dialog is open');
    assert.deepEqual(destructiveRequests, [], 'holding Enter on Loans Delete must send zero requests');

    // Release Enter -> Escape still cancels cleanly with zero requests.
    await releaseEnter();
    await cdp.pressKey('Escape', 'Escape', 27);
    await cdp.waitFor(`!document.getElementById('ask').open`);
    assert.deepEqual(destructiveRequests, [], 'canceling with Escape must send zero requests');

    // Pressing Enter once to open, releasing, and pressing Enter once more confirms and deletes!
    await cdp.evalJs(`[...document.querySelectorAll('#manual-entries button')].find((b) => b.textContent.trim() === 'Delete').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document.getElementById('ask').open`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`!document.getElementById('ask').open`);
    await waitForRequests(1);
    assert.equal(destructiveRequests.length, 1, 'a fresh second Enter press must confirm and delete');
    assert.match(destructiveRequests[0], /^POST \/api\/manual-entries\/\d+\/delete$/);
    destructiveRequests.length = 0;

    // 2. Cards -> Delete group: holding Enter leaves dialog open with zero requests; Cancel button still works.
    await cdp.send('Page.navigate', { url: `${base}/#/cards` });
    await cdp.waitFor(`[...document.querySelectorAll('#cd-groups button')].some((b) => b.textContent.trim() === 'Delete')`);
    await cdp.evalJs(`[...document.querySelectorAll('#cd-groups button')].find((b) => b.textContent.trim() === 'Delete').focus()`);

    await holdEnterDown(6);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await cdp.evalJs(`document.getElementById('ask').open`), true, 'Delete group dialog must stay open while Enter is held');
    assert.deepEqual(destructiveRequests, [], 'holding Enter on Delete group must send zero requests');

    await releaseEnter();
    await cdp.evalJs(`document.getElementById('ask-cancel').focus()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`!document.getElementById('ask').open`);
    assert.deepEqual(destructiveRequests, [], 'Cancel button must close Delete group without deleting');

    // 3. Import -> Undo import: holding Enter leaves dialog open with zero requests; fresh Enter confirms undo.
    await cdp.send('Page.navigate', { url: `${base}/#/import` });
    await cdp.waitFor(`[...document.querySelectorAll('#im-history button')].some((b) => b.textContent.trim() === 'Undo')`);
    await cdp.evalJs(`[...document.querySelectorAll('#im-history button')].find((b) => b.textContent.trim() === 'Undo').focus()`);

    await holdEnterDown(6);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(await cdp.evalJs(`document.getElementById('ask').open`), true, 'Undo import dialog must stay open while Enter is held');
    assert.deepEqual(destructiveRequests, [], 'holding Enter on Undo import must send zero requests');

    await releaseEnter();
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`!document.getElementById('ask').open`);
    await waitForRequests(1);
    assert.equal(destructiveRequests.length, 1, 'a fresh Enter press after release must confirm Undo import');
    assert.match(destructiveRequests[0], /^POST \/api\/imports\/[^/]+\/undo$/);
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});


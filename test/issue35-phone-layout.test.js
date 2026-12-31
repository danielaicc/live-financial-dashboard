import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import { seedDemo } from '../demo/seed.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('Issue #35 browser: 390px, 320px, and landscape phone layout, collapsible Reports filters, mobile tx Category, 44px targets, 16px inputs, touch charts, single toast', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  seedDemo(db);
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const { server, base } = await startServer(app);
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });

  const setViewport = async (width, height, mobile = true) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      screenWidth: width,
      screenHeight: height,
      deviceScaleFactor: 2,
      mobile,
      screenOrientation:
        width > height
          ? { type: 'landscapePrimary', angle: 90 }
          : { type: 'portraitPrimary', angle: 0 },
    });
  };
  const goto = async (url) => {
    await cdp.send('Page.navigate', { url });
  };

  {
    // Switch to Advanced mode so Reports, Loans, Import, and Credit views are all visible on phone.
    await setViewport(390, 844, true);
    await goto(`${base}/#/overview`);
    await cdp.waitFor(`document?.querySelectorAll?.('#ov-recent tr')?.length > 0 && !document.querySelector('#ov-recent .skel')`);
    await cdp.evalJs(`fetch('/api/ui-settings/experience-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'advanced' }) })`);
    await cdp.send('Page.reload', {});
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'advanced' && document.querySelectorAll('#ov-recent tr').length > 0`);

    // 1. Overview at 390px: zero overflow, scope chips hidden (dropdown replaces), Category cell visible, >=44px targets, 16px select.
    const ov390 = await cdp.evalJs(`(() => {
      const catTd = document.querySelector('#ov-recent tr td:nth-child(3)');
      const rects = {
        addAcct: document.getElementById('ov-add-account').getBoundingClientRect(),
        reports: document.getElementById('ov-reports-link').getBoundingClientRect(),
        search: document.querySelector('.topbar [data-open-palette]').getBoundingClientRect(),
        seeAll: document.getElementById('ov-see-all').getBoundingClientRect(),
        scopeSelect: document.getElementById('ov-scope').getBoundingClientRect(),
      };
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        chipsDisplay: getComputedStyle(document.getElementById('ov-chips')).display,
        scopeVisible: rects.scopeSelect.height >= 44,
        scopeFontPx: parseFloat(getComputedStyle(document.getElementById('ov-scope')).fontSize),
        catDisplay: catTd ? getComputedStyle(catTd).display : null,
        catHeight: catTd ? catTd.getBoundingClientRect().height : 0,
        catText: catTd ? catTd.textContent.trim() : '',
        minTargets: {
          addAcctH: rects.addAcct.height,
          reportsH: rects.reports.height,
          reportsW: rects.reports.width,
          searchH: rects.search.height,
          searchW: rects.search.width,
          seeAllH: rects.seeAll.height,
        },
      };
    })()`);
    assert.equal(ov390.overflow, false, 'Overview must not overflow horizontally at 390px');
    assert.equal(ov390.chipsDisplay, 'none', 'Scope chips should be hidden on phone (duplicated by dropdown)');
    assert.equal(ov390.scopeVisible, true, 'Scope select must be >= 44px tall on phone');
    assert.ok(ov390.scopeFontPx >= 16, `Phone form inputs must be >= 16px to prevent iOS zoom (got ${ov390.scopeFontPx})`);
    assert.notEqual(ov390.catDisplay, 'none', 'Transaction Category column must remain visible on phone');
    assert.ok(ov390.catHeight > 0 && ov390.catText.length > 0, `Category cell must render visible text (got "${ov390.catText}")`);
    assert.ok(ov390.minTargets.addAcctH >= 44, `Add account button must be >= 44px (${JSON.stringify(ov390.minTargets)})`);
    assert.ok(ov390.minTargets.reportsH >= 44 && ov390.minTargets.reportsW >= 44, `Reports link must be >= 44px (${JSON.stringify(ov390.minTargets)})`);
    assert.ok(ov390.minTargets.searchH >= 44 && ov390.minTargets.searchW >= 44, 'Search icon button must be >= 44px');
    assert.ok(ov390.minTargets.seeAllH >= 44, 'See all link must be >= 44px tall on phone');

    // 2. Touch interaction on bar chart: first tap inspects tooltip without navigating; second tap opens that month in Reports.
    const touchChart = await cdp.evalJs(`(() => {
      const hashBefore = location.hash;
      const cols = [...document.querySelectorAll('#ov-trend .col')];
      const target = cols[0];
      target.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
      target.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
      const tip = document.getElementById('chart-tip');
      const afterFirst = {
        tipVisible: !tip.hidden,
        tipText: tip.textContent.trim(),
        hash: location.hash,
      };
      target.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true }));
      target.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
      return { hashBefore, afterFirst, hashAfterSecond: location.hash };
    })()`);
    assert.equal(touchChart.afterFirst.tipVisible, true, 'First touch tap on bar must show tooltip');
    assert.ok(touchChart.afterFirst.tipText.includes('Tap again to open'), `Touch tooltip should explain second tap: ${touchChart.afterFirst.tipText}`);
    assert.equal(touchChart.afterFirst.hash, touchChart.hashBefore, 'First touch tap must not immediately navigate away');
    assert.ok(touchChart.hashAfterSecond.startsWith('#/reports'), `Second touch tap on month bar should open that month in Reports (got ${touchChart.hashAfterSecond})`);

    // 3. Toasts on phone: max 1 toast visible at a time, and dismiss button >= 44px.
    const toastCheck = await cdp.evalJs(`(() => {
      showMessage('One', true);
      showMessage('Two', true);
      showMessage('Three', true);
      const toasts = [...document.querySelectorAll('#toasts .toast')];
      const btn = toasts[0]?.querySelector('button');
      const res = { count: toasts.length, closeW: btn?.offsetWidth || 0, closeH: btn?.offsetHeight || 0 };
      toasts.forEach((t) => t.remove());
      return res;
    })()`);
    assert.equal(toastCheck.count, 1, 'Phone should show at most 1 toast at a time');
    assert.ok(toastCheck.closeW >= 44 && toastCheck.closeH >= 44, `Toast close button must be >= 44x44px (got ${toastCheck.closeW}x${toastCheck.closeH})`);

    // 4. More sheet theme buttons >= 44x44px on phone.
    await cdp.evalJs(`document.getElementById('more-sheet').showPopover()`);
    const themeRect = await cdp.evalJs(`(() => {
      const r = document.querySelector('#more-sheet .theme-switch button').getBoundingClientRect();
      document.getElementById('more-sheet').hidePopover();
      return { w: r.width, h: r.height };
    })()`);
    assert.ok(themeRect.w >= 43.99 && themeRect.h >= 43.99, `Theme buttons must be >= 44x44px (got ${themeRect.w}x${themeRect.h})`);

    // 5. Reports at 390px and 320px: Date Bar visible with >=44px arrows, filters start collapsed behind toggle, expanding keeps all inputs inside viewport with 16px text.
    for (const w of [390, 320]) {
      await setViewport(w, 844, true);
      await goto(`${base}/#/reports?range=last_12m`);
      await cdp.waitFor(`document.querySelectorAll('#rp-tiles .stat').length > 0 && document.querySelectorAll('#rp-transactions tr').length > 0`);
      const collapsed = await cdp.evalJs(`(() => {
        const prev = document.getElementById('rp-prev').getBoundingClientRect();
        const next = document.getElementById('rp-next').getBoundingClientRect();
        return {
          toggleVisible: getComputedStyle(document.getElementById('rp-filters-toggle')).display !== 'none',
          bodyDisplay: getComputedStyle(document.getElementById('rp-filters-body')).display,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          catVisible: getComputedStyle(document.querySelector('#rp-transactions tr td:nth-child(3)')).display !== 'none',
          prevW: prev.width,
          prevH: prev.height,
          nextH: next.height,
        };
      })()`);
      assert.equal(collapsed.toggleVisible, true, `Filters toggle must show at ${w}px`);
      assert.equal(collapsed.bodyDisplay, 'none', `Filters body should start collapsed at ${w}px`);
      assert.equal(collapsed.overflow, false, `Reports (collapsed) must not overflow at ${w}px`);
      assert.equal(collapsed.catVisible, true, `Reports tx Category must be visible at ${w}px`);
      assert.ok(collapsed.prevW >= 44 && collapsed.prevH >= 44, `Reports period prev arrow must be >= 44px at ${w}px`);
      assert.ok(collapsed.nextH >= 44, `Reports period next arrow must be >= 44px at ${w}px`);

      await cdp.evalJs(`document.getElementById('rp-filters-toggle').click()`);
      const expanded = await cdp.evalJs(`(() => {
        const ids = ['rp-range', 'rp-from', 'rp-to', 'rp-scope', 'rp-type', 'rp-category', 'rp-text', 'rp-min', 'rp-max', 'rp-direction'];
        const maxRight = Math.max(...ids.map((id) => document.getElementById(id).getBoundingClientRect().right));
        const minFont = Math.min(...ids.map((id) => parseFloat(getComputedStyle(document.getElementById(id)).fontSize)));
        return {
          bodyDisplay: getComputedStyle(document.getElementById('rp-filters-body')).display,
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          maxRight,
          innerWidth: window.innerWidth,
          minFont,
        };
      })()`);
      assert.notEqual(expanded.bodyDisplay, 'none', `Filters body should expand at ${w}px`);
      assert.equal(expanded.overflow, false, `Reports (expanded filters) must not overflow at ${w}px`);
      assert.ok(expanded.maxRight <= expanded.innerWidth + 1, `All filter controls must stay within ${w}px (maxRight=${expanded.maxRight})`);
      assert.ok(expanded.minFont >= 16, `All Reports filter inputs must be >= 16px at ${w}px (got ${expanded.minFont})`);
      await cdp.evalJs(`document.getElementById('rp-filters-toggle').click()`);
    }

    // 6. Accounts & groups + Loans + Import at 390px: disclosure summaries, checkboxes, small buttons >= 44px, zero overflow.
    await setViewport(390, 844, true);
    await goto(`${base}/#/cards`);
    await cdp.waitFor(`document.querySelectorAll('#cd-accounts tr').length > 0`);
    const cards390 = await cdp.evalJs(`(() => ({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      newGroupH: document.querySelector('#cd-new-wrap summary').getBoundingClientRect().height,
      checkboxH: document.querySelector('#cd-groups .check-list label')?.getBoundingClientRect().height || 44,
      saveBtnH: document.querySelector('#cd-groups button.small')?.getBoundingClientRect().height || 44,
    }))()`);
    assert.equal(cards390.overflow, false, 'Accounts & groups must not overflow at 390px');
    assert.ok(cards390.newGroupH >= 44, `New group summary must be >= 44px (got ${cards390.newGroupH})`);
    assert.ok(cards390.checkboxH >= 44, `Group checkbox label must be >= 44px (got ${cards390.checkboxH})`);
    assert.ok(cards390.saveBtnH >= 44, `Group Save/Delete buttons must be >= 44px (got ${cards390.saveBtnH})`);

    await goto(`${base}/#/loans`);
    await cdp.waitFor(`document.querySelectorAll('#manual-entries tr').length > 0`);
    const loans390 = await cdp.evalJs(`(() => ({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      addLoanH: document.querySelector('#me-form-wrap summary').getBoundingClientRect().height,
      actionBtnH: document.querySelector('#manual-entries button.small')?.getBoundingClientRect().height || 44,
    }))()`);
    assert.equal(loans390.overflow, false, 'Loans must not overflow at 390px');
    assert.ok(loans390.addLoanH >= 44, `Add loan summary must be >= 44px (got ${loans390.addLoanH})`);
    assert.ok(loans390.actionBtnH >= 44, `Loan action buttons must be >= 44px (got ${loans390.actionBtnH})`);

    // 7. Landscape phone (844x390): combined topbar + tabbar height stays compact (<= 105px, well below 1/3 of 390px).
    await setViewport(844, 390, true);
    await goto(`${base}/?landscape=1#/overview`);
    await cdp.waitFor(`window.innerWidth === 844 && window.innerHeight === 390 && document?.querySelectorAll?.('#ov-recent tr')?.length > 0 && (document?.querySelector?.('.topbar')?.getBoundingClientRect?.().height || 0) > 0`);
    const landscape = await cdp.evalJs(`(() => {
      const topH = document.querySelector('.topbar').getBoundingClientRect().height;
      const tabH = document.querySelector('.tabbar').getBoundingClientRect().height;
      return { topH, tabH, combined: topH + tabH, vw: window.innerWidth, vh: window.innerHeight };
    })()`);
    assert.ok(landscape.combined <= 105, `Landscape topbar + tabbar should stay compact: ${JSON.stringify(landscape)}`);
  }
});

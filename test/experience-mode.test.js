import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import {
  DEFAULT_EXPERIENCE_MODE,
  EXPERIENCE_MODE_KEY,
  ExperienceModeError,
  getExperienceMode,
  normalizeExperienceMode,
  setExperienceMode,
  validateExperienceMode,
} from '../src/services/experienceMode.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startTestServer() {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ db, server, url: `http://127.0.0.1:${port}` });
    });
  });
}

test('experienceMode unit: defaults, normalization, validation, and DB persistence', () => {
  assert.equal(DEFAULT_EXPERIENCE_MODE, 'simple');
  assert.equal(EXPERIENCE_MODE_KEY, 'experience-mode');

  assert.deepEqual(normalizeExperienceMode(null), { mode: 'simple' });
  assert.deepEqual(normalizeExperienceMode(undefined), { mode: 'simple' });
  assert.deepEqual(normalizeExperienceMode({ mode: 'bogus' }), { mode: 'simple' });
  assert.deepEqual(normalizeExperienceMode('advanced'), { mode: 'advanced' });
  assert.deepEqual(normalizeExperienceMode({ mode: 'advanced' }), { mode: 'advanced' });

  assert.deepEqual(validateExperienceMode({ mode: 'simple' }), { mode: 'simple' });
  assert.deepEqual(validateExperienceMode({ mode: 'advanced' }), { mode: 'advanced' });

  for (const bad of [null, undefined, 'advanced', [], {}, { mode: 'expert' }, { mode: 'SIMPLE' }, { mode: 123 }]) {
    assert.throws(() => validateExperienceMode(bad), ExperienceModeError);
  }

  const db = openDatabase(':memory:');
  assert.deepEqual(getExperienceMode(db), { mode: 'simple' });
  assert.deepEqual(setExperienceMode(db, { mode: 'advanced' }), { mode: 'advanced' });
  assert.deepEqual(getExperienceMode(db), { mode: 'advanced' });
  assert.deepEqual(setExperienceMode(db, { mode: 'simple' }), { mode: 'simple' });
  assert.deepEqual(getExperienceMode(db), { mode: 'simple' });
  db.close();
});

test('experienceMode API: persists via /api/ui-settings/experience-mode', async () => {
  const { db, server, url } = await startTestServer();
  try {
    let res = await fetch(`${url}/api/ui-settings/experience-mode`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { value: null });

    res = await fetch(`${url}/api/ui-settings/experience-mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { mode: 'advanced' } }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { value: { mode: 'advanced' } });
    assert.deepEqual(getExperienceMode(db), { mode: 'advanced' });

    res = await fetch(`${url}/api/ui-settings/experience-mode`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { value: { mode: 'advanced' } });
  } finally {
    server.close();
    db.close();
  }
});

test('experienceMode browser: desktop & mobile toggles, persistence, deep links, separate layouts, and keyboard', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const { db, server, url } = await startTestServer();
  let cdp;
  try {
    // Seed distinct overview layouts for Simple and Advanced modes.
    await fetch(`${url}/api/ui-settings/overview-layout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: { widgets: [{ id: 'balance', size: 'full' }, { id: 'insights', size: 'full' }] },
      }),
    });
    await fetch(`${url}/api/ui-settings/overview-layout-advanced`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: { widgets: [{ id: 'insights', size: 'third' }, { id: 'balance', size: 'two-thirds' }] },
      }),
    });

    cdp = await createCdpClient(chromePath, { signal: t.signal });

    // 1. Desktop (1280x800)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${url}/#/overview` });
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'simple' && typeof document.querySelector('.side-foot [data-mode-set="simple"]')?.onclick === 'function' && typeof document.querySelector('.side-foot [data-mode-set="advanced"]')?.onclick === 'function'`);
    await cdp.waitFor(`document.querySelector('#ov-grid > [data-widget="balance"]')?.dataset.size === 'full'`);

    const initialDesktop = await cdp.evalJs(`(() => {
      window.__noReloadMarker = 'alive';
      const vis = (sel) => getComputedStyle(document.querySelector(sel)).display !== 'none';
      return {
        mode: document.documentElement.dataset.experienceMode,
        simplePressed: document.querySelector('.side-foot [data-mode-set="simple"]').getAttribute('aria-pressed'),
        advPressed: document.querySelector('.side-foot [data-mode-set="advanced"]').getAttribute('aria-pressed'),
        interestVisible: vis('#nav a[data-view="interest"]'),
        loansVisible: vis('#nav a[data-view="loans"]'),
        importVisible: vis('#nav a[data-view="import"]'),
        overviewVisible: vis('#nav a[data-view="overview"]'),
        reportsVisible: vis('#nav a[data-view="reports"]'),
        firstWidget: document.querySelector('#ov-grid > .widget')?.dataset.widget,
        balanceSize: document.querySelector('#ov-grid > [data-widget="balance"]')?.dataset.size,
      };
    })()`);

    assert.equal(initialDesktop.mode, 'simple');
    assert.equal(initialDesktop.simplePressed, 'true');
    assert.equal(initialDesktop.advPressed, 'false');
    assert.equal(initialDesktop.interestVisible, false);
    assert.equal(initialDesktop.loansVisible, false);
    assert.equal(initialDesktop.importVisible, true, 'Import is part of getting started, so Simple view shows it');
    assert.equal(initialDesktop.overviewVisible, true);
    assert.equal(initialDesktop.reportsVisible, true);
    assert.equal(initialDesktop.firstWidget, 'balance');
    assert.equal(initialDesktop.balanceSize, 'full');

    // Deep links still work in Simple mode (#/interest and #/reports).
    await cdp.evalJs(`location.hash = '#/interest'`);
    await cdp.waitFor(`!document.querySelector('.view[data-view="interest"]').hidden`);
    await cdp.evalJs(`location.hash = '#/reports'`);
    await cdp.waitFor(`!document.querySelector('.view[data-view="reports"]').hidden`);
    assert.equal(
      await cdp.evalJs(`getComputedStyle(document.getElementById('rp-csv')).display`),
      'none'
    );
    assert.notEqual(
      await cdp.evalJs(`getComputedStyle(document.querySelector('.view[data-view="reports"] .filters')).display`),
      'none'
    );
    await cdp.evalJs(`location.hash = '#/overview'`);
    await cdp.waitFor(`!document.querySelector('.view[data-view="overview"]').hidden`);

    // Toggle Simple -> Advanced via sidebar button (no page reload).
    await cdp.evalJs(`document.querySelector('.side-foot [data-mode-set="advanced"]').click()`);
    await cdp.waitFor(`document.documentElement.dataset.experienceMode === 'advanced' && document.querySelector('#ov-grid > .widget')?.dataset.widget === 'insights'`);

    const switchedDesktop = await cdp.evalJs(`(() => {
      const vis = (sel) => getComputedStyle(document.querySelector(sel)).display !== 'none';
      return {
        marker: window.__noReloadMarker,
        mode: document.documentElement.dataset.experienceMode,
        advPressed: document.querySelector('.side-foot [data-mode-set="advanced"]').getAttribute('aria-pressed'),
        interestVisible: vis('#nav a[data-view="interest"]'),
        loansVisible: vis('#nav a[data-view="loans"]'),
        importVisible: vis('#nav a[data-view="import"]'),
        firstWidget: document.querySelector('#ov-grid > .widget')?.dataset.widget,
        balanceSize: document.querySelector('#ov-grid > [data-widget="balance"]')?.dataset.size,
      };
    })()`);

    assert.equal(switchedDesktop.marker, 'alive', 'Mode toggle must not reload the page');
    assert.equal(switchedDesktop.mode, 'advanced');
    assert.equal(switchedDesktop.advPressed, 'true');
    assert.equal(switchedDesktop.interestVisible, true);
    assert.equal(switchedDesktop.loansVisible, true);
    assert.equal(switchedDesktop.importVisible, true);
    assert.equal(switchedDesktop.firstWidget, 'insights');
    assert.equal(switchedDesktop.balanceSize, 'two-thirds');

    // Persistence across reload.
    await cdp.waitFor(`fetch('/api/ui-settings/experience-mode').then(r => r.json()).then(d => d.value?.mode === 'advanced')`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'advanced' && document.querySelector('#ov-grid > .widget')?.dataset.widget === 'insights'`);

    // Keyboard shortcut Shift+E toggles back to Simple without reload.
    await cdp.evalJs(`window.__shortcutMarker = 'kept'; document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'E', shiftKey: true, bubbles: true }))`);
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'simple' && document.querySelector('#ov-grid > .widget')?.dataset.widget === 'balance'`);
    assert.equal(await cdp.evalJs(`window.__shortcutMarker`), 'kept');

    // Arrow key navigation inside .mode-switch toggles to Advanced.
    await cdp.evalJs(`(() => {
      const btn = document.querySelector('.side-foot [data-mode-set="simple"]');
      btn.focus();
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    })()`);
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'advanced'`);

    // Jump palette includes Switch to Simple / Advanced view commands.
    await cdp.evalJs(`openPalette()`);
    await cdp.waitFor(`document.getElementById('palette').open`);
    const paletteText = await cdp.evalJs(`document.getElementById('palette-list').textContent`);
    assert.match(paletteText, /Switch to Simple view/);
    assert.match(paletteText, /Switch to Advanced view/);
    await cdp.evalJs(`(() => {
      const input = document.getElementById('palette-q');
      input.value = 'Switch to Simple view';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.pressKey('Enter', 'Enter', 13);
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'simple'`);
    await cdp.waitFor(`fetch('/api/ui-settings/experience-mode').then(r => r.json()).then(d => d.value?.mode === 'simple')`);

    // 2. Mobile (390x844) & narrow phone (320x700)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'simple' && Boolean(document.querySelector('.tabbar [data-more]')) && typeof document.querySelector('#more-sheet [data-mode-set="advanced"]')?.onclick === 'function' && typeof document.querySelector('#more-sheet [data-mode-set="simple"]')?.onclick === 'function'`);

    const mobileSimple = await cdp.evalJs(`(() => ({
      interestTabDisplay: getComputedStyle(document.querySelector('.tabbar a[data-view="interest"]')).display,
      overflow390: document.documentElement.scrollWidth > window.innerWidth + 1,
    }))()`);
    assert.equal(mobileSimple.interestTabDisplay, 'none');
    assert.equal(mobileSimple.overflow390, false);

    // Open More sheet, verify >=44px touch target, toggle to Advanced.
    await cdp.evalJs(`document.getElementById('more-sheet').showPopover()`);
    await cdp.waitFor(`document.getElementById('more-sheet').matches(':popover-open')`);
    const touchTargetHeight = await cdp.evalJs(`document.querySelector('#more-sheet [data-mode-set="advanced"]').getBoundingClientRect().height`);
    // Browsers can report 44px as 43.99994, so allow a hundredth of a pixel.
    assert.ok(touchTargetHeight >= 43.99, `Expected >=44px touch target in More sheet, got ${touchTargetHeight}`);

    await cdp.evalJs(`document.querySelector('#more-sheet [data-mode-set="advanced"]').click()`);
    await cdp.waitFor(`document?.documentElement?.dataset?.experienceMode === 'advanced'`);
    assert.notEqual(
      await cdp.evalJs(`getComputedStyle(document.querySelector('.tabbar a[data-view="interest"]')).display`),
      'none'
    );

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 320,
      height: 700,
      deviceScaleFactor: 2,
      mobile: true,
    });
    const overflow320 = await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    assert.equal(overflow320, false, 'No horizontal overflow at 320px width');
  } finally {
    await cdp?.close();
    server.close();
    db.close();
  }
});

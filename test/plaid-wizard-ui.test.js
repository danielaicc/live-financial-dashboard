import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { createFakePlaid, createFakePlaidAccount } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function mkTmpDir(prefix = 'pfd-wizard-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function focusElement(cdp, selector) {
  await cdp.evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Missing ' + ${JSON.stringify(selector)}); el.focus(); })()`);
  await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
}

/** Plaid's steps start folded under SimpleFIN's (issue #25): open them the way a person does. */
async function unfoldPlaid(cdp) {
  await cdp.waitFor(`document.querySelector('#plaid-wizard-fold summary').hidden === false`);
  await cdp.evalJs(`document.querySelector('#plaid-wizard-fold summary').click()`);
  await cdp.waitFor(`document.querySelector('#plaid-wizard').getClientRects().length > 0`);
}

async function clearAndType(cdp, selector, text) {
  await focusElement(cdp, selector);
  await cdp.evalJs(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  if (text) await cdp.typeText(text);
  const after = await cdp.evalJs(`({
    value: document.querySelector(${JSON.stringify(selector)})?.value ?? null,
    activeId: document.activeElement?.id || null,
    activeTag: document.activeElement?.tagName || null,
  })`);
  if (after.value !== text) {
    throw new Error(`clearAndType(${selector}) expected ${JSON.stringify(text)} but got ${JSON.stringify(after.value)} (active=${after.activeTag}#${after.activeId})`);
  }
}

async function openDisclosureByKey(cdp, detailsSelector, innerSelector) {
  const isOpen = await cdp.evalJs(`Boolean(document.querySelector(${JSON.stringify(detailsSelector)})?.open)`);
  if (!isOpen) {
    await focusElement(cdp, `${detailsSelector} > summary`);
    await cdp.pressKey('Enter', 'Enter', 13);
  }
  await cdp.waitFor(
    `(() => { const d = document.querySelector(${JSON.stringify(detailsSelector)}); const el = document.querySelector(${JSON.stringify(innerSelector)}); return Boolean(d?.open && el && el.offsetParent !== null); })()`
  );
}

test('PR-07 (Browser): 7-step Plaid setup wizard keyboard flow, focus preservation, draft client_id, pre-response secret clearing, Step 6 help, Step 7 gates, and Link toast help', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-wizard-7890abcd',
    sandboxSecret: 'sb-secret-wizard-111111111111',
    productionSecret: 'pr-secret-wizard-222222222222',
  });

  // Gate that lets us verify BOTH Sandbox and Production secret fields empty BEFORE the server replies.
  let holdNextCreateLink = false;
  let createLinkEnteredResolve = null;
  let releaseCreateLink = null;
  const wrappedFactory = (cfg) => {
    const inner = fakeAcct.factory(cfg);
    const origCreate = inner.createLinkToken.bind(inner);
    inner.createLinkToken = async (opts) => {
      if (holdNextCreateLink) {
        holdNextCreateLink = false;
        createLinkEnteredResolve?.();
        await new Promise((r) => {
          releaseCreateLink = r;
        });
      }
      return origCreate(opts);
    };
    return inner;
  };

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: wrappedFactory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  let cdp = null;
  t.after(async () => {
    releaseCreateLink?.();
    await cdp?.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-cdp-', signal: t.signal });

  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(
    `(() => { const w = document.getElementById('plaid-wizard'); return Boolean(w && document.getElementById('wiz-sb-secret')); })()`
  );

  // Verify no .env text, initial states, and Sandbox secret input attributes (type=password, autocomplete=off).
  const initialCheck = await cdp.evalJs(`({
    pageText: document.querySelector('.view[data-view="settings"]').textContent,
    linkBtnHidden: document.getElementById('link-btn').hidden,
    step3State: document.querySelector('.wizard-step[data-step="3"]')?.dataset.state,
    step4State: document.querySelector('.wizard-step[data-step="4"]')?.dataset.state,
    step6State: document.querySelector('.wizard-step[data-step="6"]')?.dataset.state,
    step7State: document.querySelector('.wizard-step[data-step="7"]')?.dataset.state,
    sbSecretType: document.getElementById('wiz-sb-secret').getAttribute('type'),
    sbSecretAuto: document.getElementById('wiz-sb-secret').getAttribute('autocomplete'),
  })`);
  assert.doesNotMatch(initialCheck.pageText, /\.env/i, 'settings page must not tell users to edit .env to link banks');
  assert.equal(initialCheck.linkBtnHidden, true, 'Add account must be hidden until real banks are turned on');
  assert.equal(initialCheck.step3State, 'current');
  assert.equal(initialCheck.step4State, 'locked');
  assert.equal(initialCheck.step6State, 'locked');
  assert.equal(initialCheck.step7State, 'locked');
  assert.equal(initialCheck.sbSecretType, 'password', 'Sandbox secret field must be type="password"');
  assert.equal(initialCheck.sbSecretAuto, 'off', 'Sandbox secret field must have autocomplete="off"');

  await unfoldPlaid(cdp);
  // 0. Blank/spaces-only client_id guard: shows "client_id is required" immediately, focuses #wiz-sb-client-id, and calls nothing on Plaid.
  const callsBeforeBlank = fakeAcct.state.calls.length;
  await clearAndType(cdp, '#wiz-sb-client-id', '   ');
  await clearAndType(cdp, '#wiz-sb-secret', fakeAcct.account.sandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(
    `(() => { const h = document.getElementById('wiz-sb-help'); return Boolean(h && h.textContent.includes('client_id is required')); })()`
  );
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-sb-client-id');
  assert.equal(fakeAcct.state.calls.length, callsBeforeBlank, 'spaces-only client_id must be caught client-side before calling Plaid');

  // 1. Type client_id + Production secret into Step 3 (Sandbox) via real CDP keyboard input.
  // Hold the server check so we prove the secret input empties BEFORE the response returns!
  holdNextCreateLink = true;
  const sbEntered = new Promise((r) => {
    createLinkEnteredResolve = r;
  });
  await clearAndType(cdp, '#wiz-sb-client-id', fakeAcct.account.clientId);
  await clearAndType(cdp, '#wiz-sb-secret', fakeAcct.account.productionSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await sbEntered;
  const sbValInFlight = await cdp.evalJs(`document.getElementById('wiz-sb-secret')?.value ?? 'MISSING'`);
  assert.equal(sbValInFlight, '', 'Sandbox secret input must empty itself BEFORE the server responds');
  releaseCreateLink();
  releaseCreateLink = null;

  await cdp.waitFor(
    `(() => { const h = document.getElementById('wiz-sb-help'); return Boolean(h && h.textContent.includes('Production secret')); })()`
  );
  const wrongEnvState = await cdp.evalJs(`({
    helpText: document.getElementById('wiz-sb-help')?.textContent || '',
    secretVal: document.getElementById('wiz-sb-secret')?.value ?? null,
    clientIdVal: document.getElementById('wiz-sb-client-id')?.value ?? '',
    activeId: document.activeElement?.id || null,
  })`);
  assert.match(wrongEnvState.helpText, /That is your Production secret/i);
  assert.equal(wrongEnvState.secretVal, '');
  assert.equal(wrongEnvState.clientIdVal, fakeAcct.account.clientId, 'failed check must keep client_id filled');
  assert.equal(wrongEnvState.activeId, 'wiz-sb-help', 'focus must move to the help box after a failed check, not body');

  // 2. Client_id is already preserved! Just type the valid Sandbox secret and press Enter -> checklist passes!
  await clearAndType(cdp, '#wiz-sb-secret', fakeAcct.account.sandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-saved'))`);

  const sbSavedState = await cdp.evalJs(`({
    savedText: document.getElementById('wiz-sb-saved')?.textContent || '',
    activeId: document.activeElement?.id || null,
    checks: Array.from(document.querySelectorAll('.wizard-step[data-step="3"] .wizard-check')).map((li) => ({
      ok: li.classList.contains('ok'),
      text: li.textContent,
    })),
    step3State: document.querySelector('.wizard-step[data-step="3"]')?.dataset.state,
    step4State: document.querySelector('.wizard-step[data-step="4"]')?.dataset.state,
    step6State: document.querySelector('.wizard-step[data-step="6"]')?.dataset.state,
    sbClientRequired: document.getElementById('wiz-sb-client-id')?.required,
    sbClientPlaceholder: document.getElementById('wiz-sb-client-id')?.placeholder || '',
    prSecretType: document.getElementById('wiz-pr-secret')?.getAttribute('type'),
    prSecretAuto: document.getElementById('wiz-pr-secret')?.getAttribute('autocomplete'),
  })`);
  assert.match(sbSavedState.savedText, /Saved/i);
  assert.match(sbSavedState.savedText, /abcd/);
  assert.equal(sbSavedState.activeId, 'wiz-sb-saved', 'focus must move to the saved confirmation, not body');
  assert.equal(sbSavedState.checks.length, 6);
  assert.ok(sbSavedState.checks.every((c) => c.ok), 'all 6 self-test checklist items must pass');
  assert.equal(sbSavedState.step3State, 'done');
  assert.equal(sbSavedState.step4State, 'optional');
  assert.equal(sbSavedState.step6State, 'current');
  assert.equal(sbSavedState.sbClientRequired, true, 'Replace Sandbox client_id must be clearly required');
  assert.match(sbSavedState.sbClientPlaceholder, /required/i);
  assert.equal(sbSavedState.prSecretType, 'password', 'Production secret field must be type="password"');
  assert.equal(sbSavedState.prSecretAuto, 'off', 'Production secret field must have autocomplete="off"');

  // 3. Step 4: Switch to Practice mode via keyboard -> banner appears -> exit back to real data!
  await focusElement(cdp, '#wiz-try-practice');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(!document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-exit-practice'))`);
  const practiceState = await cdp.evalJs(`({
    bannerText: document.getElementById('practice-banner').textContent,
    backHidden: document.getElementById('practice-back-btn').hidden,
    badge: document.getElementById('env-badge').textContent,
  })`);
  assert.match(practiceState.bannerText, /Practice mode:.*pretend banks, nothing here is real/i);
  assert.match(practiceState.bannerText, /user_good/);
  assert.match(practiceState.bannerText, /pass_good/);
  assert.equal(practiceState.backHidden, false);
  assert.equal(practiceState.badge, 'Practice mode');

  await focusElement(cdp, '#practice-back-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-try-practice'))`);
  assert.equal(
    await cdp.evalJs(`document.activeElement?.id || null`),
    'wiz-try-practice',
    'Back to my real data in the banner must move focus to a staying wizard button, not body'
  );

  // 4. Step 5: collapsed "I am on a paid plan" section exists with all 5 steps.
  const paidSummary = await cdp.evalJs(`({
    open: document.getElementById('wiz-paid-details').open,
    items: document.querySelectorAll('#wiz-paid-details li').length,
  })`);
  assert.equal(paidSummary.open, false);
  assert.equal(paidSummary.items, 5);

  // 5a. Step 6: Open optional different client_id via keyboard, type draft client_id + Sandbox secret (wrong env!) ->
  // Step 6 help box appears, secret clears BEFORE server response, AND draft Production client_id is kept!
  await openDisclosureByKey(cdp, '#wiz-pr-form details', '#wiz-pr-client-id');
  await clearAndType(cdp, '#wiz-pr-client-id', fakeAcct.account.clientId);
  holdNextCreateLink = true;
  const prWrongEntered = new Promise((r) => {
    createLinkEnteredResolve = r;
  });
  await clearAndType(cdp, '#wiz-pr-secret', fakeAcct.account.sandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await prWrongEntered;
  const prValInFlight = await cdp.evalJs(`document.getElementById('wiz-pr-secret')?.value ?? 'MISSING'`);
  assert.equal(prValInFlight, '', 'Production secret input must empty itself BEFORE the server responds');
  releaseCreateLink();
  releaseCreateLink = null;

  await cdp.waitFor(
    `(() => { const h = document.getElementById('wiz-pr-help'); return Boolean(h && h.textContent.includes('Sandbox secret')); })()`
  );
  const prWrongState = await cdp.evalJs(`({
    helpText: document.getElementById('wiz-pr-help')?.textContent || '',
    prClientIdVal: document.getElementById('wiz-pr-client-id')?.value ?? '',
    activeId: document.activeElement?.id || null,
  })`);
  assert.match(prWrongState.helpText, /Sandbox secret/i);
  assert.equal(prWrongState.prClientIdVal, fakeAcct.account.clientId, 'failed Production check must preserve typed different client_id');
  assert.equal(prWrongState.activeId, 'wiz-pr-help', 'focus must move to Step 6 help box after a failed check');

  // 5b. Step 6: Clear draft different client_id and paste valid Production secret -> verified, Step 7 becomes current!
  await clearAndType(cdp, '#wiz-pr-client-id', '');
  await clearAndType(cdp, '#wiz-pr-secret', fakeAcct.account.productionSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-pr-saved'))`);
  const prSavedState = await cdp.evalJs(`({
    step6State: document.querySelector('.wizard-step[data-step="6"]')?.dataset.state,
    step7State: document.querySelector('.wizard-step[data-step="7"]')?.dataset.state,
    activeId: document.activeElement?.id || null,
    goLiveDisabled: document.getElementById('wiz-go-live-btn')?.disabled,
  })`);
  assert.equal(prSavedState.step6State, 'done');
  assert.equal(prSavedState.step7State, 'current');
  assert.equal(prSavedState.activeId, 'wiz-pr-saved');
  assert.equal(prSavedState.goLiveDisabled, true);

  // 6. Step 7 keyboard focus + individual gate checks!
  // 6a. Arrow Down on Trial radio -> switches to Paid AND keeps focus on #wiz-plan-paid (NOT body!).
  await focusElement(cdp, '#wiz-plan-trial');
  await cdp.pressKey('ArrowDown', 'ArrowDown', 40);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-plan-paid')?.checked)`);
  const afterArrowDown = await cdp.evalJs(`({
    activeId: document.activeElement?.id || null,
    paidChecked: document.getElementById('wiz-plan-paid')?.checked,
    goLiveDisabled: document.getElementById('wiz-go-live-btn')?.disabled,
  })`);
  assert.equal(afterArrowDown.paidChecked, true);
  assert.equal(afterArrowDown.activeId, 'wiz-plan-paid', 'focus must stay on Paid radio after ArrowDown');
  assert.equal(afterArrowDown.goLiveDisabled, true, 'Paid plan still requires backup choice before go-live');

  // Arrow Up back to Trial -> keeps focus on #wiz-plan-trial!
  await cdp.pressKey('ArrowUp', 'ArrowUp', 38);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-plan-trial')?.checked)`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-plan-trial');

  // 6b. Gate test 1: Trial tick checked WITHOUT backup choice -> Turn on real banks MUST stay disabled!
  await focusElement(cdp, '#wiz-ack-limit');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-ack-limit')?.checked)`);
  assert.equal(
    await cdp.evalJs(`document.getElementById('wiz-go-live-btn').disabled`),
    true,
    'Turn on real banks must stay disabled without a backup choice even when Trial tick is checked'
  );
  // Untick Trial ack before testing backup-only gate!
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`!document.getElementById('wiz-ack-limit')?.checked`);

  // 6c. Gate test 2: Skip backup via keyboard -> focus stays on #wiz-skip-backup-btn AND go-live stays disabled without Trial tick!
  await focusElement(cdp, '#wiz-skip-backup-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('wiz-backup-status')?.textContent || '').includes('skipped')`);
  const afterSkip = await cdp.evalJs(`({
    activeId: document.activeElement?.id || null,
    goLiveDisabled: document.getElementById('wiz-go-live-btn')?.disabled,
  })`);
  assert.equal(afterSkip.activeId, 'wiz-skip-backup-btn', 'focus must stay on Skip backup button after redraw');
  assert.equal(afterSkip.goLiveDisabled, true, 'Turn on real banks must stay disabled without Trial tick even when backup is chosen');

  // 6d. Make a backup now via keyboard -> focus stays on #wiz-backup-btn AND a real .db backup file is written on disk!
  await focusElement(cdp, '#wiz-backup-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('wiz-backup-status')?.textContent || '').includes('.db')`);
  const backupStatusText = await cdp.evalJs(`document.getElementById('wiz-backup-status').textContent`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-backup-btn', 'focus must stay on Make a backup button');
  const backupDir = path.join(dir, 'backups');
  const backupFiles = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')) : [];
  assert.ok(backupFiles.length >= 1, 'Make a backup now must actually create a backup .db file on disk via POST /api/backups');
  assert.ok(
    backupFiles.some((f) => backupStatusText.includes(f)),
    `backup status (${backupStatusText}) must reference the real backup file on disk (${backupFiles.join(', ')})`
  );

  // 6e. Now tick Trial ack -> Turn on real banks enables -> press Enter -> real banks active!
  await focusElement(cdp, '#wiz-ack-limit');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`!document.getElementById('wiz-go-live-btn').disabled`);
  await focusElement(cdp, '#wiz-go-live-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('link-btn').hidden && !document.getElementById('plaid-usage').hidden`);

  const liveState = await cdp.evalJs(`({
    usageText: document.getElementById('plaid-usage').textContent,
    usageHref: document.querySelector('#plaid-usage a')?.href || '',
    badge: document.getElementById('env-badge').textContent,
    linkBtnVisible: !document.getElementById('link-btn').hidden,
    activeId: document.activeElement?.id || null,
  })`);
  assert.match(liveState.usageText, /This dashboard has used 0 of 10/);
  assert.match(liveState.usageText, /Plaid.*own count/i);
  assert.match(liveState.usageText, /it can be higher if you linked banks from another app or an earlier copy of this one/i);
  assert.equal(liveState.usageHref, 'https://dashboard.plaid.com/overview');
  assert.equal(liveState.badge, 'Real accounts');
  assert.equal(liveState.linkBtnVisible, true);
  assert.equal(liveState.activeId, 'wiz-done-heading');

  // 6f. Done-bar Try practice mode / Back to my real data / banner Back buttons MUST all preserve keyboard focus!
  await focusElement(cdp, '#wiz-done-try-practice');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(!document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-done-exit-practice'))`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-done-exit-practice', 'done-bar Try practice mode must keep focus');

  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-done-try-practice'))`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-done-try-practice', 'done-bar Back to my real data must keep focus');

  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(!document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-done-exit-practice'))`);
  await focusElement(cdp, '#practice-back-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-done-try-practice'))`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-done-try-practice', 'banner Back to my real data from done-bar must move focus to #wiz-done-try-practice');

  // 6g. Banner Back to my real data from ANOTHER page (Overview, at 800px narrow viewport where sidebar nav is hidden):
  // focus MUST land on Overview's visible h1 (NOT body!).
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(!document.getElementById('practice-banner')?.hidden && document.getElementById('wiz-done-exit-practice'))`);
  await cdp.evalJs(`location.hash = '#/overview'`);
  await cdp.waitFor(`Boolean(document.querySelector('.view[data-view="overview"]:not([hidden]) h1'))`);
  await focusElement(cdp, '#practice-back-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('practice-banner')?.hidden && !document.getElementById('practice-back-btn')?.disabled)`);
  const offSettingsFocus = await cdp.evalJs(`({
    isBody: document.activeElement === document.body,
    tag: document.activeElement?.tagName || null,
    inOverview: Boolean(document.querySelector('.view[data-view="overview"]:not([hidden])')?.contains(document.activeElement)),
  })`);
  assert.equal(offSettingsFocus.isBody, false, 'banner Back to my real data on another page must not drop focus to body on narrow screens');
  assert.equal(offSettingsFocus.tag, 'H1');
  assert.equal(offSettingsFocus.inOverview, true);

  // Return to Settings for Steps 7a and 7b.
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(`Boolean(document.querySelector('.view[data-view="settings"]:not([hidden])') && !document.getElementById('link-btn').hidden)`);

  // 7a. Add account -> reaches Plaid Link window with real token, no restart!
  await cdp.evalJs(`(() => {
    window.__openedToken = null;
    window.Plaid = {
      create(opts) {
        return { open() { window.__openedToken = opts.token; } };
      },
    };
  })()`);
  await focusElement(cdp, '#link-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open)`);
  await focusElement(cdp, '#link-go-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`typeof window.__openedToken === 'string' && window.__openedToken.startsWith('link-')`);

  // Expire 7a's pending session so 7b calls Plaid createLinkToken fresh and hits TRIAL_CONNECTION_LIMIT.
  runtime.current.db.prepare(`UPDATE link_sessions SET status = 'expired'`).run();

  // 7b. Click Add account when Trial limit reached -> toast shows plain-language help title + action!
  fakeAcct.state.trialLimitReached = true;
  await focusElement(cdp, '#link-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open)`);
  await focusElement(cdp, '#link-go-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Trial plan')`);
  const toastText = await cdp.evalJs(`document.getElementById('toasts').textContent`);
  assert.match(toastText, /used all the bank connections on Plaid's Trial plan/i);
  assert.match(toastText, /Import bank files/i);
});

test('PR-07 (Browser, D9 step-up + different account): wrong password stays open, cancel does not save, right password saves without retyping, remove triggers step-up, and 409 REPLACE confirms account switch', { timeout: 45_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-wiz-stepup-');
  let clockMs = Date.UTC(2026, 11, 4, 14, 0, 0);
  const password = 'remote-wizard-password-1234';
  const rotatedSandboxSecret = 'sb-secret-rotated-999999999999';
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-stepup-1234abcd',
    sandboxSecret: 'sb-secret-initial-111111111111',
    productionSecret: 'pr-secret-stepup-222222222222',
  });
  fakeAcct.addAccount({
    clientId: 'client-other-acct-5678',
    sandboxSecret: 'sb-secret-other-555555555555',
    productionSecret: 'pr-secret-other-666666666666',
  });

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      WEB_PUBLIC_URL: 'https://dash.example.com',
      APP_PASSWORD: password,
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now: () => clockMs,
    plaidFactory: (cfg) => {
      if (cfg.clientId === fakeAcct.account.clientId && cfg.secret === rotatedSandboxSecret && cfg.env === 'sandbox') {
        return fakeAcct.factory({ ...cfg, secret: fakeAcct.account.sandboxSecret });
      }
      return fakeAcct.factory(cfg);
    },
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

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-stepup-cdp-', signal: t.signal });

  runtime.store.update((s) => {
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.secrets.production = fakeAcct.account.productionSecret;
    s.plaid.verifiedAt.sandbox = '2026-12-04T13:00:00Z';
    s.plaid.verifiedAt.production = '2026-12-04T13:05:00Z';
    s.plaid.products.sandbox = { transactions: 'ok', liabilities: 'ok' };
    s.plaid.products.production = { transactions: 'ok', liabilities: 'ok' };
  });

  await runtime.start();
  // Seed a real Production connection belonging to the first Plaid account so switching to client-other-acct-5678 returns 409!
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
       VALUES ('plaid', 'production', 'item-old-acct', 'tok-old-acct', 'Original Bank', 'active')`
    )
    .run();

  const publicBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

  // Sign in via keyboard on login.html and wait for initial app boot to finish before opening Settings.
  await cdp.send('Page.navigate', { url: `${publicBase}/login.html` });
  await cdp.waitFor(`Boolean(document.querySelector('input[type="password"]')) && typeof document.getElementById('login-form')?.onsubmit === 'function'`);
  await clearAndType(cdp, 'input[type="password"]', password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`location.pathname === '/' && Boolean(document.querySelector('.view[data-view="overview"]:not([hidden])'))`);

  // Age session > 15 min so overwriting or removing a key requires step-up.
  clockMs += 20 * 60 * 1000;

  // Navigate to Settings via hash change after initial boot has settled (no full reload race).
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(`Boolean(document.querySelector('#wiz-sb-manage > summary') && document.querySelector('#wiz-sb-manage > summary').offsetParent !== null)`);

  // Open "Replace or remove Sandbox keys" via keyboard Enter on its summary (Rule 13).
  await openDisclosureByKey(cdp, '#wiz-sb-manage', '#wiz-sb-client-id');

  // 0. Check Sandbox-only remove dialog wording (does NOT claim real syncing stops), then cancel!
  await focusElement(cdp, '#wiz-rm-sb');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open)`);
  const rmSbText = await cdp.evalJs(`document.getElementById('ask-text').textContent`);
  assert.match(rmSbText, /real bank connections and automatic syncing keep working/i);
  await focusElement(cdp, '#ask-cancel');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('ask').open && document.activeElement?.id === 'wiz-rm-sb'`);

  // 1. Submit rotated Sandbox secret -> step-up prompt appears -> test WRONG password -> stays open with "Wrong password."
  await clearAndType(cdp, '#wiz-sb-client-id', fakeAcct.account.clientId);
  await clearAndType(cdp, '#wiz-sb-secret', rotatedSandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.getElementById('ask-title').textContent.includes('password'))`);
  assert.equal(await cdp.evalJs(`document.getElementById('wiz-sb-secret')?.value ?? ''`), '');

  await clearAndType(cdp, '#ask-fields input[type="password"]', 'wrong-password-attempt');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('ask-text')?.textContent || '').includes('Wrong password')`);
  assert.equal(await cdp.evalJs(`document.getElementById('ask').open`), true, 'wrong password must keep prompt open');
  assert.equal(runtime.store.read().plaid.secrets.sandbox, fakeAcct.account.sandboxSecret, 'wrong password must NOT save secret');

  // 2. Cancel the step-up prompt -> closes, shows "Not saved", focuses #wiz-sb-help, keeps manage section open, and does NOT save!
  await focusElement(cdp, '#ask-cancel');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('ask').open`);
  await cdp.waitFor(`(document.getElementById('wiz-sb-help')?.textContent || '').includes('Not saved')`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id || null`), 'wiz-sb-help', 'cancelled step-up must focus the Not saved notice');
  assert.equal(await cdp.evalJs(`Boolean(document.getElementById('wiz-sb-manage')?.open)`), true, 'manage section must stay open across redraw');
  assert.equal(runtime.store.read().plaid.secrets.sandbox, fakeAcct.account.sandboxSecret, 'cancelled prompt must NOT save secret');

  // 3. Submit again and enter RIGHT password -> rotated Sandbox secret saves without retyping!
  await openDisclosureByKey(cdp, '#wiz-sb-manage', '#wiz-sb-client-id');
  await clearAndType(cdp, '#wiz-sb-client-id', fakeAcct.account.clientId);
  await clearAndType(cdp, '#wiz-sb-secret', rotatedSandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.getElementById('ask-title').textContent.includes('password'))`);
  await clearAndType(cdp, '#ask-fields input[type="password"]', password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('ask').open`);
  await cdp.waitFor(`document.activeElement?.id === 'wiz-sb-saved'`);
  assert.equal(await cdp.evalJs(`Boolean(document.getElementById('wiz-sb-manage')?.open)`), false, 'Sandbox manage section must close after a successful save');
  assert.equal(runtime.store.read().plaid.secrets.sandbox, rotatedSandboxSecret);

  // 4a. Test "Different Plaid account" (409 KEYS_BELONG_TO_ANOTHER_ACCOUNT): cancel shows accurate notice (NOT password cancelled)!
  await openDisclosureByKey(cdp, '#wiz-pr-manage', '#wiz-pr-secret');
  await openDisclosureByKey(cdp, '#wiz-pr-form details', '#wiz-pr-client-id');
  await clearAndType(cdp, '#wiz-pr-client-id', 'client-other-acct-5678');
  await clearAndType(cdp, '#wiz-pr-secret', 'pr-secret-other-666666666666');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.getElementById('ask-title').textContent.includes('different Plaid account'))`);
  await focusElement(cdp, '#ask-cancel');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('ask').open && (document.getElementById('wiz-pr-help')?.textContent || '').includes('Plaid account was not changed')`);
  const prCancelText = await cdp.evalJs(`document.getElementById('wiz-pr-help').textContent`);
  assert.doesNotMatch(prCancelText, /Password confirmation/i, 'cancelling account switch must not say password confirmation was cancelled');
  assert.equal(runtime.store.read().plaid.clientId, fakeAcct.account.clientId);

  // 4b. Submit again and CONFIRM 409 dialog -> sends confirm: "REPLACE" and switches Plaid account!
  await clearAndType(cdp, '#wiz-pr-secret', 'pr-secret-other-666666666666');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.getElementById('ask-title').textContent.includes('different Plaid account'))`);
  await focusElement(cdp, '#ask-ok');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`document.activeElement?.id === 'wiz-pr-saved'`);
  assert.equal(await cdp.evalJs(`Boolean(document.getElementById('wiz-pr-manage')?.open)`), false, 'Production manage section must close after a successful save');
  assert.equal(runtime.store.read().plaid.clientId, 'client-other-acct-5678', 'confirming 409 REPLACE must switch Plaid account');

  // 5. Age session > 15 min again -> Remove Production secret MUST trigger D9 step-up password prompt!
  clockMs += 20 * 60 * 1000;
  await openDisclosureByKey(cdp, '#wiz-pr-manage', '#wiz-rm-pr');
  await focusElement(cdp, '#wiz-rm-pr');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.getElementById('ask-title').textContent.includes('Remove'))`);
  await focusElement(cdp, '#ask-ok');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.getElementById('ask-title').textContent.includes('password'))`);
  await clearAndType(cdp, '#ask-fields input[type="password"]', password);
  await cdp.pressKey('Enter', 'Enter', 13);
  const deadline3 = Date.now() + 8_000;
  while (Date.now() < deadline3 && runtime.store.read().plaid.secrets.production !== null) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(runtime.store.read().plaid.secrets.production, null, 'removing Production secret after step-up must succeed');
});

test('PR-07 (Browser): connections list inserts server status_text & error_help strictly as text (no DOM elements created), env-managed wizard has 0 inputs, and wizard hides without capability', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dirEnv = mkTmpDir('pfd-wiz-env-');
  const rtEnv = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'env-client-9876',
      PLAID_SECRET: 'env-secret-9876',
      PLAID_ENV: 'production',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dirEnv,
    createPlaid: (cfg) => createFakePlaid({ env: cfg.env, enabled: cfg.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  const noSetupDb = openDatabase(':memory:');
  const noSetupApp = createApp({ db: noSetupDb, plaid: createFakePlaid({ enabled: false }) });
  let noSetupServer = null;
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    await rtEnv.stop();
    noSetupServer?.close();
    noSetupServer?.closeAllConnections?.();
    noSetupDb.close();
    fs.rmSync(dirEnv, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  noSetupServer = await new Promise((resolve) => {
    const s = noSetupApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-misc-cdp-', signal: t.signal });

  await rtEnv.start();
  // Seed a bank with ITEM_NOT_FOUND and a bank with markup in institution_name & error_code.
  // Checking injected <img> DOM count (case-insensitive in HTML!) catches innerHTML even when codes are uppercased!
  rtEnv.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code, last_error_message)
       VALUES ('plaid', 'production', 'item-plain-1', 'tok-plain-1', 'Sample Credit Union', 'error', 'ITEM_NOT_FOUND', 'raw item not found'),
              ('plaid', 'production', 'item-xss-1', 'tok-xss-1', '<img src=x onerror=window.__xss=1>', 'error', '<img src=x onerror=window.__xss=2>', 'raw')`
    )
    .run();

  const envBase = `http://127.0.0.1:${rtEnv.addresses().main.port}`;
  await cdp.send('Page.navigate', { url: `${envBase}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('plaid-env-locked'))`);

  const envView = await cdp.evalJs(`({
    lockedText: document.getElementById('plaid-env-locked').textContent,
    wizardInputs: document.querySelectorAll('#plaid-wizard input').length,
    connectionsText: document.getElementById('connections').textContent,
    injectedElements: document.querySelectorAll('#connections img, #connections script, #connections iframe').length,
    xssFlag: window.__xss ?? null,
  })`);
  assert.equal(envView.lockedText, 'Your keys are set in your .env file.');
  assert.equal(envView.wizardInputs, 0, 'env-managed wizard must render zero input fields');
  assert.match(envView.connectionsText, /This connection no longer matches your Plaid keys/);
  assert.match(envView.connectionsText, /different Plaid account/i);
  assert.doesNotMatch(envView.connectionsText, /Error:\s*ITEM_NOT_FOUND/, 'must show plain words instead of Error: CODE');
  assert.equal(envView.injectedElements, 0, 'server text in status_text and error_help must never be parsed as HTML');
  assert.equal(envView.xssFlag, null, 'server text must always be inserted as text, never HTML');

  // Without capabilities.plaidSetup (direct createApp / demo): wizard stays hidden, #plaid-off has no .env mention.
  const noSetupBase = `http://127.0.0.1:${noSetupServer.address().port}`;
  await cdp.send('Page.navigate', { url: `${noSetupBase}/#/settings` });
  await cdp.waitFor(`(() => { const el = document.getElementById('plaid-off'); return Boolean(el && !el.hidden); })()`);
  const noCapView = await cdp.evalJs(`({
    wizardHidden: document.getElementById('plaid-wizard-section').hidden,
    plaidOffText: document.getElementById('plaid-off').textContent,
  })`);
  assert.equal(noCapView.wizardHidden, true);
  assert.doesNotMatch(noCapView.plaidOffText, /\.env/i);
});

test('PR-07: setup.sh stops asking for Plaid keys, and user guides point to Diagnostics support bundle instead of data/dashboard.log', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const setupSh = fs.readFileSync(path.join(root, 'setup.sh'), 'utf8');
  assert.doesNotMatch(setupSh, /read\s+.*client_id/i, 'setup.sh must stop asking for Plaid keys');
  assert.doesNotMatch(setupSh, /put PLAID_CLIENT_ID/, 'setup.sh must not write Plaid keys to .env');

  for (const rel of ['README.md', 'docs/PLAID.md', 'docs/HOSTING.md', 'docs/CLOUD.md']) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(content, /data\/dashboard\.log/, `${rel} must point to Diagnostics support bundle, not data/dashboard.log`);
  }
  const plaidDoc = fs.readFileSync(path.join(root, 'docs/PLAID.md'), 'utf8');
  assert.match(plaidDoc, /Banks & sync/);
  assert.match(plaidDoc, /Trial plan/i);
  assert.match(plaidDoc, /Paid plan/i);
  assert.match(plaidDoc, /Diagnostics/i);
});

test('PR-07 (#65 Browser): spaces-only client_id keeps secret, failed mode switch keeps focus on banner button & clears focusTargetId, redraw preserves summary focus & open sections, and remove/go-live close open sections', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-wiz-65-');
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-65-follow-1234',
    sandboxSecret: 'sb-secret-65-111111111111',
    productionSecret: 'pr-secret-65-222222222222',
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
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

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-65-cdp-', signal: t.signal });

  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-client-id'))`);

  await unfoldPlaid(cdp);
  // 1. Spaces-only client_id shows client_id help and focuses client_id WITHOUT clearing the typed Sandbox secret.
  await clearAndType(cdp, '#wiz-sb-client-id', '   ');
  await clearAndType(cdp, '#wiz-sb-secret', fakeAcct.account.sandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-help'))`);
  const afterSpaces = await cdp.evalJs(`({
    help: document.getElementById('wiz-sb-help')?.textContent || '',
    activeId: document.activeElement?.id || null,
    clientVal: document.getElementById('wiz-sb-client-id')?.value ?? null,
    secretVal: document.getElementById('wiz-sb-secret')?.value ?? null,
  })`);
  assert.match(afterSpaces.help, /client_id is required/i);
  assert.equal(afterSpaces.activeId, 'wiz-sb-client-id');
  assert.equal(afterSpaces.clientVal, '');
  assert.equal(afterSpaces.secretVal, fakeAcct.account.sandboxSecret, 'spaces-only client_id must not wipe the typed secret field');

  // Now enter valid client_id (without retyping secret!) and submit -> verifies the kept secret actually saves!
  await clearAndType(cdp, '#wiz-sb-client-id', fakeAcct.account.clientId);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-saved'))`);

  // Save Production secret and go live so all three disclosures exist.
  await clearAndType(cdp, '#wiz-pr-secret', fakeAcct.account.productionSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-pr-saved'))`);

  await focusElement(cdp, '#wiz-skip-backup-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await focusElement(cdp, '#wiz-ack-limit');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`!document.getElementById('wiz-go-live-btn')?.disabled`);
  await focusElement(cdp, '#wiz-go-live-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-manage-details'))`);

  // Switch to practice mode so the practice banner is shown.
  await focusElement(cdp, '#wiz-done-try-practice');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(
    document.getElementById('practice-banner') &&
    !document.getElementById('practice-banner').hidden &&
    document.getElementById('practice-back-btn') &&
    !document.getElementById('practice-back-btn').hidden &&
    document.getElementById('wiz-done-exit-practice') &&
    !document.querySelector('.view[data-view="settings"]')?.hasAttribute('aria-busy')
  )`);

  // 2. Failed mode switch from the banner on Banks & sync:
  //    - banner stays visible, error toast shows, focus returns to #practice-back-btn (NOT document.body)
  //    - wizardUi.focusTargetId is cleared so a subsequent redraw does not hijack focus away from another element.
  await cdp.evalJs(`(() => {
    document.getElementById('toasts')?.replaceChildren();
    window.__origFetch65 = window.fetch.bind(window);
    window.__failModeSwitch = true;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (window.__failModeSwitch && url.includes('/api/setup/plaid/mode')) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: false, error: 'Simulated switch error 500' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return window.__origFetch65(input, init);
    };
  })()`);

  await focusElement(cdp, '#practice-back-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Simulated switch error 500') && !document.getElementById('practice-back-btn').disabled`);
  const failedOnSettings = await cdp.evalJs(`({
    bannerHidden: document.getElementById('practice-banner').hidden,
    activeId: document.activeElement?.id || document.activeElement?.tagName,
    focusTarget: wizardUi.focusTargetId,
  })`);
  assert.equal(failedOnSettings.bannerHidden, false);
  assert.equal(failedOnSettings.activeId, 'practice-back-btn', 'failed banner switch on Banks & sync must keep focus on #practice-back-btn');
  assert.equal(failedOnSettings.focusTarget, null, 'failed mode switch must clear wizardUi.focusTargetId');

  // Prove focusTargetId was cleared: focus #wiz-manage-details-summary and redraw -> focus stays on summary (not hijacked to wiz-done-try-practice).
  await focusElement(cdp, '#wiz-manage-details-summary');
  await cdp.evalJs(`renderPlaidWizard(plaidSetupStatus)`);
  assert.equal(
    await cdp.evalJs(`document.activeElement?.id`),
    'wiz-manage-details-summary',
    'redraw after failed mode switch must keep focus on summary rather than stale mode-switch focusTargetId'
  );

  // 3. Failed mode switch from the banner OUTSIDE Banks & sync (Overview):
  //    focus stays on #practice-back-btn (NOT Overview heading and NOT document.body).
  await cdp.evalJs(`document.getElementById('toasts')?.replaceChildren(); location.hash = '#/overview'`);
  await cdp.waitFor(`Boolean(
    document.querySelector('.view[data-view="overview"]:not([hidden])') &&
    !document.querySelector('.view[data-view="overview"]').hasAttribute('aria-busy')
  )`);
  await focusElement(cdp, '#practice-back-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Simulated switch error 500') && !document.getElementById('practice-back-btn').disabled`);
  const failedOnOverview = await cdp.evalJs(`({
    bannerHidden: document.getElementById('practice-banner').hidden,
    activeId: document.activeElement?.id || document.activeElement?.tagName,
  })`);
  assert.equal(failedOnOverview.bannerHidden, false);
  assert.equal(failedOnOverview.activeId, 'practice-back-btn', 'failed banner switch outside Banks & sync must keep focus on #practice-back-btn, not page heading');

  // Restore fetch, switch back to real mode, and return to Settings.
  await cdp.evalJs(`window.__failModeSwitch = false; window.fetch = window.__origFetch65;`);
  await focusElement(cdp, '#practice-back-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`document.getElementById('practice-banner').hidden`);
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(`Boolean(
    document.querySelector('.view[data-view="settings"]:not([hidden])') &&
    !document.querySelector('.view[data-view="settings"]').hasAttribute('aria-busy') &&
    plaidSetupStatus &&
    document.getElementById('wiz-manage-details-summary')
  )`);

  // 4. Synchronous redraws preserve open state read from live DOM (#wiz-manage-details, #wiz-sb-manage, #wiz-pr-manage)
  //    AND preserve focus on every disclosure <summary> via its id!
  const manageRedraw = await cdp.evalJs(`(() => {
    wizardUi.manageOpen = false;
    const d = document.getElementById('wiz-manage-details');
    d.open = true;
    document.getElementById('wiz-manage-details-summary').focus();
    renderPlaidWizard(plaidSetupStatus);
    return {
      open: document.getElementById('wiz-manage-details')?.open,
      activeId: document.activeElement?.id || null,
    };
  })()`);
  assert.equal(manageRedraw.open, true, 'redraw must read live open state of #wiz-manage-details before replacing DOM');
  assert.equal(manageRedraw.activeId, 'wiz-manage-details-summary', 'redraw must keep focus on #wiz-manage-details-summary');

  const sbRedraw = await cdp.evalJs(`(() => {
    wizardUi.sbManageOpen = false;
    const d = document.getElementById('wiz-sb-manage');
    d.open = true;
    document.getElementById('wiz-sb-manage-summary').focus();
    renderPlaidWizard(plaidSetupStatus);
    return {
      open: document.getElementById('wiz-sb-manage')?.open,
      activeId: document.activeElement?.id || null,
    };
  })()`);
  assert.equal(sbRedraw.open, true, 'redraw must read live open state of #wiz-sb-manage before replacing DOM');
  assert.equal(sbRedraw.activeId, 'wiz-sb-manage-summary', 'redraw must keep focus on #wiz-sb-manage-summary');

  const prRedraw = await cdp.evalJs(`(() => {
    wizardUi.prManageOpen = false;
    const d = document.getElementById('wiz-pr-manage');
    d.open = true;
    document.getElementById('wiz-pr-manage-summary').focus();
    renderPlaidWizard(plaidSetupStatus);
    return {
      open: document.getElementById('wiz-pr-manage')?.open,
      activeId: document.activeElement?.id || null,
    };
  })()`);
  assert.equal(prRedraw.open, true, 'redraw must read live open state of #wiz-pr-manage before replacing DOM');
  assert.equal(prRedraw.activeId, 'wiz-pr-manage-summary', 'redraw must keep focus on #wiz-pr-manage-summary');

  // 5. Removing Sandbox secret closes #wiz-sb-manage before renderSettings reads live DOM, so re-saving keeps it closed!
  await focusElement(cdp, '#wiz-rm-sb');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open)`);
  await focusElement(cdp, '#ask-ok');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-client-id') && !document.getElementById('wiz-sb-saved'))`);
  await clearAndType(cdp, '#wiz-sb-client-id', fakeAcct.account.clientId);
  await clearAndType(cdp, '#wiz-sb-secret', fakeAcct.account.sandboxSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-saved'))`);
  assert.equal(await cdp.evalJs(`Boolean(document.getElementById('wiz-sb-manage')?.open)`), false, '#wiz-sb-manage must be closed after remove + re-save');

  // 6. Removing Production secret closes #wiz-pr-manage before renderSettings reads live DOM, so re-saving keeps it closed!
  await openDisclosureByKey(cdp, '#wiz-pr-manage', '#wiz-rm-pr');
  await focusElement(cdp, '#wiz-rm-pr');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open)`);
  await focusElement(cdp, '#ask-ok');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-pr-secret') && !document.getElementById('wiz-pr-saved'))`);
  await clearAndType(cdp, '#wiz-pr-secret', fakeAcct.account.productionSecret);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-pr-saved'))`);
  assert.equal(await cdp.evalJs(`Boolean(document.getElementById('wiz-pr-manage')?.open)`), false, '#wiz-pr-manage must be closed after remove + re-save');

  // 7. Going live again while wizardUi.manageOpen was true closes #wiz-manage-details on completion!
  assert.equal(await cdp.evalJs(`wizardUi.manageOpen`), true, 'manageOpen was still true from earlier open section');
  await focusElement(cdp, '#wiz-go-live-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-manage-details'))`);
  assert.equal(
    await cdp.evalJs(`Boolean(document.getElementById('wiz-manage-details')?.open)`),
    false,
    'go-live must collapse #wiz-manage-details even if it had been opened earlier'
  );
});


import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/runtime.js';
import { PlaidApiError } from '../src/plaid/client.js';
import { createFakePlaid, createFakePlaidAccount } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function mkTmpDir(prefix = 'pfd-hosted-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SETTINGS_READY = `Boolean(
  document.querySelector('.view[data-view="settings"]:not([hidden])') &&
  document.getElementById('link-btn')?.offsetParent !== null &&
  document.getElementById('connections')?.children.length > 0
)`;

async function focusElement(cdp, selector) {
  await cdp.send('Page.bringToFront');
  await cdp.evalJs(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Missing ' + ${JSON.stringify(selector)}); el.focus(); })()`
  );
  await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
}

async function pressEnterOn(cdp, selector) {
  await focusElement(cdp, selector);
  await cdp.pressKey('Enter', 'Enter', 13);
}

async function waitForNav(cdp, predicateExpr, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await cdp.evalJs(predicateExpr)) return;
    } catch (err) {
      if (!/navigated or closed|context was destroyed|Cannot find context/i.test(String(err?.message || ''))) {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${predicateExpr}`);
}

async function jsonReq(base, reqPath, { method = 'GET', body, cookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${base}${reqPath}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

test('PR-09 (Browser): H3 desktop vs mobile choice, H4 agree-first, recent 24h failures, Reconnect offered first, real hosted <a> link, waiting/Check now/Cancel', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-hl-h4-');
  const fakeAcct = createFakePlaidAccount();
  let hostedBaseUrl = 'https://secure.plaid.com/hl';
  const sessionAnswers = new Map();
  let createCalls = 0;

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    autoPollLinkSessions: false,
    plaidFactory: (cfg) => {
      const inner = fakeAcct.factory(cfg);
      const origCreate = inner.createLinkToken.bind(inner);
      inner.createLinkToken = async (opts) => {
        if (cfg.env === 'production') createCalls += 1;
        const res = await origCreate(opts);
        // Keep Hosted Link URL on a local benign page so clicking the real <a target="_blank">
        // never contacts external hosts during offline tests.
        return { ...res, hostedLinkUrl: `${hostedBaseUrl}/hl-test-${res.linkToken}` };
      };
      inner.getLinkSession = async (lt) =>
        sessionAnswers.get(lt) || { started: false, results: [], lastFinishedAt: null, lastExit: null };
      return inner;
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

  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  hostedBaseUrl = `${base}/icon.svg#`;

  // Set up Production keys and turn on real banks.
  assert.equal(
    (await jsonReq(base, '/api/setup/plaid/keys', { method: 'POST', body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' } })).status,
    200
  );
  assert.equal(
    (await jsonReq(base, '/api/setup/plaid/keys', { method: 'POST', body: { secret: fakeAcct.account.productionSecret, expect: 'production' } })).status,
    200
  );
  assert.equal(
    (await jsonReq(base, '/api/setup/plaid/go-live', { method: 'POST', body: { plan: 'trial', backup: 'skipped', understoodLifetimeLimit: true } })).status,
    200
  );

  // Seed 1 existing Production bank needing reauth + 1 recent 24h failed session.
  const connId = runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code)
       VALUES ('plaid', 'production', 'item-existing-1', 'access-prod-existing', 'Existing Bank', 'needs_reauth', 'ITEM_LOGIN_REQUIRED')`
    )
    .run().lastInsertRowid;
  runtime.current.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, status, error_code, error_message, created_at, expires_at, finished_at)
       VALUES ('recent-fail-1', 'production', 'new', 'failed', 'LINK_NOT_SAVED', 'Plaid created this connection, but the dashboard could not save it in time.', datetime('now', '-1 hour'), datetime('now', '-30 minutes'), datetime('now', '-15 minutes'))`
    )
    .run();

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-h4-cdp-', signal: t.signal });
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(SETTINGS_READY);

  // Finished wizard (Production live) must still render the Advanced section (H7).
  assert.equal(
    await cdp.evalJs(`Boolean(document.getElementById('wiz-advanced-details') && document.getElementById('wiz-link-mode'))`),
    true,
    'finished wizard must keep the Advanced section'
  );

  // Stub Plaid SDK so embedded opens are observable without loading cdn.plaid.com.
  await cdp.evalJs(`(() => {
    window.__openedHandlers = [];
    window.Plaid = {
      create(opts) {
        const rec = { opts, opened: false };
        window.__openedHandlers.push(rec);
        return { open() { rec.opened = true; } };
      },
    };
  })()`);

  const createCallsBefore = createCalls;

  // 1. Open Add account dialog -> NOTHING created at Plaid until agreed!
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-slot-warning'))`);
  assert.equal(createCalls, createCallsBefore, 'must not contact Plaid before the user agrees');

  const dlgInfo = await cdp.evalJs(`({
    recentText: document.getElementById('link-recent-failures')?.textContent || '',
    reconnectText: document.getElementById('link-reconnect-offer')?.textContent || '',
    reconnectBtnId: document.querySelector('#link-reconnect-offer [data-reconnect-id]')?.getAttribute('data-reconnect-id'),
    slotText: document.getElementById('link-slot-warning')?.textContent || '',
    mainText: document.getElementById('link-go-btn')?.textContent || '',
    altText: document.getElementById('link-alt-btn')?.textContent || '',
  })`);
  assert.match(dlgInfo.recentText, /could not save it in time|not saved/i, 'recent 24h failed session must be shown');
  assert.match(dlgInfo.reconnectText, /Existing Bank/, 'needs_reauth bank must be offered for Reconnect first');
  assert.equal(dlgInfo.reconnectBtnId, String(connId));
  assert.match(dlgInfo.slotText, /2 of your 10 lifetime connections/, 'slot warning must name next count and limit');
  assert.equal(dlgInfo.mainText, 'Continue to Plaid', 'desktop localhost must choose embedded first');
  assert.equal(dlgInfo.altText, 'Open Plaid in a new tab instead');

  // 2. Clicking Reconnect inside the agreement dialog opens an update session (no new slot!)
  //    and stores only sessionId/linkToken/connectionId (never the hosted URL) in localStorage.
  await pressEnterOn(cdp, '#link-reconnect-offer [data-reconnect-id]');
  await cdp.waitFor(`window.__openedHandlers.length === 1 && window.__openedHandlers[0].opened === true`);
  const updateToken = await cdp.evalJs(`window.__openedHandlers[0].opts.token`);
  assert.match(updateToken, /^link-production-update-/);
  const storedPlaidLink = await cdp.evalJs(`JSON.parse(localStorage.getItem('plaidLink') || 'null')`);
  assert.equal(storedPlaidLink?.linkToken, updateToken);
  assert.equal('url' in (storedPlaidLink || {}), false, 'localStorage plaidLink must not store the hosted URL');
  assert.equal(
    runtime.current.db.prepare(`SELECT COUNT(*) FROM link_sessions WHERE kind = 'new' AND status = 'pending'`).pluck().get(),
    0,
    'Reconnect must not create a new Production session'
  );

  // 3. Re-open Add account and pick the secondary hosted choice ("Open Plaid in a new tab instead").
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-alt-btn'))`);
  await pressEnterOn(cdp, '#link-alt-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-open-tab'))`);

  const linkAttrs = await cdp.evalJs(`(() => {
    const a = document.getElementById('link-open-tab');
    return { tag: a.tagName, target: a.getAttribute('target'), rel: a.getAttribute('rel'), href: a.getAttribute('href'), text: a.textContent };
  })()`);
  assert.equal(linkAttrs.tag, 'A', 'Hosted Link button must be a real <a> link (never window.open after await)');
  assert.equal(linkAttrs.target, '_blank');
  assert.equal(linkAttrs.rel, 'noopener');
  assert.match(linkAttrs.href, /hl-test-link-production-new-/);
  assert.equal(linkAttrs.text, 'Open Plaid');

  // Click the real link -> dialog moves to Waiting state with Check now & Cancel.
  await pressEnterOn(cdp, '#link-open-tab');
  await cdp.send('Page.bringToFront');
  await cdp.waitFor(`Boolean(document.getElementById('link-wait-status') && document.getElementById('link-check-btn') && document.getElementById('link-cancel-btn'))`);
  const waitText = await cdp.evalJs(`document.getElementById('link-wait-status').textContent`);
  assert.equal(waitText, 'Finish in the Plaid tab. This page updates by itself.');

  const pendingRow = runtime.current.db.prepare(`SELECT id, link_token FROM link_sessions WHERE kind = 'new' AND status = 'pending'`).get();
  assert.ok(pendingRow);

  // 4. Simulate user leaving Plaid with an error -> Check now shows plain-language exit help.
  sessionAnswers.set(pendingRow.link_token, {
    started: true,
    results: [],
    lastFinishedAt: '2026-12-10T20:00:00Z',
    lastExit: { at: '2026-12-10T20:00:00Z', code: 'INSTITUTION_NOT_RESPONDING', status: 'institution_not_found' },
  });
  await pressEnterOn(cdp, '#link-check-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-wait-note') && !document.getElementById('link-wait-note').hidden)`);
  const exitNote = await cdp.evalJs(`document.getElementById('link-wait-note').textContent`);
  assert.ok(exitNote.length > 10, 'lastExit note should explain why Plaid closed');

  // 5. Simulate user finishing in the Plaid tab -> Check now links the bank and closes the dialog!
  sessionAnswers.set(pendingRow.link_token, {
    started: true,
    results: [{ attemptId: 'att-hosted-1', publicToken: 'pub-hosted-ok-1' }],
    lastFinishedAt: '2026-12-10T20:01:00Z',
    lastExit: null,
  });
  // Wait > 2s for manual check throttle (or reset throttle by calling GET via timer — 2.1s is clean & real).
  await new Promise((r) => setTimeout(r, 2100));
  await pressEnterOn(cdp, '#link-check-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Linked:')`);
  assert.equal(
    runtime.current.db.prepare(`SELECT status FROM link_sessions WHERE id = ?`).pluck().get(pendingRow.id),
    'linked'
  );

  // 6. Mobile UA (H3) chooses hosted as the MAIN button; Cancel sets cancel_requested = 1 without abandoning the session.
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-go-btn'))`);
  const mobileChoices = await cdp.evalJs(`({
    mainText: document.getElementById('link-go-btn').textContent,
    altText: document.getElementById('link-alt-btn').textContent,
  })`);
  assert.equal(mobileChoices.mainText, 'Continue (opens in a new tab)', 'phone UA must choose hosted link first');
  assert.equal(mobileChoices.altText, 'Open Plaid in this page instead');

  await pressEnterOn(cdp, '#link-go-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-open-tab'))`);
  await pressEnterOn(cdp, '#link-open-tab');
  await cdp.send('Page.bringToFront');
  await cdp.waitFor(`Boolean(document.getElementById('link-wait-status') && document.getElementById('link-cancel-btn'))`);
  const cancelTarget = runtime.current.db.prepare(`SELECT id FROM link_sessions WHERE kind = 'new' AND status = 'pending'`).get();
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Stopped waiting')`);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(
    runtime.current.db.prepare(`SELECT cancel_requested FROM link_sessions WHERE id = ?`).pluck().get(cancelTarget.id),
    1
  );
  assert.equal(
    runtime.current.db.prepare(`SELECT status FROM link_sessions WHERE id = ?`).pluck().get(cancelTarget.id),
    'pending',
    'Cancel must never abandon the server session'
  );

  // 7. At the Trial connection limit, the agreement dialog tells the user straight away
  //    without offering Continue to Plaid (still allowing Cancel / Reconnect).
  for (let i = 0; i < 9; i++) {
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
         VALUES ('plaid', 'production', ?, ?, 'Bank ' || ?, 'active')`
      )
      .run(`item-limit-${i}`, `access-limit-${i}`, i);
  }
  await cdp.evalJs(`loadStatus()`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-slot-warning'))`);
  const atLimitDlg = await cdp.evalJs(`({
    title: document.getElementById('link-dlg-title')?.textContent || '',
    warning: document.getElementById('link-slot-warning')?.textContent || '',
    hasGo: Boolean(document.getElementById('link-go-btn')),
    hasAlt: Boolean(document.getElementById('link-alt-btn')),
    hasCancel: Boolean(document.getElementById('link-cancel-btn')),
  })`);
  assert.match(atLimitDlg.title, /limit reached/i);
  assert.match(atLimitDlg.warning, /used all 10 lifetime bank connections/i);
  assert.equal(atLimitDlg.hasGo, false, 'dialog at Trial limit must not offer Continue to Plaid');
  assert.equal(atLimitDlg.hasAlt, false, 'dialog at Trial limit must not offer alt link button');
  assert.equal(atLimitDlg.hasCancel, true);
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
});

test('PR-09 (Browser): H3 embedded fallbacks (same session on FAIL_OAUTH, OPEN_OAUTH->CLOSE_OAUTH, onExit error) and H2 sturdy sessionStorage complete surviving reload & 401 sign-in', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-hl-fallback-');
  const password = 'hosted-ui-password-1234';
  const fake = createFakePlaid({ env: 'sandbox' });
  let hostedBaseUrl = 'https://secure.plaid.com/hl';
  const origCreate = fake.createLinkToken.bind(fake);
  fake.createLinkToken = async (opts) => {
    const res = await origCreate(opts);
    return { ...res, hostedLinkUrl: `${hostedBaseUrl}/hl-fb-${res.linkToken}` };
  };

  let failComplete503 = false;
  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_URL: 'https://finance.example.com',
      WEB_PUBLIC_PORT: '0',
      APP_PASSWORD: password,
      PLAID_CLIENT_ID: 'fb-client',
      PLAID_SECRET: 'fb-secret',
      PLAID_ENV: 'sandbox',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    autoPollLinkSessions: false,
    plaidFactory: () => fake,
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
  const remoteBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
  hostedBaseUrl = `${base}/icon.svg#`;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-fb-cdp-', signal: t.signal });

  // 1. Test embedded fallbacks on localhost (Sandbox mode -> opens directly without agreement dialog).
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(SETTINGS_READY);

  await cdp.evalJs(`(() => {
    window.__plaidOpts = null;
    window.Plaid = {
      create(opts) {
        window.__plaidOpts = opts;
        return { open() {} };
      },
    };
  })()`);

  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);
  const createCount1 = fake.calls.filter((c) => c[0] === 'createLinkToken').length;

  // Trigger FAIL_OAUTH -> must offer same session in a new tab with H3 OAuth wording!
  await cdp.evalJs(`window.__plaidOpts.onEvent('FAIL_OAUTH')`);
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-open-tab'))`);
  const oauthFallback = await cdp.evalJs(`({
    msg: document.getElementById('link-open-message').textContent,
    linkText: document.getElementById('link-open-tab').textContent,
    href: document.getElementById('link-open-tab').getAttribute('href'),
    target: document.getElementById('link-open-tab').getAttribute('target'),
  })`);
  assert.match(oauthFallback.msg, /blocked the bank's sign-in window/i);
  assert.equal(oauthFallback.linkText, 'Open Plaid in a new tab instead');
  assert.equal(oauthFallback.target, '_blank');
  assert.equal(fake.calls.filter((c) => c[0] === 'createLinkToken').length, createCount1, 'fallback must reuse the exact same session');

  // Close fallback dialog, verify focus returned to #link-btn, then test OPEN_OAUTH -> CLOSE_OAUTH -> onExit(null).
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  assert.equal(await cdp.evalJs(`document.activeElement?.id`), 'link-btn', 'Cancel must restore focus to Add account button');

  await cdp.evalJs(`window.__plaidOpts = null`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);
  await cdp.evalJs(`window.__plaidOpts.onEvent('OPEN_OAUTH'); window.__plaidOpts.onEvent('CLOSE_OAUTH'); window.__plaidOpts.onExit(null);`);
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-open-tab'))`);
  assert.match(await cdp.evalJs(`document.getElementById('link-open-message').textContent`), /blocked the bank's sign-in window/i);
  assert.equal(fake.calls.filter((c) => c[0] === 'createLinkToken').length, createCount1, 'OPEN_OAUTH->CLOSE_OAUTH fallback must reuse same session');

  // Close fallback dialog, re-trigger same session (reused by H1), fire onExit(err) -> offers fallback!
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  await cdp.evalJs(`window.__plaidOpts = null`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);
  await cdp.evalJs(`window.__plaidOpts.onExit({ error_code: 'INSTITUTION_DOWN', display_message: 'Bank site is down.' })`);
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-open-tab'))`);
  const exitErrMsg = await cdp.evalJs(`document.getElementById('link-open-message').textContent`);
  assert.match(exitErrMsg, /Bank site is down/);
  assert.equal(fake.calls.filter((c) => c[0] === 'createLinkToken').length, createCount1, 'same session reused across fallback');

  // Clean exit (onExit(null), no OAuth error) -> offers fallback AND "Try again in this page",
  // and clicking "Try again in this page" re-opens embedded Plaid with the exact same link token.
  const sameToken = await cdp.evalJs(`window.__plaidOpts.token`);
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  await cdp.evalJs(`window.__plaidOpts = null`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);
  await cdp.evalJs(`window.__plaidOpts.onExit(null)`);
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-open-tab') && document.getElementById('link-try-again-btn'))`);
  const cleanExitInfo = await cdp.evalJs(`({
    title: document.getElementById('link-dlg-title').textContent,
    tryAgainText: document.getElementById('link-try-again-btn').textContent,
  })`);
  assert.equal(cleanExitInfo.title, 'You left Plaid before finishing');
  assert.equal(cleanExitInfo.tryAgainText, 'Try again in this page');

  await cdp.evalJs(`window.__plaidOpts = null`);
  await pressEnterOn(cdp, '#link-try-again-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open && Boolean(window.__plaidOpts)`);
  assert.equal(await cdp.evalJs(`window.__plaidOpts.token`), sameToken, 'Try again in this page must reuse the same link token');
  assert.equal(fake.calls.filter((c) => c[0] === 'createLinkToken').length, createCount1, 'Try again in this page must not create a new session');

  // Script load failure (ad blocker / filtered network) -> offers same session in a new tab!
  await cdp.evalJs(`window.__beforeReload = true`);
  await cdp.send('Page.reload', {});
  await waitForNav(cdp, `!window.__beforeReload && ${SETTINGS_READY}`);
  await cdp.evalJs(`(() => {
    delete window.Plaid;
    const origAppend = document.head.append.bind(document.head);
    document.head.append = function (...nodes) {
      for (const n of nodes) {
        if (n?.tagName === 'SCRIPT' && String(n.src || '').includes('cdn.plaid.com')) {
          setTimeout(() => n.onerror?.(new Event('error')), 0);
          return;
        }
      }
      return origAppend(...nodes);
    };
  })()`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-open-tab'))`);
  const scriptFailTitle = await cdp.evalJs(`document.getElementById('link-dlg-title').textContent`);
  assert.match(scriptFailTitle, /Could not load Plaid/i);
  assert.equal(fake.calls.filter((c) => c[0] === 'createLinkToken').length, createCount1, 'script failure fallback must reuse same session');

  // 2. Test H2 sturdy in-page complete surviving reload, network error, further-result sessionId, AND 401 sign-in on remote port!
  await cdp.send('Page.navigate', { url: `${remoteBase}/login.html` });
  await waitForNav(cdp, `location.pathname === '/login.html' && Boolean(document.getElementById('password') && document.getElementById('password').offsetParent !== null) && typeof document.getElementById('login-form')?.onsubmit === 'function'`);
  await focusElement(cdp, '#password');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await waitForNav(cdp, `location.pathname === '/' && Boolean(document.getElementById('nav'))`);

  // Go to Settings and stub Plaid SDK + intercept first complete request as 503 via fetch wrapper.
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(SETTINGS_READY);

  await cdp.evalJs(`(() => {
    window.__plaidOpts = null;
    window.Plaid = {
      create(opts) {
        window.__plaidOpts = opts;
        return { open() {} };
      },
    };
    const origFetch = window.fetch.bind(window);
    window.__blockComplete = true;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (window.__blockComplete && url.includes('/complete')) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'temporary' }), { status: 503 }));
      }
      return origFetch(input, init);
    };
  })()`);

  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);

  // Trigger onSuccess while /complete returns 503 -> saved in sessionStorage!
  await cdp.evalJs(`window.__plaidOpts.onSuccess('pub-survive-reload', { link_session_id: 'att-survive-reload' })`);
  await cdp.waitFor(`Boolean(sessionStorage.getItem('pfdPendingLinkComplete'))`);
  const stored = await cdp.evalJs(`JSON.parse(sessionStorage.getItem('pfdPendingLinkComplete'))`);
  assert.equal(stored.publicToken, 'pub-survive-reload');
  assert.equal(stored.attemptId, 'att-survive-reload');

  // Reload the page (clears our fetch wrapper so /complete now reaches the real server!).
  await cdp.evalJs(`window.__beforeCompleteReload = true`);
  await cdp.send('Page.reload', {});
  await waitForNav(cdp, `!window.__beforeCompleteReload && sessionStorage.getItem('pfdPendingLinkComplete') === null`, 15_000);
  await waitForNav(cdp, `(document.getElementById('toasts')?.textContent || '').includes('Linked:')`, 15_000);
  assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 1, 'bank must be linked after reload');

  // Test retry through a network error (TypeError: Failed to fetch) — must NOT give up!
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(SETTINGS_READY);
  await cdp.evalJs(`(() => {
    window.__plaidOpts = null;
    window.__completeNetErrs = 0;
    window.Plaid = {
      create(opts) {
        window.__plaidOpts = opts;
        return { open() {} };
      },
    };
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/complete') && window.__completeNetErrs === 0) {
        window.__completeNetErrs += 1;
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      return origFetch(input, init);
    };
  })()`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);
  await cdp.evalJs(`window.__plaidOpts.onSuccess('pub-net-retry', { link_session_id: 'att-net-retry' })`);
  await cdp.waitFor(`window.__completeNetErrs === 1 && sessionStorage.getItem('pfdPendingLinkComplete') === null`, 15_000);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Linked:')`, 10_000);
  assert.equal(
    runtime.current.db.prepare(`SELECT COUNT(*) FROM link_sessions WHERE attempt_id = 'att-net-retry' AND status = 'linked'`).pluck().get(),
    1,
    'deliverPendingLinkComplete must retry through a network error instead of giving up'
  );

  // Test following the sessionId of a further result returned by /complete while saving!
  await cdp.evalJs(`(() => {
    window.__followedUrls = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/api/link/sessions/parent-sess-follow/complete')) {
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'exchanging', saving: true, sessionId: 'child-further-42' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      if (url.includes('/api/link/sessions/')) {
        window.__followedUrls.push(url);
        if (url.endsWith('/api/link/sessions/child-further-42')) {
          return Promise.resolve(
            new Response(JSON.stringify({ status: 'linked', kind: 'new', sync: { ok: true, accounts: 2, added: 5 } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
      }
      return origFetch(input, init);
    };
    deliverPendingLinkComplete({
      sessionId: 'parent-sess-follow',
      kind: 'new',
      publicToken: 'pub-further-42',
      attemptId: 'att-further-42',
    });
  })()`);
  await cdp.waitFor(`window.__followedUrls.some((u) => u.endsWith('/api/link/sessions/child-further-42'))`, 10_000);
  const followedUrls = await cdp.evalJs(`window.__followedUrls`);
  assert.ok(
    followedUrls.some((u) => u.endsWith('/api/link/sessions/child-further-42')),
    'deliverPendingLinkComplete must poll the further-result sessionId returned by /complete'
  );
  assert.ok(
    !followedUrls.some((u) => u.endsWith('/api/link/sessions/parent-sess-follow')),
    'deliverPendingLinkComplete must not poll the parent sessionId when a further-result sessionId was returned'
  );

  // Reload to clear fetch wrapper before testing survival across a forced 401 sign-in!
  await cdp.evalJs(`window.__before401Prep = true`);
  await cdp.send('Page.reload', {});
  await waitForNav(cdp, `!window.__before401Prep && Boolean(document.getElementById('nav'))`);
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(SETTINGS_READY);
  await cdp.evalJs(`(() => {
    window.__plaidOpts = null;
    window.Plaid = {
      create(opts) {
        window.__plaidOpts = opts;
        return { open() {} };
      },
    };
  })()`);
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(window.__plaidOpts)`);

  // Revoke all server web sessions so the page's /complete gets 401! /complete is
  // held until then: revoking first lets any late request of the page get the 401,
  // and the page can leave for sign-in before onSuccess is called.
  await cdp.evalJs(`(() => {
    const realFetch = window.fetch;
    const revoked = new Promise((resolve) => { window.__revoked = resolve; });
    window.fetch = async (...args) => {
      if (String(args[0]?.url ?? args[0]).includes('/complete')) { window.__completeHeld = true; await revoked; }
      return realFetch(...args);
    };
    window.__plaidOpts.onSuccess('pub-survive-401', { link_session_id: 'att-survive-401' });
  })()`);
  await cdp.waitFor(`window.__completeHeld === true`);
  runtime.current.webLogin.revokeAll();
  await cdp.evalJs(`window.__revoked?.()`);
  await waitForNav(
    cdp,
    `location.pathname === '/login.html' && Boolean(document.getElementById('password') && document.getElementById('password').offsetParent !== null) && typeof document.getElementById('login-form')?.onsubmit === 'function'`,
    15_000
  );

  // Entry MUST still be in sessionStorage while on /login.html!
  const storedOnLogin = await cdp.evalJs(`JSON.parse(sessionStorage.getItem('pfdPendingLinkComplete') || 'null')`);
  assert.equal(storedOnLogin?.publicToken, 'pub-survive-401');
  assert.equal(storedOnLogin?.attemptId, 'att-survive-401');

  // Sign back in -> boot() automatically delivers the saved completion and clears sessionStorage!
  await focusElement(cdp, '#password');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await waitForNav(cdp, `location.pathname === '/' && Boolean(document.getElementById('nav'))`, 15_000);
  await waitForNav(cdp, `sessionStorage.getItem('pfdPendingLinkComplete') === null`, 15_000);
  await waitForNav(cdp, `(document.getElementById('toasts')?.textContent || '').includes('Linked:')`, 15_000);
  assert.equal(
    runtime.current.db.prepare(`SELECT COUNT(*) FROM link_sessions WHERE attempt_id = 'att-survive-401' AND status = 'linked'`).pluck().get(),
    1,
    'attempt saved across 401 sign-in redirect must be linked'
  );
});

test('PR-09 (Browser): H8 link-done.html (all states incl. pending w/o exit, reconnect sync error, signed-out 401, saving poll) + H7 Advanced wizard section (linkMode, redirectUri, redirectUriRejected clear)', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-hl-h7h8-');
  const password = 'h7h8-password-1234';
  const fakeAcct = createFakePlaidAccount();
  let rejectRedirectOnce = false;
  const sessionAnswers = new Map();

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_URL: 'https://finance.example.com',
      WEB_PUBLIC_PORT: '0',
      APP_PASSWORD: password,
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    autoPollLinkSessions: false,
    plaidFactory: (cfg) => {
      const inner = fakeAcct.factory(cfg);
      const origCreate = inner.createLinkToken.bind(inner);
      const origGetAccounts = inner.getAccounts.bind(inner);
      inner.createLinkToken = async (opts = {}) => {
        if (rejectRedirectOnce && cfg.redirectUri && !opts.omitRedirectUri) {
          throw new PlaidApiError('INVALID_FIELD', 'redirect_uri is not configured in the Plaid Dashboard', 'INVALID_REQUEST');
        }
        return origCreate(opts);
      };
      inner.getAccounts = async (accessToken, opts) => {
        if (accessToken === 'access-reauth-still-broken') {
          throw new PlaidApiError('ITEM_LOGIN_REQUIRED', 'the login details of this item have changed', 'ITEM_ERROR');
        }
        return origGetAccounts(accessToken, opts);
      };
      inner.getLinkSession = async (lt) => {
        const answer = sessionAnswers.get(lt);
        if (answer instanceof Error) throw answer;
        return answer || { started: false, results: [], lastFinishedAt: null, lastExit: null };
      };
      return inner;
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

  await runtime.start();
  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const remoteBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

  // Set up Sandbox keys and switch to practice mode so we can test link-done & Advanced freely.
  assert.equal(
    (await jsonReq(localBase, '/api/setup/plaid/keys', { method: 'POST', body: { clientId: fakeAcct.account.clientId, secret: fakeAcct.account.sandboxSecret, expect: 'sandbox' } })).status,
    200
  );
  assert.equal((await jsonReq(localBase, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } })).status, 200);

  // Seed link_sessions rows for every H8 state.
  const db = runtime.current.db;
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, status, created_at, expires_at, finished_at)
     VALUES ('h8-linked', 'sandbox', 'new', 'linked', datetime('now'), datetime('now', '+30 minutes'), datetime('now'))`
  ).run();
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, link_token, status, last_exit_at, created_at, expires_at)
     VALUES ('h8-left', 'sandbox', 'new', 'lt-h8-left', 'pending', '2026-12-10T20:00:00Z', datetime('now'), datetime('now', '+30 minutes'))`
  ).run();
  sessionAnswers.set('lt-h8-left', {
    started: true,
    results: [],
    lastFinishedAt: '2026-12-10T20:00:00Z',
    lastExit: { at: '2026-12-10T20:00:00Z', code: null, status: 'requires_credentials' },
  });
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, link_token, status, created_at, expires_at)
     VALUES ('h8-pending-unanswered', 'sandbox', 'new', 'lt-h8-unanswered', 'pending', datetime('now'), datetime('now', '+30 minutes'))`
  ).run();
  sessionAnswers.set('lt-h8-unanswered', new PlaidApiError('PLAID_UNREACHABLE', 'network unreachable', 'NETWORK_ERROR'));

  const brokenConnId = db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code)
       VALUES ('plaid', 'sandbox', 'item-reauth-broken', 'access-reauth-still-broken', 'Stubborn Bank', 'needs_reauth', 'ITEM_LOGIN_REQUIRED')`
    )
    .run().lastInsertRowid;
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, connection_id, link_token, status, created_at, expires_at)
     VALUES ('h8-reconnect-broken', 'sandbox', 'update', ?, 'lt-h8-reconnect-broken', 'pending', datetime('now'), datetime('now', '+30 minutes'))`
  ).run(brokenConnId);
  sessionAnswers.set('lt-h8-reconnect-broken', {
    started: true,
    results: [],
    lastFinishedAt: '2026-12-10T20:05:00Z',
    lastExit: null,
  });

  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, status, error_code, error_message, created_at, expires_at, finished_at)
     VALUES ('h8-failed', 'sandbox', 'new', 'failed', 'LINK_NOT_SAVED', 'Plaid created this connection, but the dashboard could not save it in time.', datetime('now'), datetime('now', '+30 minutes'), datetime('now'))`
  ).run();
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
     VALUES ('h8-saving', 'sandbox', 'new', 'att-h8-saving', 'pub-h8-saving', 'exchanging', datetime('now'), datetime('now', '+30 minutes'))`
  ).run();

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-h7h8-cdp-', signal: t.signal });

  // 1. H8 signed out (401 on public port) -> shows ONLY "Go back to your dashboard tab." + Open dashboard + footer.
  await cdp.send('Page.navigate', { url: `${remoteBase}/link-done.html?s=h8-linked` });
  await waitForNav(cdp, `document.getElementById('link-done-message')?.textContent === 'Go back to your dashboard tab.'`);
  const signedOut = await cdp.evalJs(`({
    titleHidden: document.getElementById('link-done-title').hidden,
    msg: document.getElementById('link-done-message').textContent,
    openHref: document.getElementById('link-done-open').getAttribute('href'),
    foot: document.querySelector('.login-foot').textContent,
  })`);
  assert.equal(signedOut.titleHidden, true);
  assert.equal(signedOut.msg, 'Go back to your dashboard tab.');
  assert.equal(signedOut.openHref, '/#/settings');
  assert.match(signedOut.foot, /To add another bank, use Add account in your dashboard\./);

  // 2. H8 signed in (local port): check linked, left, pending without lastExit, reconnect sync error, failed help, missing, and saving->linked polling.
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-linked` });
  await waitForNav(cdp, `(document.getElementById('link-done-message')?.textContent || '').includes('Your bank is connected')`);

  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-left` });
  await waitForNav(cdp, `(document.getElementById('link-done-message')?.textContent || '').includes('You left Plaid before finishing')`);

  // Pending WITHOUT lastExit (e.g. Plaid temporarily unreachable on return) -> neutral "Checking with Plaid…"
  // (NEVER "You left Plaid before finishing") and keeps polling until linked!
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-pending-unanswered` });
  await waitForNav(cdp, `document.getElementById('link-done-title')?.textContent === 'Checking with Plaid…'`);
  const pendingUnanswered = await cdp.evalJs(`({
    title: document.getElementById('link-done-title').textContent,
    msg: document.getElementById('link-done-message').textContent,
  })`);
  assert.doesNotMatch(pendingUnanswered.msg, /You left Plaid/i, 'pending without lastExit must not say user left Plaid');
  assert.match(pendingUnanswered.msg, /Waiting for Plaid/i);
  db.prepare(`UPDATE link_sessions SET status = 'linked', link_token = NULL, finished_at = datetime('now') WHERE id = 'h8-pending-unanswered'`).run();
  await cdp.waitFor(`(document.getElementById('link-done-message')?.textContent || '').includes('Your bank is connected')`, 10_000);

  // Reconnect session that finished in Plaid but sync still says ITEM_LOGIN_REQUIRED -> shows sync help (NOT "You left Plaid")!
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-reconnect-broken` });
  await waitForNav(cdp, `Boolean(document.getElementById('link-done-message')?.className?.includes('login-error'))`);
  const reconnectBroken = await cdp.evalJs(`({
    title: document.getElementById('link-done-title').textContent,
    msg: document.getElementById('link-done-message').textContent,
  })`);
  assert.match(reconnectBroken.title, /sign in again/i, 'link-done must display sync.help.title when Reconnect sync fails');
  assert.doesNotMatch(reconnectBroken.msg, /You left Plaid/i);
  assert.match(reconnectBroken.msg, /Reconnect|sign in/i, 'link-done must display sync.help.action when Reconnect sync fails');

  // Failed state must render BOTH server help.title and help.action!
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-failed` });
  await waitForNav(cdp, `(document.getElementById('link-done-message')?.textContent || '').includes('could not save it in time')`);
  const failedState = await cdp.evalJs(`({
    title: document.getElementById('link-done-title').textContent,
    msg: document.getElementById('link-done-message').textContent,
  })`);
  assert.equal(failedState.title, 'Could not save the bank connection in time', 'failed state must use server help.title');
  assert.match(failedState.msg, /could not save it in time/i, 'failed state must use server help.action');

  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=does-not-exist` });
  await waitForNav(cdp, `document.getElementById('link-done-message')?.textContent === 'Go back to your dashboard tab.'`);

  // Saving state -> shows "Saving your bank…", then automatically updates to connected when DB finishes!
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-saving` });
  await waitForNav(cdp, `document.getElementById('link-done-message')?.textContent === 'Saving your bank…'`);
  db.prepare(`UPDATE link_sessions SET status = 'linked', public_token = NULL, finished_at = datetime('now') WHERE id = 'h8-saving'`).run();
  await cdp.waitFor(`(document.getElementById('link-done-message')?.textContent || '').includes('Your bank is connected')`, 10_000);

  // 3. H7 Advanced section in Plaid wizard (linkMode, redirectUri, and redirectUriRejected fallback + alert).
  await cdp.send('Page.navigate', { url: `${localBase}/#/settings` });
  await waitForNav(cdp, `Boolean(document.getElementById('wiz-advanced-details'))`);

  // Open Advanced via real keyboard Enter.
  await pressEnterOn(cdp, '#wiz-advanced-details > summary');
  await cdp.waitFor(`Boolean(document.getElementById('wiz-advanced-details')?.open && document.getElementById('wiz-link-mode'))`);

  const advInitial = await cdp.evalJs(`({
    linkMode: document.getElementById('wiz-link-mode').value,
    redirectVal: document.getElementById('wiz-redirect-value')?.textContent,
    redirectChecked: document.getElementById('wiz-redirect-toggle')?.checked,
    apiHref: document.querySelector('#wiz-redirect-block a')?.getAttribute('href'),
  })`);
  assert.equal(advInitial.linkMode, 'auto');
  assert.equal(advInitial.redirectVal, 'https://finance.example.com/');
  assert.equal(advInitial.redirectChecked, false);
  assert.equal(advInitial.apiHref, 'https://dashboard.plaid.com/developers/api');

  // Save linkMode = 'hosted' and verify persistence + focus preservation.
  await cdp.evalJs(`(() => {
    const sel = document.getElementById('wiz-link-mode');
    sel.focus();
    sel.value = 'hosted';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Saved how Plaid opens')`);
  assert.equal((await jsonReq(localBase, '/api/status')).json.linkMode, 'hosted');
  assert.equal(await cdp.evalJs(`document.activeElement?.id`), 'wiz-link-mode');

  // Switch linkMode to 'embedded' and enable "I have added it" (redirectUri).
  await cdp.evalJs(`(() => {
    const sel = document.getElementById('wiz-link-mode');
    sel.value = 'embedded';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await cdp.waitFor(`document.getElementById('wiz-link-mode')?.value === 'embedded' && !document.getElementById('wiz-link-mode').disabled`);

  await focusElement(cdp, '#wiz-redirect-toggle');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Redirect address enabled')`);
  assert.equal((await jsonReq(localBase, '/api/setup/plaid')).json.advanced.redirectUri, 'https://finance.example.com/');

  // Now Plaid rejects redirect_uri -> Add account forces Hosted Link new-tab AND wizard shows rejection alert!
  rejectRedirectOnce = true;
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-dlg')?.open && document.getElementById('link-open-tab'))`);
  const rejectedNote = await cdp.evalJs(`document.getElementById('link-open-note')?.textContent || ''`);
  assert.match(rejectedNote, /not registered at Plaid/i);

  // Cancel link dialog and check wizard shows #wiz-redirect-rejected alert.
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  await cdp.waitFor(`Boolean(document.getElementById('wiz-redirect-rejected'))`);
  const wizRejected = await cdp.evalJs(`document.getElementById('wiz-redirect-rejected').textContent`);
  assert.match(wizRejected, /not registered at Plaid/i);
  assert.equal((await jsonReq(localBase, '/api/setup/plaid')).json.advanced.redirectUriRejected, true);

  // Turning off "I have added it" clears redirectUri AND clears the server's redirectUriRejected flag!
  await focusElement(cdp, '#wiz-redirect-toggle');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`document.getElementById('wiz-redirect-rejected') === null && document.getElementById('wiz-redirect-toggle')?.checked === false`);
  assert.equal(Boolean((await jsonReq(localBase, '/api/setup/plaid')).json.advanced.redirectUriRejected), false);

  // Turning "I have added it" BACK ON (after changing redirectUri away and back) must stay clear (not stale-rejected)!
  await focusElement(cdp, '#wiz-redirect-toggle');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`document.getElementById('wiz-redirect-toggle')?.checked === true && !document.getElementById('wiz-redirect-toggle').disabled`);
  assert.equal(
    Boolean((await jsonReq(localBase, '/api/setup/plaid')).json.advanced.redirectUriRejected),
    false,
    'redirectUriRejected flag must have been cleared when the redirect address changed'
  );
  assert.equal(await cdp.evalJs(`document.getElementById('wiz-redirect-rejected') === null`), true);
});

test('PR-09 (Browser, Live Demo): Add account shows the exact turned-off message, capabilities.linkSessions is true, and demo omits link-done files', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const out = mkTmpDir('pfd-demo-ui-');
  execFileSync(process.execPath, [path.join(ROOT_DIR, 'demo/build.mjs'), out], { stdio: 'pipe' });

  // D12: Hosted Link return files are server-only and must not ship in the static demo build.
  assert.equal(fs.existsSync(path.join(out, 'link-done.html')), false, 'demo build must not include link-done.html');
  assert.equal(fs.existsSync(path.join(out, 'link-done.js')), false, 'demo build must not include link-done.js');

  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
  };
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0];
    const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
    const filePath = path.join(out, rel);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(filePath)] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const demoBase = `http://127.0.0.1:${server.address().port}`;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-demo-cdp-', signal: t.signal });
  await cdp.send('Page.navigate', { url: `${demoBase}/#/settings` });
  await waitForNav(cdp, SETTINGS_READY, 15_000);

  const demoCaps = await cdp.evalJs(`fetch('/api/status').then((r) => r.json()).then((d) => d.capabilities)`);
  assert.deepEqual(
    demoCaps,
    { plaidSetup: false, linkSessions: true, password: false, diagnostics: false, backups: false, mcpSetup: false, realEstateSetup: false, inAppUpdates: false, sampleData: false, folders: false, bankFeeds: true },
    'live demo must declare only linkSessions and its made-up SimpleFIN (architecture D12)'
  );

  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('turned off in this demo')`, 10_000);
  const toast = await cdp.evalJs(`document.getElementById('toasts').textContent`);
  assert.match(toast, /Linking a real bank is turned off in this demo/i);
});

test('PR-09 (Browser): H3 chooseLinkWay matrix, safeHostedUrl validation, waiting dialog 3s/visibility polling & saving state, and hosted Reconnect sync-failed alert', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-hl-matrix-');
  const fake = createFakePlaid({ env: 'sandbox' });
  let hostedBaseUrl = 'https://secure.plaid.com/hl';
  const sessionAnswers = new Map();
  const origCreate = fake.createLinkToken.bind(fake);
  const origGetAccounts = fake.getAccounts.bind(fake);
  fake.createLinkToken = async (opts) => {
    const res = await origCreate(opts);
    return { ...res, hostedLinkUrl: `${hostedBaseUrl}/hl-m-${res.linkToken}` };
  };
  fake.getAccounts = async (accessToken, opts) => {
    if (accessToken === 'access-hosted-reauth-fail') {
      throw new PlaidApiError('ITEM_LOGIN_REQUIRED', 'bank still requires login', 'ITEM_ERROR');
    }
    return origGetAccounts(accessToken, opts);
  };
  fake.getLinkSession = async (lt) =>
    sessionAnswers.get(lt) || { started: false, results: [], lastFinishedAt: null, lastExit: null };

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      PLAID_CLIENT_ID: 'matrix-client',
      PLAID_SECRET: 'matrix-secret',
      PLAID_ENV: 'sandbox',
      PLAID_LINK_MODE: 'hosted',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    autoPollLinkSessions: false,
    plaidFactory: () => fake,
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
  hostedBaseUrl = `${base}/icon.svg#`;

  const brokenConnId = runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_error_code)
       VALUES ('plaid', 'sandbox', 'item-hosted-reauth-fail', 'access-hosted-reauth-fail', 'Retry Bank', 'needs_reauth', 'ITEM_LOGIN_REQUIRED')`
    )
    .run().lastInsertRowid;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-matrix-cdp-', signal: t.signal });
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await waitForNav(cdp, SETTINGS_READY);

  // 1. Full H3 chooseLinkWay table + safeHostedUrl validation.
  const matrix = await cdp.evalJs(`(() => {
    const desktopNav = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36', maxTouchPoints: 0 };
    const desktopWin = { innerWidth: 1440, matchMedia: () => ({ matches: false }) };
    const iphoneNav = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1', maxTouchPoints: 5 };
    const standaloneWin = { innerWidth: 1440, matchMedia: (q) => ({ matches: q.includes('standalone') }) };
    const iosStandaloneNav = { ...desktopNav, standalone: true };
    const instagramNav = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Instagram 300.0', maxTouchPoints: 0 };
    const androidWvNav = { userAgent: 'Mozilla/5.0 (Linux; X11; wv) AppleWebKit/537.36', maxTouchPoints: 0 };
    return {
      hostedOverride: chooseLinkWay({ linkMode: 'hosted', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: desktopNav, win: desktopWin }),
      embeddedOverride: chooseLinkWay({ linkMode: 'embedded', loc: { protocol: 'http:', hostname: '192.168.1.20' }, nav: iphoneNav, win: standaloneWin }),
      mobileAuto: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: iphoneNav, win: desktopWin }),
      standaloneCss: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: desktopNav, win: standaloneWin }),
      standaloneIos: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: iosStandaloneNav, win: desktopWin }),
      inAppInstagram: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: instagramNav, win: desktopWin }),
      inAppWebView: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: androidWvNav, win: desktopWin }),
      plainHttpLan: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'http:', hostname: '192.168.1.20' }, nav: desktopNav, win: desktopWin }),
      desktopLocalhost: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'http:', hostname: 'localhost' }, nav: desktopNav, win: desktopWin }),
      desktopLoopback: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'http:', hostname: '127.0.0.1' }, nav: desktopNav, win: desktopWin }),
      desktopHttps: chooseLinkWay({ linkMode: 'auto', loc: { protocol: 'https:', hostname: 'finance.example.com' }, nav: desktopNav, win: desktopWin }),
      safeHttps: safeHostedUrl('https://secure.plaid.com/hl/abc123'),
      safeHttp: safeHostedUrl('http://127.0.0.1:3000/icon.svg'),
      badJs: safeHostedUrl('javascript:alert(1)'),
      badData: safeHostedUrl('data:text/html,<script>alert(1)</script>'),
      badRel: safeHostedUrl('/relative/path'),
      badProtoRel: safeHostedUrl('//evil.example/x'),
      badEmpty: safeHostedUrl(''),
      badNull: safeHostedUrl(null),
    };
  })()`);

  assert.equal(matrix.hostedOverride, 'hosted');
  assert.equal(matrix.embeddedOverride, 'embedded');
  assert.equal(matrix.mobileAuto, 'hosted');
  assert.equal(matrix.standaloneCss, 'hosted');
  assert.equal(matrix.standaloneIos, 'hosted');
  assert.equal(matrix.inAppInstagram, 'hosted');
  assert.equal(matrix.inAppWebView, 'hosted');
  assert.equal(matrix.plainHttpLan, 'hosted');
  assert.equal(matrix.desktopLocalhost, 'embedded');
  assert.equal(matrix.desktopLoopback, 'embedded');
  assert.equal(matrix.desktopHttps, 'embedded');
  assert.equal(matrix.safeHttps, 'https://secure.plaid.com/hl/abc123');
  assert.equal(matrix.safeHttp, 'http://127.0.0.1:3000/icon.svg');
  assert.equal(matrix.badJs, null);
  assert.equal(matrix.badData, null);
  assert.equal(matrix.badRel, null);
  assert.equal(matrix.badProtoRel, null);
  assert.equal(matrix.badEmpty, null);
  assert.equal(matrix.badNull, null);

  // 2. Waiting dialog polling cadence (3s while visible, 0 while hidden, immediate on visible again)
  //    plus "Saving your bank…" when session is exchanging.
  await cdp.evalJs(`(() => {
    window.__sessionPolls = [];
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (/\\/api\\/link\\/sessions\\/[^/]+$/.test(url) && (!init || !init.method || init.method === 'GET')) {
        window.__sessionPolls.push(Date.now());
      }
      return origFetch(input, init);
    };
    window.__visState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => window.__visState,
    });
  })()`);

  // With PLAID_LINK_MODE=hosted in Sandbox, Add account goes straight to the Open Plaid step.
  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-open-tab'))`);
  await pressEnterOn(cdp, '#link-open-tab');
  await cdp.send('Page.bringToFront');
  await cdp.waitFor(`Boolean(document.getElementById('link-wait-status'))`);

  const waitingRow = runtime.current.db.prepare(`SELECT id FROM link_sessions WHERE kind = 'new' AND status = 'pending'`).get();
  assert.ok(waitingRow);

  // Expect a real 3s poll within 4.5s (would fail if polling slowed to 30s).
  await cdp.waitFor(`window.__sessionPolls.length >= 1`, 5000);
  const pollsBeforeHide = await cdp.evalJs(`window.__sessionPolls.length`);

  // Hide the tab -> must make 0 polls across >3.8s!
  await cdp.evalJs(`window.__visState = 'hidden'`);
  await new Promise((r) => setTimeout(r, 3800));
  const pollsWhileHidden = await cdp.evalJs(`window.__sessionPolls.length`);
  assert.equal(pollsWhileHidden, pollsBeforeHide, 'waiting dialog must not poll while document is hidden');

  // Switch DB row to exchanging, then bring tab back to visible -> prompt poll and "Saving your bank…"!
  runtime.current.db.prepare(`UPDATE link_sessions SET status = 'exchanging' WHERE id = ?`).run(waitingRow.id);
  const beforeVisibleMs = Date.now();
  await cdp.evalJs(`(() => { window.__visState = 'visible'; document.dispatchEvent(new Event('visibilitychange')); })()`);
  await cdp.waitFor(`window.__sessionPolls.length > ${pollsWhileHidden}`, 5000);
  assert.ok(Date.now() - beforeVisibleMs < 5000, 'becoming visible must trigger an immediate poll');
  await cdp.waitFor(`document.getElementById('link-wait-status')?.textContent === 'Saving your bank…'`);

  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);

  // 3. Hosted Reconnect whose sync still reports ITEM_LOGIN_REQUIRED -> waiting dialog shows sync help alert!
  await cdp.evalJs(`openLink(${brokenConnId})`);
  await cdp.waitFor(`Boolean(document.getElementById('link-open-tab'))`);
  await pressEnterOn(cdp, '#link-open-tab');
  await cdp.send('Page.bringToFront');
  await cdp.waitFor(`Boolean(document.getElementById('link-check-btn'))`);

  const updRow = runtime.current.db
    .prepare(`SELECT id, link_token FROM link_sessions WHERE kind = 'update' AND connection_id = ? AND status = 'pending'`)
    .get(brokenConnId);
  assert.ok(updRow);
  sessionAnswers.set(updRow.link_token, {
    started: true,
    results: [],
    lastFinishedAt: '2026-12-10T20:10:00Z',
    lastExit: null,
  });

  await pressEnterOn(cdp, '#link-check-btn');
  await cdp.waitFor(`Boolean(document.getElementById('link-wait-note') && !document.getElementById('link-wait-note').hidden)`);
  const waitSyncAlert = await cdp.evalJs(`({
    role: document.querySelector('#link-wait-note [role]')?.getAttribute('role'),
    text: document.getElementById('link-wait-note').textContent,
  })`);
  assert.equal(waitSyncAlert.role, 'alert');
  assert.match(waitSyncAlert.text, /sign in again/i, 'waiting dialog must show sync help when Reconnect sync fails');

  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
});


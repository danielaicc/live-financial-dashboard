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

async function focusElement(cdp, selector) {
  await cdp.evalJs(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Missing ' + ${JSON.stringify(selector)}); el.focus(); })()`
  );
  await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
}

async function pressEnterOn(cdp, selector) {
  await focusElement(cdp, selector);
  await cdp.pressKey('Enter', 'Enter', 13);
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
    fs.rmSync(dir, { recursive: true, force: true });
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

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-h4-cdp-' });
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('link-btn') && !document.getElementById('link-btn').hidden)`);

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

  // 2. Clicking Reconnect inside the agreement dialog opens an update session (no new slot!).
  await pressEnterOn(cdp, '#link-reconnect-offer [data-reconnect-id]');
  await cdp.waitFor(`window.__openedHandlers.length === 1 && window.__openedHandlers[0].opened === true`);
  const updateToken = await cdp.evalJs(`window.__openedHandlers[0].opts.token`);
  assert.match(updateToken, /^link-production-update-/);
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
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const remoteBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
  hostedBaseUrl = `${base}/icon.svg#`;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-fb-cdp-' });

  // 1. Test embedded fallbacks on localhost (Sandbox mode -> opens directly without agreement dialog).
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('link-btn') && !document.getElementById('link-btn').hidden)`);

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

  // Script load failure (ad blocker / filtered network) -> offers same session in a new tab!
  await pressEnterOn(cdp, '#link-cancel-btn');
  await cdp.waitFor(`!document.getElementById('link-dlg')?.open`);
  await cdp.send('Page.reload', {});
  await cdp.waitFor(`Boolean(document.getElementById('link-btn') && !document.getElementById('link-btn').hidden)`);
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

  // 2. Test H2 sturdy in-page complete surviving reload AND 401 sign-in on remote port!
  await cdp.send('Page.navigate', { url: `${remoteBase}/login.html` });
  await cdp.waitFor(`Boolean(document.getElementById('password'))`);
  await focusElement(cdp, '#password');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`location.pathname === '/' && Boolean(document.getElementById('nav'))`);

  // Go to Settings and stub Plaid SDK + intercept first complete request as 503 via fetch wrapper.
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(`Boolean(document.getElementById('link-btn') && !document.getElementById('link-btn').hidden)`);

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
  await cdp.send('Page.reload', {});
  await cdp.waitFor(`sessionStorage.getItem('pfdPendingLinkComplete') === null`, 15_000);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Linked:')`, 15_000);
  assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 1, 'bank must be linked after reload');

  // Now test survival across a forced 401 sign-in!
  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(`Boolean(document.getElementById('link-btn') && !document.getElementById('link-btn').hidden)`);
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

  // Revoke all server web sessions so the page's /complete gets 401!
  runtime.current.webLogin.revokeAll();
  await cdp.evalJs(`window.__plaidOpts.onSuccess('pub-survive-401', { link_session_id: 'att-survive-401' })`);
  await cdp.waitFor(`location.pathname === '/login.html'`, 10_000);

  // Entry MUST still be in sessionStorage while on /login.html!
  const storedOnLogin = await cdp.evalJs(`JSON.parse(sessionStorage.getItem('pfdPendingLinkComplete') || 'null')`);
  assert.equal(storedOnLogin?.publicToken, 'pub-survive-401');
  assert.equal(storedOnLogin?.attemptId, 'att-survive-401');

  // Sign back in -> boot() automatically delivers the saved completion and clears sessionStorage!
  await focusElement(cdp, '#password');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`location.pathname === '/'`, 10_000);
  await cdp.waitFor(`sessionStorage.getItem('pfdPendingLinkComplete') === null`, 15_000);
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('Linked:')`, 15_000);
  assert.equal(
    runtime.current.db.prepare(`SELECT COUNT(*) FROM link_sessions WHERE attempt_id = 'att-survive-401' AND status = 'linked'`).pluck().get(),
    1,
    'attempt saved across 401 sign-in redirect must be linked'
  );
});

test('PR-09 (Browser): H8 link-done.html (all 5 states incl. signed-out 401 and saving poll) + H7 Advanced wizard section (linkMode, redirectUri, redirectUriRejected)', { timeout: 60_000 }, async (t) => {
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
      inner.createLinkToken = async (opts = {}) => {
        if (rejectRedirectOnce && cfg.redirectUri && !opts.omitRedirectUri) {
          throw new PlaidApiError('INVALID_FIELD', 'redirect_uri is not configured in the Plaid Dashboard', 'INVALID_REQUEST');
        }
        return origCreate(opts);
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
    fs.rmSync(dir, { recursive: true, force: true });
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
    `INSERT INTO link_sessions (id, environment, kind, status, error_code, error_message, created_at, expires_at, finished_at)
     VALUES ('h8-failed', 'sandbox', 'new', 'failed', 'LINK_NOT_SAVED', 'Plaid created this connection, but the dashboard could not save it in time.', datetime('now'), datetime('now', '+30 minutes'), datetime('now'))`
  ).run();
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
     VALUES ('h8-saving', 'sandbox', 'new', 'att-h8-saving', 'pub-h8-saving', 'exchanging', datetime('now'), datetime('now', '+30 minutes'))`
  ).run();

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-hl-h7h8-cdp-' });

  // 1. H8 signed out (401 on public port) -> shows ONLY "Go back to your dashboard tab." + Open dashboard + footer.
  await cdp.send('Page.navigate', { url: `${remoteBase}/link-done.html?s=h8-linked` });
  await cdp.waitFor(`document.getElementById('link-done-message')?.textContent === 'Go back to your dashboard tab.'`);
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

  // 2. H8 signed in (local port): check linked, left, failed, missing, and saving->linked polling.
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-linked` });
  await cdp.waitFor(`(document.getElementById('link-done-message')?.textContent || '').includes('Your bank is connected')`);

  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-left` });
  await cdp.waitFor(`(document.getElementById('link-done-message')?.textContent || '').includes('You left Plaid before finishing')`);

  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-failed` });
  await cdp.waitFor(`(document.getElementById('link-done-message')?.textContent || '').includes('could not save it in time')`);

  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=does-not-exist` });
  await cdp.waitFor(`document.getElementById('link-done-message')?.textContent === 'Go back to your dashboard tab.'`);

  // Saving state -> shows "Saving your bank…", then automatically updates to connected when DB finishes!
  await cdp.send('Page.navigate', { url: `${localBase}/link-done.html?s=h8-saving` });
  await cdp.waitFor(`document.getElementById('link-done-message')?.textContent === 'Saving your bank…'`);
  db.prepare(`UPDATE link_sessions SET status = 'linked', public_token = NULL, finished_at = datetime('now') WHERE id = 'h8-saving'`).run();
  await cdp.waitFor(`(document.getElementById('link-done-message')?.textContent || '').includes('Your bank is connected')`, 10_000);

  // 3. H7 Advanced section in Plaid wizard (linkMode, redirectUri, and redirectUriRejected fallback + alert).
  await cdp.send('Page.navigate', { url: `${localBase}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('wiz-advanced-details'))`);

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

  // Turning off "I have added it" clears redirectUri and removes the rejection warning!
  await focusElement(cdp, '#wiz-redirect-toggle');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`document.getElementById('wiz-redirect-rejected') === null && document.getElementById('wiz-redirect-toggle')?.checked === false`);
});

test('PR-09 (Browser, Live Demo): Add account shows the exact turned-off message and capabilities.linkSessions is false', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const out = mkTmpDir('pfd-demo-ui-');
  execFileSync(process.execPath, [path.join(ROOT_DIR, 'demo/build.mjs'), out], { stdio: 'pipe' });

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
    fs.rmSync(out, { recursive: true, force: true });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const demoBase = `http://127.0.0.1:${server.address().port}`;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-demo-cdp-' });
  await cdp.send('Page.navigate', { url: `${demoBase}/#/settings` });
  await cdp.waitFor(`Boolean(document.getElementById('link-btn') && !document.getElementById('link-btn').hidden)`, 15_000);

  const demoCaps = await cdp.evalJs(`fetch('/api/status').then((r) => r.json()).then((d) => d.capabilities)`);
  assert.deepEqual(
    demoCaps,
    { plaidSetup: false, linkSessions: true, password: false, diagnostics: false, backups: false },
    'live demo must declare only its tiny linkSessions route group (architecture D12)'
  );

  await pressEnterOn(cdp, '#link-btn');
  await cdp.waitFor(`(document.getElementById('toasts')?.textContent || '').includes('turned off in this demo')`, 10_000);
  const toast = await cdp.evalJs(`document.getElementById('toasts').textContent`);
  assert.match(toast, /Linking a real bank is turned off in this demo/i);
});

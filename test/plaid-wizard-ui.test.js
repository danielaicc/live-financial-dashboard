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

test('PR-07 (Browser): 7-step Plaid setup wizard works end-to-end without restart or .env, handles wrong-env secret, empties secret inputs, shows practice banner and usage line, and opens Plaid Link', { timeout: 45_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir();
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-wizard-7890abcd',
    sandboxSecret: 'sb-secret-wizard-111111111111',
    productionSecret: 'pr-secret-wizard-222222222222',
  });

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  const cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-cdp-' });
  t.after(async () => {
    await cdp.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  try {
    await runtime.start();
    const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

    await cdp.send('Page.navigate', { url: `${base}/#/settings` });
    await cdp.waitFor(
      `(() => { const w = document.getElementById('plaid-wizard'); return Boolean(w && document.getElementById('wiz-sb-secret')); })()`
    );

    // No text in the page should tell the user to edit .env to link banks.
    const initialCheck = await cdp.evalJs(`({
      pageText: document.querySelector('.view[data-view="settings"]').textContent,
      linkBtnHidden: document.getElementById('link-btn').hidden,
      step3State: document.querySelector('.wizard-step[data-step="3"]')?.dataset.state,
      step4State: document.querySelector('.wizard-step[data-step="4"]')?.dataset.state,
      step6State: document.querySelector('.wizard-step[data-step="6"]')?.dataset.state,
      step7State: document.querySelector('.wizard-step[data-step="7"]')?.dataset.state,
    })`);
    assert.doesNotMatch(initialCheck.pageText, /\.env/i, 'settings page must not tell users to edit .env to link banks');
    assert.equal(initialCheck.linkBtnHidden, true, 'Add account must be hidden until real banks are turned on');
    assert.equal(initialCheck.step3State, 'current');
    assert.equal(initialCheck.step4State, 'locked');
    assert.equal(initialCheck.step6State, 'locked');
    assert.equal(initialCheck.step7State, 'locked');

    // 1. Paste the Production secret into Step 3 (Sandbox) -> specific wrong-environment message & secret field emptied!
    await cdp.evalJs(`(() => {
      const id = document.getElementById('wiz-sb-client-id');
      const sec = document.getElementById('wiz-sb-secret');
      id.value = ${JSON.stringify(fakeAcct.account.clientId)};
      sec.value = ${JSON.stringify(fakeAcct.account.productionSecret)};
      document.getElementById('wiz-sb-save').click();
    })()`);
    await cdp.waitFor(
      `(() => { const h = document.querySelector('.wizard-step[data-step="3"] .wizard-help'); return Boolean(h && h.textContent.includes('Production secret')); })()`
    );
    const wrongEnvState = await cdp.evalJs(`({
      helpText: document.querySelector('.wizard-step[data-step="3"] .wizard-help')?.textContent || '',
      secretVal: document.getElementById('wiz-sb-secret')?.value ?? null,
    })`);
    assert.match(wrongEnvState.helpText, /That is your Production secret/i);
    assert.equal(wrongEnvState.secretVal, '', 'Sandbox secret input must empty itself after sending');

    // 2. Paste valid Sandbox keys -> checklist passes, secret empties, Saved + last 4 shown, Step 5/6 unlock!
    await cdp.evalJs(`(() => {
      document.getElementById('wiz-sb-client-id').value = ${JSON.stringify(fakeAcct.account.clientId)};
      document.getElementById('wiz-sb-secret').value = ${JSON.stringify(fakeAcct.account.sandboxSecret)};
      document.getElementById('wiz-sb-save').click();
    })()`);
    await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-saved'))`);

    const sbSavedState = await cdp.evalJs(`({
      savedText: document.getElementById('wiz-sb-saved')?.textContent || '',
      checks: Array.from(document.querySelectorAll('.wizard-step[data-step="3"] .wizard-check')).map((li) => ({
        ok: li.classList.contains('ok'),
        text: li.textContent,
      })),
      secretVal: document.getElementById('wiz-sb-secret')?.value ?? '',
      step3State: document.querySelector('.wizard-step[data-step="3"]')?.dataset.state,
      step4State: document.querySelector('.wizard-step[data-step="4"]')?.dataset.state,
      step6State: document.querySelector('.wizard-step[data-step="6"]')?.dataset.state,
    })`);
    assert.match(sbSavedState.savedText, /Saved/i);
    assert.match(sbSavedState.savedText, /abcd/);
    assert.equal(sbSavedState.secretVal, '', 'Sandbox secret input must stay empty after save');
    assert.equal(sbSavedState.checks.length, 6);
    assert.ok(sbSavedState.checks.every((c) => c.ok), 'all 6 self-test checklist items must pass');
    assert.equal(sbSavedState.step3State, 'done');
    assert.equal(sbSavedState.step4State, 'optional');
    assert.equal(sbSavedState.step6State, 'current');

    // 3. Step 4: Switch to Practice mode -> practice banner appears with Back to my real data -> exit back to real data!
    await cdp.evalJs(`document.getElementById('wiz-try-practice').click()`);
    await cdp.waitFor(`(() => { const b = document.getElementById('practice-banner'); return Boolean(b && !b.hidden); })()`);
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

    await cdp.evalJs(`document.getElementById('practice-back-btn').click()`);
    await cdp.waitFor(`(() => { const b = document.getElementById('practice-banner'); return Boolean(b && b.hidden); })()`);

    // 4. Step 5: collapsed "I am on a paid plan" section exists with all 5 steps.
    const paidSummary = await cdp.evalJs(`({
      open: document.getElementById('wiz-paid-details').open,
      items: document.querySelectorAll('#wiz-paid-details li').length,
    })`);
    assert.equal(paidSummary.open, false);
    assert.equal(paidSummary.items, 5);

    // 5. Step 6: Paste Production secret -> Check and save -> verified, secret input empties, Step 7 becomes current!
    await cdp.evalJs(`(() => {
      document.getElementById('wiz-pr-secret').value = ${JSON.stringify(fakeAcct.account.productionSecret)};
      document.getElementById('wiz-pr-save').click();
    })()`);
    await cdp.waitFor(`Boolean(document.getElementById('wiz-pr-saved'))`);
    const prSavedState = await cdp.evalJs(`({
      step6State: document.querySelector('.wizard-step[data-step="6"]')?.dataset.state,
      step7State: document.querySelector('.wizard-step[data-step="7"]')?.dataset.state,
      secretVal: document.getElementById('wiz-pr-secret')?.value ?? '',
      goLiveDisabled: document.getElementById('wiz-go-live-btn')?.disabled,
    })`);
    assert.equal(prSavedState.step6State, 'done');
    assert.equal(prSavedState.step7State, 'current');
    assert.equal(prSavedState.secretVal, '', 'Production secret input must empty itself after sending');
    assert.equal(prSavedState.goLiveDisabled, true, 'Turn on real banks must stay disabled until backup & ack are chosen');

    // 6. Step 7: Make a backup now, tick lifetime-limit ack, click Turn on real banks -> Add account & usage line appear!
    await cdp.evalJs(`document.getElementById('wiz-backup-btn').click()`);
    await cdp.waitFor(`(() => (document.getElementById('wiz-backup-status')?.textContent || '').includes('.db'))()`);

    await cdp.evalJs(`(() => {
      const ack = document.getElementById('wiz-ack-limit');
      ack.click();
      document.getElementById('wiz-go-live-btn').click();
    })()`);
    await cdp.waitFor(
      `(() => !document.getElementById('link-btn').hidden && !document.getElementById('plaid-usage').hidden)()`
    );

    const liveState = await cdp.evalJs(`({
      usageText: document.getElementById('plaid-usage').textContent,
      usageHref: document.querySelector('#plaid-usage a')?.href || '',
      badge: document.getElementById('env-badge').textContent,
      linkBtnVisible: !document.getElementById('link-btn').hidden,
    })`);
    assert.match(liveState.usageText, /This dashboard has used 0 of 10/);
    assert.match(liveState.usageText, /Plaid.*own count/i);
    assert.equal(liveState.usageHref, 'https://dashboard.plaid.com/overview');
    assert.equal(liveState.badge, 'Real accounts');
    assert.equal(liveState.linkBtnVisible, true);

    // 7. Click Add account -> confirm real-bank dialog -> reaches Plaid Link window with real token, no restart!
    const linkOpened = await cdp.evalJs(`(async () => {
      let openedToken = null;
      window.Plaid = {
        create(opts) {
          return {
            open() {
              openedToken = opts.token;
            },
          };
        },
      };
      document.getElementById('link-btn').click();
      for (let i = 0; i < 40; i++) {
        if (document.getElementById('ask').open) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      document.getElementById('ask-ok').click();
      for (let i = 0; i < 60; i++) {
        if (openedToken) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      return openedToken;
    })()`);
    assert.ok(typeof linkOpened === 'string' && linkOpened.startsWith('link-'), `expected Plaid Link to open with a link token (got ${linkOpened})`);
  } finally {
    await cdp.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-07 (Browser, D9 step-up): replacing a key from another device >15 min after sign-in prompts for password in place and saves without retyping the key', { timeout: 30_000 }, async (t) => {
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
      // Accept both the initial and the rotated Sandbox secret for this client_id.
      if (cfg.clientId === fakeAcct.account.clientId && cfg.secret === rotatedSandboxSecret && cfg.env === 'sandbox') {
        return fakeAcct.factory({ ...cfg, secret: fakeAcct.account.sandboxSecret });
      }
      return fakeAcct.factory(cfg);
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  const cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-stepup-cdp-' });
  t.after(async () => {
    await cdp.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  try {
    // Pre-save initial Sandbox keys so replacing them requires D9 step-up on the public listener.
    runtime.store.update((s) => {
      s.plaid.clientId = fakeAcct.account.clientId;
      s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
      s.plaid.verifiedAt.sandbox = '2026-12-04T13:00:00Z';
      s.plaid.products.sandbox = { transactions: 'ok', liabilities: 'ok' };
    });

    await runtime.start();
    const publicBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

    // Sign in on the public (remote-device) listener via the login page.
    await cdp.send('Page.navigate', { url: `${publicBase}/login.html` });
    await cdp.waitFor(`Boolean(document.querySelector('input[type="password"]'))`);
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('input[type="password"]');
      inp.value = ${JSON.stringify(password)};
      document.querySelector('form').requestSubmit();
    })()`);
    await cdp.waitFor(`location.pathname === '/' && Boolean(document.getElementById('nav'))`);

    // Age the session past 15 minutes so overwriting a saved key triggers 403 REAUTH_REQUIRED.
    clockMs += 20 * 60 * 1000;

    await cdp.send('Page.navigate', { url: `${publicBase}/#/settings` });
    await cdp.waitFor(`Boolean(document.getElementById('wiz-sb-manage'))`);

    // Expand "Replace or remove Sandbox keys", paste the rotated secret, click Check and save.
    await cdp.evalJs(`(() => {
      document.getElementById('wiz-sb-manage').open = true;
      document.getElementById('wiz-sb-client-id').value = ${JSON.stringify(fakeAcct.account.clientId)};
      document.getElementById('wiz-sb-secret').value = ${JSON.stringify(rotatedSandboxSecret)};
      document.getElementById('wiz-sb-save').click();
    })()`);

    // In-place password prompt must appear!
    await cdp.waitFor(
      `(() => { const d = document.getElementById('ask'); return Boolean(d && d.open && document.getElementById('ask-title').textContent.includes('password')); })()`
    );
    // Secret input must already be empty while waiting for step-up.
    const secretDuringPrompt = await cdp.evalJs(`document.getElementById('wiz-sb-secret')?.value ?? ''`);
    assert.equal(secretDuringPrompt, '');

    // Enter password in the step-up prompt and click Continue -> rotated secret saves WITHOUT retyping!
    await cdp.evalJs(`(() => {
      const pw = document.querySelector('#ask-fields input[type="password"]');
      pw.value = ${JSON.stringify(password)};
      document.getElementById('ask-ok').click();
    })()`);

    // Wait until the rotated secret is persisted in settings.json.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (runtime.store.read().plaid.secrets.sandbox === rotatedSandboxSecret) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(
      runtime.store.read().plaid.secrets.sandbox,
      rotatedSandboxSecret,
      'rotated Sandbox secret must save automatically after step-up without retyping'
    );
  } finally {
    await cdp.close();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-07 (Browser): connections list shows plain-language status_text/error_help as text (XSS-safe), env-managed wizard is read-only with 0 inputs, and wizard hides without capability', { timeout: 30_000 }, async (t) => {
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
  const noSetupServer = await new Promise((resolve) => {
    const s = noSetupApp.listen(0, '127.0.0.1', () => resolve(s));
  });

  const cdp = await createCdpClient(chromePath, { prefix: 'pfd-wiz-misc-cdp-' });
  t.after(async () => {
    await cdp.close();
    await rtEnv.stop();
    noSetupServer.close();
    noSetupDb.close();
    fs.rmSync(dirEnv, { recursive: true, force: true });
  });

  try {
    await rtEnv.start();
    // Seed a bank with ITEM_NOT_FOUND and a second bank with HTML/XSS payload in institution_name & error_code.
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
      xssFlag: window.__xss ?? null,
    })`);
    assert.equal(envView.lockedText, 'Your keys are set in your .env file.');
    assert.equal(envView.wizardInputs, 0, 'env-managed wizard must render zero input fields');
    assert.match(envView.connectionsText, /This connection no longer matches your Plaid keys/);
    assert.match(envView.connectionsText, /different Plaid account/i);
    assert.doesNotMatch(envView.connectionsText, /Error:\s*ITEM_NOT_FOUND/, 'must show plain words instead of Error: CODE');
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
  } finally {
    await cdp.close();
    await rtEnv.stop();
    noSetupServer.close();
    noSetupDb.close();
    fs.rmSync(dirEnv, { recursive: true, force: true });
  }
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

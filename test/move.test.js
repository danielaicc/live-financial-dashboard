// Moving to another copy: the data, the bank keys and the password go along
// in one encrypted file, and only when the person asked for that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime.js';
import { createSettingsStore } from '../src/settings/store.js';
import { verifyPasswordRecord } from '../src/settings/password.js';
import { decryptBackupEnvelope, encryptPortableSnapshot } from '../src/services/backupPortable.js';
import { applyMoveSetup, collectMoveSetup, planMoveSetup, readMoveSetup } from '../src/services/moveSetup.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const PASS = 'a long moving passphrase';
const PASSWORD = 'docker-password-1234';
const SIMPLEFIN = 'https://user:MOVE-SECRET@beta-bridge.simplefin.org/simplefin';

async function copy(t, env = {}, settings = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-move-'));
  const store = createSettingsStore(dir);
  if (settings) store.update(settings);
  const clients = [];
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false', ...env },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => {
      if (clients.fail) throw new Error('no client');
      clients.push(c);
      return createFakePlaid({ env: c.env, enabled: c.enabled });
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  let cookie = null;
  const post = async (url, body) =>
    fetch(base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
      redirect: 'manual',
    });
  const signIn = async (password) => {
    const res = await post('/login', { password });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? null;
    return res.status;
  };
  return { runtime, store, base, post, signIn, dir, clients };
}

/** Like Docker: keys and password in .env, and every page behind the sign-in. */
async function dockerCopy(t) {
  const from = await copy(
    t,
    {
      REQUIRE_LOGIN: 'true',
      APP_PASSWORD: PASSWORD,
      PLAID_CLIENT_ID: '64move0123456789abcdef01',
      PLAID_SECRET: 'MOVE-PLAID-SECRET',
      PLAID_ENV: 'production',
    },
    (s) => {
      s.simplefin.accessUrl = SIMPLEFIN;
      s.rentcast.apiKey = 'MOVE-RENTCAST';
      s.updates.githubToken = 'github-stays-here';
      s.web.publicUrl = null;
    }
  );
  from.runtime.current.db.exec(`
    INSERT INTO connections (id, provider, environment, provider_item_id, access_token, institution_name)
      VALUES (1, 'plaid', 'production', 'item-move', 'access-move', 'Move Bank');
    INSERT INTO accounts (id, connection_id, provider_account_id, name, type, kind)
      VALUES (1, 1, 'acct-move', 'Checking', 'depository', 'asset');
    INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description)
      VALUES (1, 'plaid', 'tx-move', '2026-12-05', -4200, 'Bookstore');`);
  assert.equal(await from.signIn(PASSWORD), 200);
  return from;
}

test('a move from Docker to the desktop app brings the data, bank keys and password', { timeout: 40_000 }, async (t) => {
  const from = await dockerCopy(t);

  // An ordinary backup still leaves every key out.
  const plain = Buffer.from(await (await from.post('/api/backups/download', { passphrase: PASS, format: 'portable' })).arrayBuffer());
  const plainBackup = await decryptBackupEnvelope(plain, PASS);
  assert.equal(plainBackup.snapshot.setup, undefined);
  assert.doesNotMatch(JSON.stringify(plainBackup.snapshot), /MOVE-/);

  // Keys never leave without a passphrase.
  const bare = await from.post('/api/backups/download', { includeSetup: true, unencrypted: true, acknowledgedWarning: true });
  assert.equal(bare.status, 400);
  assert.equal((await from.post('/api/backups/download', { includeSetup: true, passphrase: 'short' })).status, 400);

  const res = await from.post('/api/backups/download', { passphrase: PASS, includeSetup: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /finance-move-.*\.pfdbak/);
  const file = Buffer.from(await res.arrayBuffer());
  assert.doesNotMatch(file.toString('latin1'), /MOVE-|docker-password/);
  const inside = JSON.stringify((await decryptBackupEnvelope(file, PASS)).snapshot);
  assert.doesNotMatch(inside, /docker-password|github-stays-here/, 'the password goes as a hash, and the update token stays');

  const to = await copy(t);
  const source = { dataBase64: file.toString('base64'), passphrase: PASS };
  const seen = await (await to.post('/api/backups/inspect', source)).text();
  assert.doesNotMatch(seen, /MOVE-/, 'the preview names the keys without showing them');
  assert.deepEqual(JSON.parse(seen).preview.setup, { take: ['plaid', 'simplefin', 'rentcast', 'password'], keep: [] });

  const done = await to.post('/api/backups/restore', { ...source, confirm: true });
  const doneText = await done.text();
  assert.equal(done.status, 200, doneText);
  assert.doesNotMatch(doneText, /MOVE-/);

  const cfg = to.runtime.current.config;
  assert.equal(cfg.plaid.enabled, true, 'Plaid works without entering the keys again');
  assert.equal(cfg.plaid.secret, 'MOVE-PLAID-SECRET');
  assert.equal(cfg.plaid.env, 'production');
  assert.equal(cfg.plaid.connectionLimit, 0, 'the same limit as before');
  assert.equal(to.clients.at(-1).secret, 'MOVE-PLAID-SECRET', 'the running app uses them right away');
  assert.equal(to.store.read().simplefin.accessUrl, SIMPLEFIN);
  assert.equal(to.store.read().rentcast.apiKey, 'MOVE-RENTCAST');
  assert.equal(to.store.read().updates.githubToken, null);
  assert.equal(to.runtime.current.db.prepare('SELECT access_token FROM connections').pluck().get(), 'access-move');
  assert.equal(to.runtime.current.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);
  assert.equal(cfg.web.hasPassword, true);
  assert.equal(await verifyPasswordRecord(PASSWORD, to.store.read().password), true, 'the same password signs in');
  assert.equal(await verifyPasswordRecord('not-the-password-12', to.store.read().password), false);
});

test('a copy keeps its own password and the keys set in its environment', { timeout: 40_000 }, async (t) => {
  const from = await dockerCopy(t);
  const file = Buffer.from(await (await from.post('/api/backups/download', { passphrase: PASS, includeSetup: true })).arrayBuffer());
  const to = await copy(t, {
    REQUIRE_LOGIN: 'true',
    APP_PASSWORD: 'the-other-password-99',
    PLAID_CLIENT_ID: '64other123456789abcdef01',
    PLAID_SECRET: 'other-secret',
    PLAID_ENV: 'production',
  });
  assert.equal(await to.signIn('the-other-password-99'), 200);
  const res = await to.post('/api/backups/restore', { dataBase64: file.toString('base64'), passphrase: PASS, confirm: true });
  assert.deepEqual((await res.json()).setup, { take: ['simplefin', 'rentcast'], keep: ['plaid', 'password'] });
  assert.equal(to.runtime.current.config.plaid.secret, 'other-secret');
  assert.equal(to.store.read().plaid.clientId, null);
  assert.equal(to.store.read().password, null);
});

test('a restore that fails puts the previous keys back', { timeout: 40_000 }, async (t) => {
  const from = await dockerCopy(t);
  const file = Buffer.from(await (await from.post('/api/backups/download', { passphrase: PASS, includeSetup: true })).arrayBuffer());
  const to = await copy(t, {}, (s) => {
    s.rentcast.apiKey = 'mine';
  });
  to.clients.fail = true;
  const res = await to.post('/api/backups/restore', { dataBase64: file.toString('base64'), passphrase: PASS, confirm: true });
  assert.ok(res.status >= 500);
  const s = to.store.read();
  assert.deepEqual([s.rentcast.apiKey, s.simplefin.accessUrl, s.plaid.clientId, s.password], ['mine', null, null, null]);
  assert.equal((await fetch(`${to.base}/api/overview`)).status, 200);
});

test('the setup in a file is checked before anything is replaced', async (t) => {
  assert.equal(readMoveSetup(undefined), null);
  for (const bad of [
    'text',
    { version: 1, plaid: { clientId: 'x' } },
    { version: 1, plaid: { clientId: { a: 1 }, secrets: { production: 's' } } },
    { version: 1, simplefin: { accessUrl: 'http://example.com' } },
    { version: 1, password: { algo: 'plain', hash: 'x', salt: 'y' } },
  ]) assert.throws(() => readMoveSetup(bad), /damaged/, JSON.stringify(bad));
  assert.throws(() => readMoveSetup({ version: 2 }), /newer version/);
  const extra = readMoveSetup({ version: 1, rentcast: { apiKey: 'k', other: 1 }, mcp: { tokens: ['x'] } });
  assert.deepEqual(extra.rentcast, { apiKey: 'k', verifiedAt: null, monthlyCap: 45, autoRefresh: false });
  assert.equal('mcp' in extra, false);

  // Keys saved in the app keep their plan and checks.
  const store = createSettingsStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-move-unit-')));
  t.after(() => fs.rmSync(path.dirname(store.path), { recursive: true, force: true }));
  const saved = store.update((s) => {
    Object.assign(s.plaid, { clientId: 'abc', plan: 'trial', liveSince: '2026-12-01T00:00:00.000Z' });
    s.plaid.secrets.production = 'p';
  });
  const setup = collectMoveSetup(saved, { nowIso: '2027-01-01T00:00:00.000Z' });
  const draft = structuredClone(saved);
  draft.plaid.clientId = null;
  applyMoveSetup(draft, setup, planMoveSetup(setup));
  assert.deepEqual(draft, saved);

  // A file with damaged setup is refused, with the data left alone.
  const to = await copy(t);
  const snapshot = { format: 'pfd-backup-json-v2', mode: 'real', migrations: [], tables: { connections: [], accounts: [], transactions: [] }, setup: { version: 1, simplefin: {  accessUrl: 'ftp://x' } } };
  const bytes = await encryptPortableSnapshot(snapshot, PASS);
  const res = await to.post('/api/backups/restore', { dataBase64: bytes.toString('base64'), passphrase: PASS, confirm: true });
  assert.equal(res.status, 400);
  assert.equal(fs.readdirSync(path.join(to.dir)).includes('settings.json'), false);
});

test('browser: moving from one copy to another on screen', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;
  const from = await copy(t, {}, (s) => {
    s.simplefin.accessUrl = SIMPLEFIN;
  });
  const to = await copy(t);
  const cdp = await createCdpClient(chromePath, { prefix: 'pfd-move-cdp-', signal: t.signal });
  t.after(() => cdp.close());
  const ready = `document.getElementById('bkp-dl-move')?.offsetParent != null && document.getElementById('diagnostics-section')?.hidden === false`;
  const fill = (id, value) => cdp.evalJs(`document.getElementById('${id}').value = ${JSON.stringify(value)}`);

  await cdp.send('Page.navigate', { url: `${from.base}/#/settings` });
  await cdp.waitFor(ready);
  assert.equal(await cdp.evalJs(`document.getElementById('bkp-dl-move').checked`), false, 'off unless asked for');
  assert.equal(await cdp.evalJs(`document.getElementById('bkp-dl-move-note').hidden`), true);
  await cdp.evalJs(`(() => {
    window.__saved = null;
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { blob.arrayBuffer().then((b) => { window.__saved = btoa(String.fromCharCode(...new Uint8Array(b))); }); return make(blob); };
  })()`);
  await cdp.evalJs(`document.getElementById('bkp-dl-move').click()`);
  assert.equal(await cdp.evalJs(`document.getElementById('bkp-dl-move-note').hidden`), false);
  await fill('bkp-dl-pass', PASS);
  await fill('bkp-dl-confirm', PASS);
  await cdp.evalJs(`document.getElementById('bkp-dl-btn').click()`);
  await cdp.waitFor(`window.__saved && (document.getElementById('bkp-notice')?.textContent || '').includes('Ready to move')`);
  const saved = await cdp.evalJs('window.__saved');

  await cdp.send('Page.navigate', { url: `${to.base}/#/settings` });
  await cdp.waitFor(`location.port === '${new URL(to.base).port}' && ${ready}`);
  await cdp.evalJs(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob('${saved}'), (c) => c.charCodeAt(0))], 'finance-move.pfdbak'));
    const input = document.getElementById('bkp-file');
    input.files = data.files;
    return input.onchange({ target: input });
  })()`);
  await fill('bkp-restore-pass', PASS);
  await cdp.evalJs(`document.getElementById('bkp-inspect-btn').click()`);
  await cdp.waitFor(`(document.getElementById('bkp-preview')?.textContent || '').includes('Also brings your SimpleFIN connection.')`);
  await cdp.evalJs(`document.getElementById('bkp-confirm-restore-btn').click()`);
  await cdp.waitFor(`(document.getElementById('bkp-notice')?.textContent || '').includes('Also moved your SimpleFIN connection.')`);
  assert.equal(to.store.read().simplefin.accessUrl, SIMPLEFIN);
});

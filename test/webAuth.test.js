import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createWebLogin } from '../src/webAuth.js';
import { loadConfig } from '../src/config.js';
import { createFakePlaid } from './fake-plaid.js';

const PASSWORD = 'abcde-fghjk-mnpqr-stuvw-xyz23';
let ctx;

before(async () => {
  const db = openDatabase(':memory:');
  let publicPort;
  const webLogin = createWebLogin({ db, password: PASSWORD, publicPort: () => publicPort });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'sandbox' }), webLogin, allowedHosts: [] });
  const listen = () => new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const local = await listen();
  const remote = await listen();
  publicPort = remote.address().port;
  ctx = {
    db,
    local,
    remote,
    localBase: `http://127.0.0.1:${local.address().port}`,
    remoteBase: `http://127.0.0.1:${publicPort}`,
  };
});
after(() => {
  ctx.local.close();
  ctx.remote.close();
});

const json = (body, extra = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...extra },
  body: JSON.stringify(body),
});

test('this Mac (local port) needs no sign-in', async () => {
  const res = await fetch(`${ctx.localBase}/api/status`);
  assert.equal(res.status, 200);
  assert.deepEqual(await (await fetch(`${ctx.localBase}/api/session`)).json(), { remote: false, signedIn: true });
});

test('public port blocks pages and API until signed in', async () => {
  assert.equal((await fetch(`${ctx.remoteBase}/api/status`)).status, 401);
  assert.equal((await fetch(`${ctx.remoteBase}/api/link/sessions`, json({}))).status, 401);
  const page = await fetch(`${ctx.remoteBase}/`, { redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/login.html');
  assert.equal((await fetch(`${ctx.remoteBase}/login.html`)).status, 200);
  assert.equal((await fetch(`${ctx.remoteBase}/login.js`)).status, 200);
  assert.equal((await fetch(`${ctx.remoteBase}/link-done.html?s=abc`)).status, 200);
  assert.equal((await fetch(`${ctx.remoteBase}/link-done.js`)).status, 200);
});

test('a fake Host header does not skip sign-in', async () => {
  const res = await fetch(`${ctx.remoteBase}/api/status`, { headers: { Host: 'localhost' } });
  assert.equal(res.status, 401);
});

test('wrong password is refused; right one gives a working session; sign-out ends it', async () => {
  const bad = await fetch(`${ctx.remoteBase}/login`, json({ password: 'nope' }, { 'X-Forwarded-For': '203.0.113.9' }));
  assert.equal(bad.status, 401);

  const good = await fetch(`${ctx.remoteBase}/login`, json({ password: PASSWORD }));
  assert.equal(good.status, 200);
  const setCookie = good.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(';')[0];

  const ok = await fetch(`${ctx.remoteBase}/api/status`, { headers: { Cookie: cookie } });
  assert.equal(ok.status, 200);
  const stored = ctx.db.prepare('SELECT token_hash FROM web_sessions').pluck().all();
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0], cookie.split('=')[1], 'only a hash is stored');

  await fetch(`${ctx.remoteBase}/logout`, json({}, { Cookie: cookie }));
  assert.equal((await fetch(`${ctx.remoteBase}/api/status`, { headers: { Cookie: cookie } })).status, 401);
});

test('too many wrong passwords locks that visitor out', async () => {
  const who = { 'X-Forwarded-For': '198.51.100.7' };
  for (let i = 0; i < 10; i++) {
    assert.equal((await fetch(`${ctx.remoteBase}/login`, json({ password: 'wrong' }, who))).status, 401);
  }
  assert.equal((await fetch(`${ctx.remoteBase}/login`, json({ password: PASSWORD }, who))).status, 429);
});

test('WEB_PUBLIC_URL needs https and a password, and its host is allowed', () => {
  const base = { PLAID_CLIENT_ID: 'id', PLAID_SECRET: 's' };
  assert.throws(() => loadConfig({ ...base, WEB_PUBLIC_URL: 'https://x.example.com' }, { loadDotenv: false }), /password/);
  assert.throws(
    () => loadConfig({ ...base, APP_PASSWORD: PASSWORD, WEB_PUBLIC_URL: 'http://x.example.com' }, { loadDotenv: false }),
    /https/
  );
  const c = loadConfig({ ...base, APP_PASSWORD: PASSWORD, WEB_PUBLIC_URL: 'https://X.example.com:8443/' }, { loadDotenv: false });
  assert.equal(c.web.enabled, true);
  assert.equal(c.web.port, 3200);
  assert.ok(c.allowedHosts.includes('x.example.com'));
  assert.equal(loadConfig(base, { loadDotenv: false }).web.enabled, false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { compareVersions, createUpdateChecker, readPackageInfo } from '../src/updates.js';
import { createFakePlaid } from './fake-plaid.js';

const release = (tag) => async () => ({ ok: true, json: async () => ({ tag_name: tag }) });

test('compareVersions orders versions by number, not by text', () => {
  assert.equal(compareVersions('1.10.0', '1.9.3'), 1);
  assert.equal(compareVersions('v1.2.0', '1.2'), 0);
  assert.equal(compareVersions('1.2.3', '2.0.0'), -1);
});

test('package.json names the version and the repository releases come from', () => {
  const info = readPackageInfo();
  assert.match(info.version, /^\d+\.\d+\.\d+$/);
  assert.match(info.repo, /^[\w.-]+\/[\w.-]+$/);
});

test('update checker reports a newer release and asks at most once a day', async () => {
  let calls = 0;
  let time = 1_000_000_000;
  const fetchImpl = async (url) => {
    calls += 1;
    assert.equal(url, 'https://api.github.com/repos/someone/app/releases/latest');
    return release('v1.3.0')();
  };
  const checker = createUpdateChecker({ currentVersion: '1.2.0', repo: 'someone/app', fetchImpl, now: () => time });
  assert.equal(checker.status().updateAvailable, false); // nothing known yet; starts the first check
  await checker.refresh();
  const s = checker.status();
  assert.deepEqual([s.updateAvailable, s.latest, s.current], [true, '1.3.0', '1.2.0']);
  assert.equal(s.url, 'https://github.com/someone/app/releases/tag/v1.3.0');
  assert.equal(s.cloudHost, null);
  assert.equal(createUpdateChecker({ currentVersion: '1.0.0', repo: 'someone/app', cloudHost: 'Render', fetchImpl: release('v1.0.0') }).status().cloudHost, 'Render');
  checker.status();
  assert.equal(calls, 1);
  time += 25 * 60 * 60 * 1000;
  checker.status();
  await checker.refresh();
  assert.equal(calls, 2);
});

test('update checker stays quiet when up to date, offline or turned off', async () => {
  const same = createUpdateChecker({ currentVersion: '1.3.0', repo: 'someone/app', fetchImpl: release('v1.3.0') });
  await same.refresh();
  assert.equal(same.status().updateAvailable, false);

  const offline = createUpdateChecker({ currentVersion: '1.0.0', repo: 'someone/app', fetchImpl: async () => { throw new Error('offline'); } });
  await offline.refresh();
  assert.equal(offline.status().updateAvailable, false);

  let called = false;
  const off = createUpdateChecker({ currentVersion: '1.0.0', repo: 'someone/app', enabled: false, fetchImpl: async () => { called = true; } });
  await off.refresh();
  assert.deepEqual([off.status().checking, called], [false, false]);
});

test('GET /api/version answers with and without a checker', async () => {
  const serve = async (opts) => {
    const app = createApp({ db: openDatabase(':memory:'), plaid: createFakePlaid({ env: 'sandbox' }), ...opts });
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    try {
      return await (await fetch(`http://127.0.0.1:${server.address().port}/api/version`)).json();
    } finally {
      server.close();
    }
  };
  assert.equal((await serve({})).updateAvailable, false);
  const updates = createUpdateChecker({ currentVersion: '1.0.0', repo: 'someone/app', fetchImpl: release('v2.0.0') });
  await updates.refresh();
  assert.deepEqual((await serve({ updates })).latest, '2.0.0');
});

test('an existing database is backed up before an update changes it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
  const file = path.join(dir, 'finance.db');
  const backups = () => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : []);

  const db = openDatabase(file); // brand new: nothing to back up
  db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name) VALUES ('plaid','sandbox','i','t','Kept Bank')`).run();
  assert.deepEqual(backups(), []);
  // Pretend the newest migration has not run yet, as after installing an update.
  // (Undoes 012 by hand: when you add a migration, undo that one here instead.)
  const last = db.prepare('SELECT name FROM schema_migrations ORDER BY name DESC').pluck().get();
  db.prepare('DELETE FROM schema_migrations WHERE name = ?').run(last);
  db.exec(`DROP TABLE category_rules; DROP TABLE correction_history;
    ${['category_choice', 'user_category_primary', 'user_category_detailed', 'user_merchant_name', 'note', 'category_rule_id', 'rule_category_primary', 'rule_category_detailed', 'rule_merchant_name']
      .map((c) => `ALTER TABLE transactions DROP COLUMN ${c};`)
      .join(' ')}`);
  db.close();

  openDatabase(file).close();
  const made = backups();
  assert.equal(made.length, 1);
  assert.match(made[0], /^finance-\d{8}T\d{6}-before-012_corrections\.db$/);
  const copy = new Database(path.join(dir, 'backups', made[0]), { readonly: true });
  assert.equal(copy.prepare('SELECT institution_name FROM connections').pluck().get(), 'Kept Bank');
  copy.close();

  openDatabase(file).close(); // nothing new to apply: no second backup
  assert.equal(backups().length, 1);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('normalizeGithubRepo strips embedded credentials and resolveInstallContext maps every host', async () => {
  const { normalizeGithubRepo, resolveInstallContext } = await import('../src/updatesCore.js');

  assert.equal(normalizeGithubRepo('alice/my-fork'), 'alice/my-fork');
  assert.equal(normalizeGithubRepo('https://x-access-token:ghs_secret123@github.com/alice/my-fork.git'), 'alice/my-fork');
  assert.equal(normalizeGithubRepo('git@github.com:danielaicc/personal-finance-dashboard.git'), 'danielaicc/personal-finance-dashboard');
  assert.equal(normalizeGithubRepo('https://evil.example.com/alice/my-fork'), null);
  assert.equal(normalizeGithubRepo('javascript:alert(1)'), null);

  const cf = resolveInstallContext({
    cloudHost: 'Cloudflare Workers',
    upstreamRepo: 'danielaicc/live-financial-dashboard',
    deployRepo: 'alice/my-finance-fork',
  });
  assert.equal(cf.installMethod, 'cloudflare');
  assert.equal(cf.deployRepoUrl, 'https://github.com/alice/my-finance-fork');
  assert.equal(cf.syncActionsUrl, 'https://github.com/alice/my-finance-fork/actions');
  assert.equal(cf.manageUrl, 'https://dash.cloudflare.com/');

  const desktop = resolveInstallContext({ env: { PFD_INSTALL_METHOD: 'desktop' } });
  assert.equal(desktop.installMethod, 'desktop');

  const docker = resolveInstallContext({ env: { PFD_DOCKER: '1' } });
  assert.equal(docker.installMethod, 'docker');

  const render = resolveInstallContext({
    cloudHost: 'Render',
    env: { RENDER_SERVICE_ID: 'srv-abc123', RENDER_GIT_REPO_SLUG: 'alice/live-financial-dashboard' },
    upstreamRepo: 'danielaicc/live-financial-dashboard',
  });
  assert.equal(render.installMethod, 'render');
  assert.equal(render.manageUrl, 'https://dashboard.render.com/web/srv-abc123');
  assert.equal(render.deployRepoUrl, 'https://github.com/alice/live-financial-dashboard');

  const railway = resolveInstallContext({
    cloudHost: 'Railway',
    env: { RAILWAY_PROJECT_ID: 'proj_123', RAILWAY_GIT_REPO_OWNER: 'alice', RAILWAY_GIT_REPO_NAME: 'finance' },
    upstreamRepo: 'danielaicc/live-financial-dashboard',
  });
  assert.equal(railway.installMethod, 'railway');
  assert.equal(railway.manageUrl, 'https://railway.com/project/proj_123');
  assert.equal(railway.syncActionsUrl, 'https://github.com/alice/finance/actions');

  const fly = resolveInstallContext({ cloudHost: 'Fly.io', env: { FLY_APP_NAME: 'my-fin-app' } });
  assert.equal(fly.installMethod, 'fly');
  assert.equal(fly.manageUrl, 'https://fly.io/apps/my-fin-app');
});

test('GET /api/version?refresh=1 respects manual refresh cooldown and returns updated version', async () => {
  let nowMs = 1_750_000_000_000;
  let tag = 'v1.0.0';
  let calls = 0;
  const updates = createUpdateChecker({
    currentVersion: '1.0.0',
    repo: 'someone/app',
    now: () => nowMs,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, json: async () => ({ tag_name: tag }) };
    },
  });
  const app = createApp({ db: openDatabase(':memory:'), plaid: createFakePlaid({ env: 'sandbox' }), updates });
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await (await fetch(`${base}/api/version?refresh=1`)).json();
    assert.equal(r1.updateAvailable, false);
    assert.equal(calls, 1);

    // Immediate second refresh within 60s cooldown does not hammer GitHub.
    tag = 'v1.5.0';
    nowMs += 5_000;
    const r2 = await (await fetch(`${base}/api/version?refresh=1`)).json();
    assert.equal(r2.updateAvailable, false);
    assert.equal(calls, 1);

    // After cooldown expires, manual refresh fetches and reports the new version.
    nowMs += 65_000;
    const r3 = await (await fetch(`${base}/api/version?refresh=1`)).json();
    assert.equal(r3.updateAvailable, true);
    assert.equal(r3.latest, '1.5.0');
    assert.equal(calls, 2);
  } finally {
    server.close();
  }
});

test('browser UI: update banner pops up with platform-specific actions, dismisses per version, re-checks on demand, and has zero mobile overflow', { timeout: 60_000 }, async (t) => {
  const { createCdpClient, requireChrome } = await import('./cdp-helper.js');
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  let currentPayload = {
    current: '1.1.0',
    checking: true,
    latest: '1.2.0',
    updateAvailable: true,
    url: 'https://github.com/danielaicc/live-financial-dashboard/releases/tag/v1.2.0',
    releasesUrl: 'https://github.com/danielaicc/live-financial-dashboard/releases',
    cloudHost: 'Cloudflare Workers',
    installMethod: 'cloudflare',
    deployRepo: 'alice/personal-finance-dashboard',
    deployRepoUrl: 'https://github.com/alice/personal-finance-dashboard',
    syncActionsUrl: 'https://github.com/alice/personal-finance-dashboard/actions',
    manageUrl: 'https://dash.cloudflare.com/',
    checkedAt: '2026-12-24T00:00:00.000Z',
  };
  let refreshCalls = 0;
  const updates = {
    status: () => currentPayload,
    refresh: async () => { refreshCalls += 1; },
  };

  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }), updates });
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp;

  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${base}/#/overview` });
    await cdp.waitFor(`document.querySelector('#update-banner')?.hidden === false`);

    // 1. Cloudflare banner pops up on Overview and modal shows Sync on GitHub, Actions, Cloudflare, Release notes.
    await cdp.evalJs(`document.querySelector('#update-banner-open').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('#update-dlg')?.open)`);
    const cfModal = await cdp.evalJs(`({
      title: document.querySelector('#update-dlg-title')?.textContent,
      links: [...document.querySelectorAll('#update-dlg-actions a')].map((a) => ({ text: a.textContent, href: a.href })),
    })`);
    assert.equal(cfModal.title, 'Update to version 1.2.0');
    assert.deepEqual(
      cfModal.links.map((l) => l.text),
      ['Sync on GitHub', 'Open GitHub Actions', 'Open Cloudflare', "See what's new"]
    );
    assert.equal(cfModal.links[0].href, 'https://github.com/alice/personal-finance-dashboard');
    assert.equal(cfModal.links[1].href, 'https://github.com/alice/personal-finance-dashboard/actions');

    // Close modal restores focus to opener.
    await cdp.evalJs(`document.querySelector('#update-dlg-actions button').click()`);
    await cdp.waitFor(`!document.querySelector('#update-dlg')?.open`);
    assert.equal(await cdp.evalJs(`document.activeElement?.id`), 'update-banner-open');

    // Dismissing banner hides it while keeping #update-pill and Banks & sync card visible.
    await cdp.evalJs(`document.querySelector('#update-banner-dismiss').click()`);
    assert.equal(await cdp.evalJs(`document.querySelector('#update-banner').hidden`), true);
    assert.equal(await cdp.evalJs(`document.querySelector('#update-pill').hidden`), false);

    // Go to Banks & sync, switch mock to local install, click Check for updates -> refreshes & re-opens banner with ./update.sh command!
    currentPayload = {
      ...currentPayload,
      cloudHost: null,
      installMethod: 'local',
      deployRepo: null,
      deployRepoUrl: null,
      syncActionsUrl: null,
      manageUrl: null,
    };
    await cdp.evalJs(`location.hash = '#/settings'`);
    await cdp.waitFor(`document.querySelector('[data-view="settings"]')?.hidden === false && document.querySelector('#check-updates-btn')?.hidden === false`);
    await cdp.evalJs(`document.querySelector('#check-updates-btn').click()`);
    await cdp.waitFor(`document.querySelector('#update-banner')?.hidden === false && document.querySelector('#update-note .update-cmd code')?.textContent === './update.sh'`);
    assert.equal(refreshCalls, 1);

    // Mobile (390x844 and 320x700): update banner visible with zero horizontal overflow.
    for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 700 }]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: true });
      await cdp.evalJs(`location.hash = '#/overview'`);
      await cdp.waitFor(`document.querySelector('[data-view="overview"]')?.hidden === false`);
      const m = await cdp.evalJs(`({
        bannerVisible: document.querySelector('#update-banner')?.hidden === false,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      })`);
      assert.equal(m.bannerVisible, true);
      assert.ok(m.scrollWidth <= m.innerWidth, `Update banner overflowed at ${vp.width}px (${m.scrollWidth} > ${m.innerWidth})`);
    }
  } finally {
    await cdp?.close();
    server.close();
    db.close();
  }
});

test('update checker falls back to github.com web redirect on 403 rate limit or scoped-token 404, and surfaces check errors without 60s lockout', async () => {
  let nowMs = 1_760_000_000_000;
  let apiMode = 'rate_limit'; // 'rate_limit' | 'scoped_404' | 'fail_all'
  let webMode = 'ok'; // 'ok' | 'fail'
  const seenUrls = [];
  let seenAuth = null;

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    seenUrls.push({ method: init.method || 'GET', url: u, redirect: init.redirect || null });
    if (u.startsWith('https://api.github.com/')) {
      seenAuth = init.headers?.Authorization || null;
      if (apiMode === 'rate_limit') {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), { status: 403 });
      }
      if (apiMode === 'scoped_404') {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      throw new Error('network down');
    }
    if (u === 'https://github.com/someone/app/releases/latest') {
      if (webMode === 'ok') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://github.com/someone/app/releases/tag/v1.3.0' },
        });
      }
      return new Response('unavailable', { status: 503 });
    }
    return new Response('Not found', { status: 404 });
  };

  // 1. 403 rate limit on api.github.com -> automatically falls back to github.com/releases/latest 302 redirect.
  const checker = createUpdateChecker({
    currentVersion: '1.1.0',
    repo: 'someone/app',
    fetchImpl,
    now: () => nowMs,
  });
  await checker.refresh({ force: true });
  const s1 = checker.status();
  assert.equal(s1.updateAvailable, true);
  assert.equal(s1.latest, '1.3.0');
  assert.equal(s1.url, 'https://github.com/someone/app/releases/tag/v1.3.0');
  assert.equal(s1.lastCheckOk, true);
  assert.equal(s1.checkError, null);
  assert.ok(seenUrls.some((c) => c.url === 'https://github.com/someone/app/releases/latest' && c.redirect === 'manual'));

  // 2. Repo-scoped token getting 404 on upstream repo still falls back to public web redirect and never leaks token.
  apiMode = 'scoped_404';
  const SECRET_TOK = 'github_pat_NEVER_LEAK_UPDATE_CHECK';
  const authChecker = createUpdateChecker({
    currentVersion: '1.1.0',
    repo: 'someone/app',
    getGithubToken: () => SECRET_TOK,
    fetchImpl,
    now: () => nowMs,
  });
  await authChecker.refresh({ force: true });
  assert.equal(seenAuth, `Bearer ${SECRET_TOK}`);
  const s2 = authChecker.status();
  assert.equal(s2.updateAvailable, true);
  assert.equal(s2.latest, '1.3.0');
  assert.ok(!JSON.stringify(s2).includes(SECRET_TOK));

  // 3. When both API and web redirect fail, lastCheckOk is false, checkError is set,
  //    and immediate manual retry (within 60s) is NOT blocked by cooldown.
  apiMode = 'rate_limit';
  webMode = 'fail';
  const failChecker = createUpdateChecker({
    currentVersion: '1.1.0',
    repo: 'someone/app',
    fetchImpl,
    now: () => nowMs,
  });
  await failChecker.refresh({ force: true });
  const failed = failChecker.status();
  assert.equal(failed.updateAvailable, false);
  assert.equal(failed.lastCheckOk, false);
  assert.match(failed.checkError || '', /rate-limited/i);

  // 2 seconds later, web recovers -> immediate manual retry succeeds without waiting 60s!
  nowMs += 2_000;
  webMode = 'ok';
  await failChecker.refresh({ force: true });
  const recovered = failChecker.status();
  assert.equal(recovered.updateAvailable, true);
  assert.equal(recovered.latest, '1.3.0');
  assert.equal(recovered.lastCheckOk, true);
  assert.equal(recovered.checkError, null);
});

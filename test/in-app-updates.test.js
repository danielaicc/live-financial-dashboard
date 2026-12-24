import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRuntime } from '../src/runtime.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';
import { createUpdateActionService, scrubGithubSecret } from '../src/updates/service.js';
import { applyLocalGitUpdate, inspectLocalGitUpdate } from '../src/updates/localApply.js';

const HAS_GIT = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args, extraEnv = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...extraEnv,
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/**
 * Builds a real temporary bare "upstream" repository with v1.1.0 and v1.2.0 tags
 * so local updater tests verify real git fetch/merge/conflict behavior offline.
 */
function createUpstreamFixture(t) {
  const root = mkTmpDir('pfd-upd-git-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const upstreamBare = path.join(root, 'upstream.git');
  const seedWork = path.join(root, 'seed');
  fs.mkdirSync(upstreamBare);
  fs.mkdirSync(seedWork);

  git(upstreamBare, ['init', '--bare']);
  git(seedWork, ['init', '-b', 'main']);
  git(seedWork, ['remote', 'add', 'origin', upstreamBare]);

  fs.writeFileSync(
    path.join(seedWork, 'package.json'),
    JSON.stringify({ name: 'test-dash', version: '1.1.0', repository: { type: 'git', url: upstreamBare } }, null, 2) + '\n'
  );
  fs.writeFileSync(path.join(seedWork, 'app.txt'), 'v1.1.0\n');
  git(seedWork, ['add', '.']);
  git(seedWork, ['commit', '-m', 'Release 1.1.0']);
  git(seedWork, ['tag', 'v1.1.0']);
  git(seedWork, ['push', 'origin', 'main', 'v1.1.0']);

  fs.writeFileSync(
    path.join(seedWork, 'package.json'),
    JSON.stringify({ name: 'test-dash', version: '1.2.0', repository: { type: 'git', url: upstreamBare } }, null, 2) + '\n'
  );
  fs.writeFileSync(path.join(seedWork, 'app.txt'), 'v1.2.0\n');
  fs.writeFileSync(path.join(seedWork, 'new-feature.txt'), 'hello v1.2.0\n');
  git(seedWork, ['add', '.']);
  git(seedWork, ['commit', '-m', 'Release 1.2.0']);
  git(seedWork, ['tag', 'v1.2.0']);
  git(seedWork, ['push', 'origin', 'main', 'v1.2.0']);

  return { root, upstreamBare };
}

test('localApply: updates both direct clones and forks directly from parent repo, backs up DB, restarts LaunchAgent, and safely blocks dirty/conflicting copies', { skip: !HAS_GIT && 'git is not installed in this environment' }, async (t) => {
  const { root, upstreamBare } = createUpstreamFixture(t);

  // 1. Direct clone on v1.1.0 -> fast-forward update to v1.2.0 with backup + auto-restart hook.
  const directDir = path.join(root, 'direct');
  git(root, ['clone', upstreamBare, directDir]);
  git(directDir, ['checkout', '-B', 'main', 'v1.1.0']);

  let backupLabel = null;
  let restartScheduled = false;
  const directRes = await applyLocalGitUpdate({
    rootDir: directDir,
    upstreamRepo: 'danielaicc/live-financial-dashboard',
    upstreamUrl: upstreamBare,
    targetVersion: '1.2.0',
    backupDb: (label) => {
      backupLabel = label;
      return '/tmp/fake-backup.db';
    },
    isServiceLoaded: () => true,
    scheduleRestart: () => {
      restartScheduled = true;
    },
    skipNpmInstall: true,
  });
  assert.equal(directRes.ok, true, directRes.error);
  assert.equal(directRes.fromVersion, '1.1.0');
  assert.equal(directRes.toVersion, '1.2.0');
  assert.equal(directRes.backupSaved, true);
  assert.equal(directRes.restarted, true);
  assert.equal(backupLabel, 'before-app-update');
  assert.equal(restartScheduled, true);
  assert.equal(fs.readFileSync(path.join(directDir, 'new-feature.txt'), 'utf8').trim(), 'hello v1.2.0');

  // Calling again when already at v1.2.0 returns alreadyUpToDate cleanly.
  const repeatRes = await applyLocalGitUpdate({
    rootDir: directDir,
    upstreamRepo: 'danielaicc/live-financial-dashboard',
    upstreamUrl: upstreamBare,
    targetVersion: '1.2.0',
    isServiceLoaded: () => false,
    skipNpmInstall: true,
  });
  assert.equal(repeatRes.ok, true);
  assert.equal(repeatRes.alreadyUpToDate, true);

  // 2. Personal fork with its OWN origin remote and personal-only commit (NO `upstream` remote configured!).
  const forkBare = path.join(root, 'personal-fork.git');
  const forkDir = path.join(root, 'personal-fork');
  fs.mkdirSync(forkBare);
  git(forkBare, ['init', '--bare']);
  git(root, ['clone', upstreamBare, forkDir]);
  git(forkDir, ['checkout', '-B', 'main', 'v1.1.0']);
  git(forkDir, ['remote', 'set-url', 'origin', forkBare]);
  fs.writeFileSync(path.join(forkDir, 'PERSONAL_NOTES.md'), 'Keep my private notes\n');
  git(forkDir, ['add', 'PERSONAL_NOTES.md']);
  git(forkDir, ['commit', '-m', 'Add personal notes']);
  git(forkDir, ['push', 'origin', 'main']);

  const forkRes = await applyLocalGitUpdate({
    rootDir: forkDir,
    upstreamRepo: 'danielaicc/live-financial-dashboard',
    upstreamUrl: upstreamBare,
    targetVersion: '1.2.0',
    isServiceLoaded: () => false,
    skipNpmInstall: true,
  });
  assert.equal(forkRes.ok, true, forkRes.error);
  assert.equal(forkRes.toVersion, '1.2.0');
  assert.equal(forkRes.restarted, false);
  assert.equal(fs.readFileSync(path.join(forkDir, 'PERSONAL_NOTES.md'), 'utf8').trim(), 'Keep my private notes');
  assert.equal(fs.readFileSync(path.join(forkDir, 'new-feature.txt'), 'utf8').trim(), 'hello v1.2.0');

  // 3. Dirty working tree is refused cleanly before touching git.
  fs.writeFileSync(path.join(forkDir, 'app.txt'), 'uncommitted edit\n');
  const dirtyInspect = inspectLocalGitUpdate({ rootDir: forkDir, isServiceLoaded: () => false });
  assert.equal(dirtyInspect.eligible, false);
  assert.match(dirtyInspect.reason, /uncommitted local edits/i);

  // 4. Conflicting local commit aborts merge cleanly and leaves working tree clean.
  const conflictDir = path.join(root, 'conflict-fork');
  git(root, ['clone', upstreamBare, conflictDir]);
  git(conflictDir, ['checkout', '-B', 'main', 'v1.1.0']);
  fs.writeFileSync(path.join(conflictDir, 'app.txt'), 'conflicting local edit\n');
  git(conflictDir, ['add', 'app.txt']);
  git(conflictDir, ['commit', '-m', 'Edit app.txt']);

  const conflictRes = await applyLocalGitUpdate({
    rootDir: conflictDir,
    upstreamRepo: 'danielaicc/live-financial-dashboard',
    upstreamUrl: upstreamBare,
    targetVersion: '1.2.0',
    isServiceLoaded: () => false,
    skipNpmInstall: true,
  });
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.code, 'MERGE_CONFLICT');
  assert.equal(git(conflictDir, ['status', '--porcelain']), '', 'aborted conflict must leave working tree clean');
  assert.equal(fs.readFileSync(path.join(conflictDir, 'app.txt'), 'utf8').trim(), 'conflicting local edit');

  // 5. Docker installs report supported=false cleanly.
  const dockerInspect = inspectLocalGitUpdate({ rootDir: directDir, installMethod: 'docker' });
  assert.equal(dockerInspect.supported, false);
  assert.equal(dockerInspect.eligible, false);
});

test('update.sh works on a personal fork by fetching parent releases from package.json', { skip: process.platform === 'win32' || (!HAS_GIT && 'git is not installed in this environment') }, (t) => {
  const { root, upstreamBare } = createUpstreamFixture(t);
  const forkBare = path.join(root, 'fork-sh.git');
  const forkDir = path.join(root, 'fork-sh');
  fs.mkdirSync(forkBare);
  git(forkBare, ['init', '--bare']);
  git(root, ['clone', upstreamBare, forkDir]);
  git(forkDir, ['checkout', '-B', 'main', 'v1.1.0']);
  git(forkDir, ['remote', 'set-url', 'origin', forkBare]);
  fs.copyFileSync(path.resolve('update.sh'), path.join(forkDir, 'update.sh'));
  fs.chmodSync(path.join(forkDir, 'update.sh'), 0o755);
  git(forkDir, ['add', 'update.sh']);
  git(forkDir, ['commit', '-m', 'Add update.sh']);

  // Verify update.sh succeeds even on a fresh machine with no git user.name/user.email configured.
  const cleanEnv = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  delete cleanEnv.GIT_AUTHOR_NAME;
  delete cleanEnv.GIT_AUTHOR_EMAIL;
  delete cleanEnv.GIT_COMMITTER_NAME;
  delete cleanEnv.GIT_COMMITTER_EMAIL;

  const checkOut = execFileSync('bash', [path.join(forkDir, 'update.sh'), '--check'], { encoding: 'utf8', env: cleanEnv });
  assert.match(checkOut, /An update is available: 1\.2\.0 \(you have 1\.1\.0\)/);

  const applyOut = execFileSync('bash', [path.join(forkDir, 'update.sh')], { encoding: 'utf8', env: cleanEnv });
  assert.match(applyOut, /Downloaded version 1\.2\.0/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(forkDir, 'package.json'), 'utf8')).version, '1.2.0');
});

test('update action service: GitHub fork merge-upstream, private clone workflow_dispatch fallback, D9 step-up, and secret scrubbing', async () => {
  assert.equal(scrubGithubSecret('err ghp_secret123 failed', 'ghp_secret123'), 'err [redacted] failed');

  const stored = { githubToken: null, deployRepo: null, verifiedAt: null, lastSyncAt: null, lastSyncVersion: null };
  let isRemote = true;
  let isRecent = false;
  let repoKind = 'fork'; // 'fork' or 'private_clone'
  let rejectModeInput = false;
  const calls = [];

  const svc = createUpdateActionService({
    getVersionStatus: () => ({
      current: '1.1.0',
      latest: '1.2.0',
      updateAvailable: true,
      repo: 'danielaicc/live-financial-dashboard',
      installMethod: 'cloudflare',
      cloudHost: 'Cloudflare Workers',
      deployRepo: 'alice/personal-finance-dashboard',
    }),
    getPublicView: () => ({
      githubTokenSaved: Boolean(stored.githubToken),
      deployRepo: stored.deployRepo,
      verifiedAt: stored.verifiedAt,
      lastSyncAt: stored.lastSyncAt,
      lastSyncVersion: stored.lastSyncVersion,
    }),
    readGithubToken: () => stored.githubToken,
    saveGithubConfig: ({ githubToken, deployRepo, verifiedAt }) => {
      stored.githubToken = githubToken;
      stored.deployRepo = deployRepo;
      stored.verifiedAt = verifiedAt;
    },
    removeGithubToken: () => {
      stored.githubToken = null;
      stored.verifiedAt = null;
    },
    recordUpdateTrigger: ({ version, at }) => {
      stored.lastSyncVersion = version;
      stored.lastSyncAt = at;
    },
    getDefaultDeployRepo: () => 'alice/personal-finance-dashboard',
    getUpstreamRepo: () => 'danielaicc/live-financial-dashboard',
    isRemoteRequest: () => isRemote,
    isRecentSignIn: () => isRecent,
    fetchImpl: async (url, init) => {
      const u = String(url);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(init.body) : null;
      calls.push({ method, url: u, body });

      if (u.endsWith('/repos/alice/personal-finance-dashboard') && method === 'GET') {
        if (init?.headers?.Authorization === 'Bearer bad_tok') {
          return new Response(JSON.stringify({ message: 'Bad credentials bad_tok' }), { status: 401 });
        }
        return new Response(
          JSON.stringify({ full_name: 'alice/personal-finance-dashboard', default_branch: 'main', fork: repoKind === 'fork' }),
          { status: 200 }
        );
      }
      if (u.endsWith('/repos/alice/personal-finance-dashboard/merge-upstream') && method === 'POST') {
        return new Response(JSON.stringify({ message: 'Successfully fetched and fast-forwarded from upstream.' }), { status: 200 });
      }
      if (u.includes('/actions/workflows/sync-upstream-pr.yml/dispatches') && method === 'POST') {
        if (rejectModeInput && body?.inputs?.mode) {
          return new Response(JSON.stringify({ message: 'Unexpected inputs provided: ["mode"]' }), { status: 422 });
        }
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    },
  });

  // Remote save without recent sign-in is blocked by D9 step-up.
  const stepUpRes = await svc.saveGithub({ token: 'ghp_valid_1234', deployRepo: 'alice/personal-finance-dashboard' }, {});
  assert.equal(stepUpRes.status, 403);
  assert.equal(stepUpRes.body.code, 'REAUTH_REQUIRED');

  isRecent = true;
  // Upstream repo itself is rejected (never push to parent repo!).
  const parentRes = await svc.saveGithub({ token: 'ghp_valid_1234', deployRepo: 'danielaicc/live-financial-dashboard' }, {});
  assert.equal(parentRes.status, 400);
  assert.match(parentRes.body.error, /not the upstream/i);

  // Bad token fails cleanly without echoing the secret.
  const badRes = await svc.saveGithub({ token: 'bad_tok', deployRepo: 'alice/personal-finance-dashboard' }, {});
  assert.equal(badRes.status, 400);
  assert.equal(badRes.body.code, 'INVALID_GITHUB_TOKEN');
  assert.ok(!JSON.stringify(badRes).includes('bad_tok'));

  // Valid token saves write-only (never returned in statusView!).
  const saveRes = await svc.saveGithub({ token: 'ghp_secret_fork_999', deployRepo: 'alice/personal-finance-dashboard' }, {});
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.updates.canApply, true);
  assert.equal(saveRes.body.updates.applyMode, 'github_sync');
  assert.ok(!JSON.stringify(saveRes).includes('ghp_secret_fork_999'));

  // Standard GitHub fork triggers merge-upstream directly.
  const forkApply = await svc.applyUpdate({ confirm: true }, {});
  assert.equal(forkApply.status, 200);
  assert.equal(forkApply.body.strategy, 'merge_upstream');
  assert.equal(stored.lastSyncVersion, '1.2.0');

  // Private non-fork clone (like personal-finance-dashboard) falls back to workflow_dispatch
  // and retries cleanly without `mode` if the fork's older workflow returns 422!
  repoKind = 'private_clone';
  rejectModeInput = true;
  calls.length = 0;
  const cloneApply = await svc.applyUpdate({ confirm: true }, {});
  assert.equal(cloneApply.status, 200);
  assert.equal(cloneApply.body.strategy, 'workflow_dispatch');
  const dispatches = calls.filter((c) => c.url.includes('sync-upstream-pr.yml/dispatches'));
  assert.equal(dispatches.length, 2, 'should retry without mode on 422');
  assert.equal(dispatches[0].body.inputs.mode, 'direct');
  assert.equal('mode' in dispatches[1].body.inputs, false);

  // Remote apply without recent sign-in enforces step-up.
  isRecent = false;
  const blockedApply = await svc.applyUpdate({ confirm: true }, {});
  assert.equal(blockedApply.status, 403);
  assert.equal(blockedApply.body.code, 'REAUTH_REQUIRED');

  // Remove token restores manual mode.
  isRecent = true;
  const rmRes = svc.removeGithub({ confirm: true }, {});
  assert.equal(rmRes.status, 200);
  assert.equal(rmRes.body.updates.canApply, false);
});

test('browser UI: 1-click local update and cloud GitHub connect + 1-click update work end to end on desktop and phone', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-upd-ui-');
  let mode = 'local'; // flips to 'cloudflare' for second half of browser verification
  let localApplied = 0;
  let githubMerged = 0;

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'true',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: () => createFakePlaid({ env: 'sandbox' }),
    updates: {
      status: () => ({
        current: '1.1.0',
        checking: true,
        latest: '1.2.0',
        updateAvailable: true,
        url: 'https://github.com/danielaicc/live-financial-dashboard/releases/tag/v1.2.0',
        repo: 'danielaicc/live-financial-dashboard',
        releasesUrl: 'https://github.com/danielaicc/live-financial-dashboard/releases',
        cloudHost: mode === 'cloudflare' ? 'Cloudflare Workers' : null,
        installMethod: mode === 'cloudflare' ? 'cloudflare' : 'local',
        deployRepo: mode === 'cloudflare' ? 'alice/personal-finance-dashboard' : null,
        deployRepoUrl: mode === 'cloudflare' ? 'https://github.com/alice/personal-finance-dashboard' : null,
        syncActionsUrl: mode === 'cloudflare' ? 'https://github.com/alice/personal-finance-dashboard/actions' : null,
        syncWorkflowUrl: mode === 'cloudflare' ? 'https://github.com/alice/personal-finance-dashboard/actions/workflows/sync-upstream-pr.yml' : null,
        manageUrl: mode === 'cloudflare' ? 'https://dash.cloudflare.com/' : null,
        checkedAt: '2026-12-24T00:00:00.000Z',
      }),
      refresh: async () => {},
    },
    localUpdateOps: {
      detectGitOriginRepo: () => 'alice/personal-finance-dashboard',
      inspectLocal: () =>
        mode === 'local'
          ? { supported: true, eligible: true, reason: null, branch: 'main', canAutoRestart: false, deployRepo: 'alice/personal-finance-dashboard' }
          : { supported: false, eligible: false, reason: null, branch: null, canAutoRestart: false, deployRepo: 'alice/personal-finance-dashboard' },
      applyLocal: async ({ targetVersion }) => {
        localApplied += 1;
        return {
          ok: true,
          restarted: false,
          fromVersion: '1.1.0',
          toVersion: targetVersion,
          backupSaved: true,
          message: `Installed version ${targetVersion}. Restart the app to switch to the new version.`,
        };
      },
    },
    updateFetch: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/repos/alice/personal-finance-dashboard') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ full_name: 'alice/personal-finance-dashboard', default_branch: 'main', fork: true }), { status: 200 });
      }
      if (u.endsWith('/repos/alice/personal-finance-dashboard/merge-upstream') && init?.method === 'POST') {
        githubMerged += 1;
        return new Response(JSON.stringify({ message: 'Merged' }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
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

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;
  cdp = await createCdpClient(chromePath, { prefix: 'pfd-inapp-upd-', signal: t.signal });

  // 1. Local install: banner shows "Update now", modal has #update-apply-btn, clicking installs update!
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(`document.getElementById('update-banner')?.hidden === false && document.getElementById('update-banner-open')?.textContent === 'Update now'`);

  await cdp.evalJs(`document.getElementById('update-banner-open').click()`);
  await cdp.waitFor(`document.getElementById('update-dlg')?.open === true && document.getElementById('update-apply-btn') != null`);
  await cdp.evalJs(`document.getElementById('update-apply-btn').click()`);
  await cdp.waitFor(`document.getElementById('update-progress')?.textContent?.includes('Installed version 1.2.0')`);
  assert.equal(localApplied, 1);

  await cdp.evalJs(`document.getElementById('update-close-btn').click()`);
  await cdp.waitFor(`!document.getElementById('update-dlg')?.open`);

  // 2. Cloud install: connect GitHub token in Banks & sync -> Updates, then 1-click cloud Update now!
  mode = 'cloudflare';
  await cdp.send('Page.navigate', { url: `${base}/#/settings` });
  await cdp.waitFor(`document.getElementById('updates-section')?.hidden === false && document.getElementById('upd-gh-form') != null`);

  await cdp.evalJs(`(() => {
    document.getElementById('upd-gh-repo').value = 'alice/personal-finance-dashboard';
    document.getElementById('upd-gh-token').value = 'github_pat_browser_test_999';
    document.getElementById('upd-gh-form').requestSubmit();
  })()`);
  await cdp.waitFor(`document.querySelector('#updates-panel .updates-badge.ready')?.textContent?.includes('1-click cloud updates ready')`);
  // Token input must be cleared and never echoed in the DOM.
  assert.equal(await cdp.evalJs(`document.getElementById('upd-gh-token').value`), '');
  assert.equal(await cdp.evalJs(`document.body.textContent.includes('github_pat_browser_test_999')`), false);

  await cdp.evalJs(`document.getElementById('updates-panel-apply').click()`);
  await cdp.waitFor(`document.getElementById('update-dlg')?.open === true && document.getElementById('update-apply-btn') != null`);
  await cdp.evalJs(`document.getElementById('update-apply-btn').click()`);
  await cdp.waitFor(`document.getElementById('update-progress')?.textContent?.includes('Synced alice/personal-finance-dashboard')`);
  assert.equal(githubMerged, 1);
  await cdp.evalJs(`document.getElementById('update-close-btn').click()`);

  // 3. Phone viewport (390px): Updates panel renders with zero horizontal overflow.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const phoneOverflow = await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`);
  assert.equal(phoneOverflow, false, 'Updates panel must not overflow at 390px phone width');
  assert.deepEqual(cdp.getConsoleErrors(), [], 'In-app update UI must have zero console errors');
});

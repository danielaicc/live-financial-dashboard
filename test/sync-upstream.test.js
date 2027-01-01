// The update for copies of this repository (Cloudflare button, forks), run
// against small made-up repositories. GitHub's refusal to let a workflow push
// workflow files is played by a hook on the copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'sync-upstream.sh');
const skip = process.platform !== 'linux' ? 'the update runs on Linux, inside GitHub Actions' : false;

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
}
function commit(dir, files, message) {
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
}
const pkg = (version) => `${JSON.stringify({ name: 'x', version }, null, 2)}\n`;

function setUp(t, { sharedHistory }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const upstream = path.join(dir, 'upstream');
  fs.mkdirSync(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  commit(upstream, { 'package.json': pkg('1.0.0'), 'app.js': 'one\n', 'same.js': 'same\n', '.github/workflows/test.yml': 'old\n' }, 'v1.0.0');
  git(upstream, 'tag', 'v1.0.0');

  const made = path.join(dir, 'made');
  git(dir, 'clone', '-q', '--no-tags', upstream, made);
  if (!sharedHistory) {
    fs.rmSync(path.join(made, '.git'), { recursive: true });
    git(made, 'init', '-q', '-b', 'main');
  }
  commit(made, { 'mine.md': 'my notes\n' }, 'My copy');
  git(made, 'tag', 'v1.0.0'); // What used to stop the update: a tag of its own by our name.

  commit(upstream, { 'package.json': pkg('1.1.0'), 'app.js': 'two\n', 'new.js': 'new\n', '.github/workflows/test.yml': 'new\n' }, 'v1.1.0');
  git(upstream, 'tag', 'v1.1.0');
  commit(upstream, { 'app.js': 'not released\n' }, 'Later work');

  const origin = path.join(dir, 'origin.git');
  git(dir, 'clone', '-q', '--bare', made, origin);
  fs.writeFileSync(
    path.join(origin, 'hooks', 'pre-receive'),
    `#!/bin/bash
while read -r old new ref; do
  for c in $(git rev-list "$new" --not --all); do
    if git diff-tree --no-commit-id -r --name-only "$c" | grep -q '^.github/workflows/'; then echo refused; exit 1; fi
  done
done
`,
    { mode: 0o755 }
  );
  const copy = path.join(dir, 'copy');
  git(dir, 'clone', '-q', origin, copy);

  const bin = path.join(dir, 'bin');
  write(bin, { npm: '#!/bin/sh\n', gh: '#!/bin/sh\n[ "$2" = list ] && exit 0\necho "gh $*" >> "$GH_LOG"\n' });
  for (const name of ['npm', 'gh']) fs.chmodSync(path.join(bin, name), 0o755);
  const log = path.join(dir, 'gh.log');
  const run = (extra = {}) =>
    spawnSync('bash', [SCRIPT], {
      cwd: copy,
      encoding: 'utf8',
      env: { ...env, PATH: `${bin}:${process.env.PATH}`, UPSTREAM_URL: upstream, GH_LOG: log, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), ...extra },
    });
  const at = (ref, file) => git(origin, 'show', `${ref}:${file}`);
  return { copy, origin, run, at, log };
}

const [, major, minor] = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout?.match(/(\d+)\.(\d+)/) ?? [];
const oldGit = Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 40) ? false : 'needs git 2.40, which GitHub has';

for (const sharedHistory of [false, true]) {
  test(`a copy ${sharedHistory ? 'with' : 'without'} our history gets the newest release and keeps its own files`, { skip: skip || oldGit }, (t) => {
    const { copy, run, at, log } = setUp(t, { sharedHistory });
    const res = run();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const branch = 'chore/sync-upstream';
    assert.match(at(branch, 'package.json'), /1\.1\.0/);
    assert.equal(at(branch, 'app.js'), 'two', 'the release, not later work');
    assert.equal(at(branch, 'new.js'), 'new');
    assert.equal(at(branch, 'mine.md'), 'my notes');
    assert.equal(at(branch, '.github/workflows/test.yml'), 'old', 'GitHub refuses changes to these');
    assert.match(at('main', 'package.json'), /1\.0\.0/, 'nothing changes until it is merged');
    assert.match(fs.readFileSync(log, 'utf8'), /pr create --base main .*Update dashboard to v1\.1\.0/);

    // Applied directly, as the button in the dashboard does, then asked again.
    git(copy, 'checkout', '-q', 'main');
    const direct = run({ APPLY_MODE: 'direct' });
    assert.equal(direct.status, 0, direct.stdout + direct.stderr);
    assert.match(at('main', 'package.json'), /1\.1\.0/);
    const again = run();
    assert.equal(again.status, 0);
    assert.match(again.stdout, /Already up to date/);
  });
}

test('a file changed on both sides stops the update and is named', { skip: skip || oldGit }, (t) => {
  const { copy, origin, run } = setUp(t, { sharedHistory: false });
  commit(copy, { 'app.js': 'my own\n' }, 'Edit');
  const before = git(origin, 'for-each-ref');
  const res = run();
  assert.equal(res.status, 1);
  assert.match(res.stdout, /also changed in this copy: app\.js\. /);
  assert.equal(git(origin, 'for-each-ref'), before);
});

test('the update workflow fetches the script, and only this repository publishes releases', () => {
  const read = (name) => fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8');
  assert.match(read('sync-upstream-pr.yml'), /git show FETCH_HEAD:scripts\/sync-upstream\.sh/);
  assert.match(read('release.yml'), /check:\s+name: [^\n]+\s+(#[^\n]+\s+)*if: github\.repository == 'danielaicc\/live-financial-dashboard'/);
});

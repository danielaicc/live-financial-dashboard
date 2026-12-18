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
  // (Undoes 008 by hand: when you add a migration, undo that one here instead.)
  const last = db.prepare('SELECT name FROM schema_migrations ORDER BY name DESC').pluck().get();
  db.prepare('DELETE FROM schema_migrations WHERE name = ?').run(last);
  db.exec('DROP TABLE property_valuations; DROP TABLE property_profiles');
  db.close();

  openDatabase(file).close();
  const made = backups();
  assert.equal(made.length, 1);
  assert.match(made[0], /^finance-\d{8}T\d{6}-before-008_personal_assets\.db$/);
  const copy = new Database(path.join(dir, 'backups', made[0]), { readonly: true });
  assert.equal(copy.prepare('SELECT institution_name FROM connections').pluck().get(), 'Kept Bank');
  copy.close();

  openDatabase(file).close(); // nothing new to apply: no second backup
  assert.equal(backups().length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

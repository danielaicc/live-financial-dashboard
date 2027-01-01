/** The weekly backup and the watched folder, through a real runtime and real folders. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRuntime } from '../src/runtime.js';
import { BACKUPS_KEPT, BACKUP_FOLDER } from '../src/services/autoBackup.js';
import { decryptBackupBuffer } from '../src/services/backups.js';
import { checkFolder, isInside } from '../src/services/folders.js';
import { detectInDocker } from '../src/diagnostics/index.js';
import { needsAttention } from '../src/services/attention.js';

const DAY = 24 * 60 * 60 * 1000;
const PASS = 'correct horse battery staple';
const CSV = 'Date,Description,Amount\n12/02/2026,CORNER MARKET,-18.40\n12/05/2026,METRO PASS,-32.00\n';

async function setup(t, { env = {}, ...opts } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-look-after-')));
  const clock = { ms: Date.parse('2026-12-31T12:00:00Z') };
  const drive = path.join(dir, 'drive');
  fs.mkdirSync(drive);
  const make = () => createRuntime({
    env: { PORT: '0', UPDATE_CHECK: 'false', ...env },
    loadDotenv: false,
    dataDir: path.join(dir, 'data'),
    updates: null,
    inDocker: false, // these tests may run in a container themselves
    now: () => clock.ms,
    log: () => {},
    warn: () => {},
    error: () => {},
    ...opts,
  });
  const runtime = make();
  const live = { runtime, base: `http://127.0.0.1:${(await runtime.start()).main.port}` };
  t.after(async () => {
    await live.runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (p, body, headers = {}) => {
    const res = await fetch(live.base + p, body === undefined ? { headers } : {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { dir, drive, clock, live, make, call, target: path.join(drive, BACKUP_FOLDER) };
}

const backupsIn = (folder) => fs.readdirSync(folder).filter((f) => f.endsWith('.pfdbak')).sort();

test('weekly backup: turning it on saves a backup that opens with the passphrase, and the passphrase is stored nowhere', async (t) => {
  const { dir, drive, target, call } = await setup(t);
  await call('/api/accounts', { name: 'Everyday', kind: 'checking', balance: '100' });
  const on = await call('/api/auto-backup', { folder: drive, passphrase: PASS });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.on, true);
  assert.equal(on.body.folder, target);
  assert.ok(!JSON.stringify(on.body).includes('"key"'));

  const [file] = backupsIn(target);
  const bytes = fs.readFileSync(path.join(target, file));
  await assert.rejects(decryptBackupBuffer(bytes, 'the wrong passphrase'), /Wrong passphrase/i);
  assert.equal((await decryptBackupBuffer(bytes, PASS)).sqliteBytes.subarray(0, 15).toString(), 'SQLite format 3');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(target, file)).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(dir, 'data', 'settings.json'), 'utf8').includes(PASS));

  // The ordinary restore takes it, and brings back what was deleted since.
  const id = (await call('/api/meta')).body.accounts[0].id;
  await call(`/api/accounts/${id}/delete`, {});
  const source = { dataBase64: bytes.toString('base64'), passphrase: PASS };
  assert.equal((await call('/api/backups/inspect', source)).body.preview.accountsCount, 1);
  assert.equal((await call('/api/backups/restore', { ...source, confirm: true })).status, 200);
  assert.equal((await call('/api/meta')).body.accounts.length, 1);
  assert.equal((await call('/api/auto-backup')).body.on, true, 'still on after a restore');
});

test('weekly backup: refuses a bad passphrase, a missing folder and the data folder, and stays off', async (t) => {
  const { dir, drive, call } = await setup(t);
  const tryOn = (folder, passphrase = PASS) => call('/api/auto-backup', { folder, passphrase });
  assert.equal((await tryOn(drive, 'short')).body.code, 'INVALID_PASSPHRASE');
  assert.equal((await tryOn(path.join(drive, 'nope'))).body.code, 'FOLDER_MISSING');
  assert.equal((await tryOn('relative')).status, 400);
  assert.equal((await tryOn(path.join(dir, 'data'))).body.code, 'FOLDER_IS_DATA');
  assert.equal((await call('/api/auto-backup')).body.on, false);
  assert.equal(isInside('/a/..b', '/a'), true);
  assert.equal(isInside('/ab', '/a'), false);
});

test('weekly backup: runs when a week has passed, also after a restart, and keeps only its own newest files', async (t) => {
  const { drive, target, clock, live, make, call } = await setup(t, { autoBackupDelayMs: 5 });
  await call('/api/auto-backup', { folder: drive, passphrase: PASS });
  const mine = path.join(target, 'finance-weekly-backup-2020-01-01.pfdbak');
  fs.writeFileSync(mine, 'from another computer');

  const restart = async () => {
    await live.runtime.stop();
    live.runtime = make();
    live.base = `http://127.0.0.1:${(await live.runtime.start()).main.port}`;
  };
  const before = backupsIn(target).length;
  clock.ms += 6 * DAY;
  await restart();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(backupsIn(target).length, before, 'not due yet');
  clock.ms += DAY;
  await restart();
  for (let i = 0; i < 100 && backupsIn(target).length === before; i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal(backupsIn(target).length, before + 1);

  for (let i = 0; i < BACKUPS_KEPT + 1; i++) {
    clock.ms += 7 * DAY;
    assert.equal((await call('/api/auto-backup/run', {})).status, 200);
  }
  assert.equal((await call('/api/auto-backup/run', {})).body.count, BACKUPS_KEPT, 'twice in a day is one file');
  assert.equal(backupsIn(target).length, BACKUPS_KEPT + 1);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'from another computer');
  assert.deepEqual(fs.readdirSync(target).filter((f) => f.endsWith('.tmp')), []);
});

test('weekly backup: a missing drive is not recreated, is reported once overdue, and clears when it is back', async (t) => {
  const { drive, target, clock, call } = await setup(t);
  await call('/api/auto-backup', { folder: drive, passphrase: PASS });
  fs.renameSync(target, `${target} away`);
  const failed = await call('/api/auto-backup/run', {});
  assert.equal(failed.body.code, 'FOLDER_MISSING');
  assert.equal(fs.existsSync(target), false);
  const alerts = async () => (await call('/api/attention')).body.items.filter((i) => i.kind === 'backup');
  assert.deepEqual(await alerts(), [], 'not overdue yet');
  clock.ms += 10 * DAY;
  assert.equal((await alerts()).length, 1);
  fs.renameSync(`${target} away`, target);
  await call('/api/auto-backup/run', {});
  assert.deepEqual(await alerts(), []);
  assert.equal((await call('/api/auto-backup')).body.error, null);
});

test('weekly backup: practice mode still backs up the real data', async (t) => {
  const { drive, target, live, call } = await setup(t);
  await call('/api/accounts', { name: 'Real account', kind: 'checking' });
  live.runtime.store.update((s) => { s.mode = 'sandbox'; });
  await live.runtime.reload({ force: true });
  assert.equal(live.runtime.current.config.mode, 'sandbox');
  assert.equal((await call('/api/auto-backup', { folder: drive, passphrase: PASS })).status, 200);
  const dataBase64 = fs.readFileSync(path.join(target, backupsIn(target)[0])).toString('base64');
  const { preview } = (await call('/api/backups/inspect', { dataBase64, passphrase: PASS })).body;
  assert.equal(preview.accountsCount, 1);
  assert.equal(preview.backupMode, 'real');
});

test('watched folder: shows bank files only, imports one through the normal preview, and hides on request', async (t) => {
  const { drive, call } = await setup(t);
  const put = (name, content, day = '2026-12-10') => {
    fs.writeFileSync(path.join(drive, name), content);
    fs.utimesSync(path.join(drive, name), new Date(day), new Date(day));
  };
  put('chase.csv', `\uFEFF${CSV}`, '2026-12-12');
  put('chase (1).csv', CSV);
  put('older.csv', 'Date,Description,Amount\n11/02/2026,BAKERY,-4.00\n', '2026-12-01');
  put('guests.csv', 'Name,Table\nAna,4\n');
  put('export.csv', 'Date,Account,Description,Merchant,Category,Detailed category,Kind,Amount,Pending\n2026-12-01,A,B,,,,spending,-1.00,no\n');
  put('photo.jpg', 'x');
  fs.writeFileSync(path.join(drive, 'saving.csv'), CSV.replace('CORNER', 'OTHER'));
  if (process.platform !== 'win32') fs.symlinkSync(path.join(drive, 'chase.csv'), path.join(drive, 'link.csv'));

  assert.equal((await call('/api/watched-folder')).body.on, false);
  const w = (await call('/api/watched-folder', { folder: drive })).body;
  assert.deepEqual(w.files.map((f) => f.filename), ['chase.csv', 'older.csv']);
  assert.equal(w.others, 2);
  assert.deepEqual([w.files[0].rows, w.files[0].first_date, w.files[0].last_date], [2, '2026-12-02', '2026-12-05']);
  assert.ok(!JSON.stringify(w).includes('CORNER MARKET'));

  const alert = async () => (await call('/api/attention')).body.items.find((i) => i.kind === 'bank_files');
  assert.match((await alert()).title, /2 bank files/);

  const { filename, content } = (await call('/api/watched-folder/open', { id: w.files[0].id })).body;
  await call('/api/accounts', { name: 'Everyday', kind: 'checking' });
  const accountId = (await call('/api/meta')).body.accounts[0].id;
  assert.equal((await call('/api/import/commit', { filename, content, accountId })).body.added, 2);
  assert.deepEqual((await call('/api/watched-folder')).body.files.map((f) => f.filename), ['older.csv']);

  await call('/api/watched-folder/hide', { id: w.files[1].id });
  assert.deepEqual((await call('/api/watched-folder')).body.files, []);
  assert.equal(await alert(), undefined);
  assert.ok(fs.existsSync(path.join(drive, 'older.csv')), 'files are never deleted');
  for (const id of ['../../etc/passwd', '', null, 'chase.csv']) {
    assert.equal((await call('/api/watched-folder/open', { id })).status, 404);
  }

  fs.rmSync(drive, { recursive: true });
  assert.match((await call('/api/watched-folder')).body.error, /cannot be found/);
  assert.equal(await alert(), undefined);
  assert.equal((await call('/api/watched-folder', { folder: null })).body.on, false);
});

test('folders: browsing lists folder names only, and leads back up', async (t) => {
  const { drive, call } = await setup(t);
  fs.mkdirSync(path.join(drive, 'b10'));
  fs.mkdirSync(path.join(drive, 'b2'));
  fs.mkdirSync(path.join(drive, '.hidden'));
  fs.writeFileSync(path.join(drive, 'secret.txt'), 'x');
  const r = (await call('/api/folders/browse', { path: drive })).body;
  assert.deepEqual(r.folders.map((f) => f.name), ['b2', 'b10']);
  assert.equal(r.parent, path.dirname(drive));
  assert.ok((await call('/api/folders/browse', {})).body.folders.every((f) => path.isAbsolute(f.path)));
  assert.equal((await call('/api/folders/browse', { path: path.join(drive, 'secret.txt') })).status, 400);
});

test('folders: from another device, choosing one needs a fresh sign-in', async (t) => {
  const password = 'dashboard-password-1';
  const { drive, clock, live, call } = await setup(t, {
    env: { APP_PASSWORD: password, WEB_PUBLIC_URL: 'https://finance.example.com', WEB_PORT: '0' },
  });
  clock.ms = Date.now(); // sessions are dated by the database's own clock
  live.base = `http://127.0.0.1:${live.runtime.addresses().public.port}`;
  assert.equal((await call('/api/folders/browse', { path: drive })).status, 401);
  const login = await fetch(`${live.base}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }),
  });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/api/folders/browse', { path: drive }, headers)).status, 200);
  clock.ms += 16 * 60 * 1000;
  for (const [p, body] of [
    ['/api/folders/browse', {}],
    ['/api/auto-backup', { folder: drive, passphrase: PASS }],
    ['/api/auto-backup/off', {}],
    ['/api/watched-folder', { folder: drive }],
  ]) {
    const r = await call(p, body, headers);
    assert.deepEqual([r.status, r.body.code], [403, 'REAUTH_REQUIRED'], p);
  }
  assert.equal((await call('/api/watched-folder', undefined, headers)).status, 200);
});

test('folders: in a container, a folder that is not shared with it is refused', async (t) => {
  if (process.platform === 'win32') return t.skip('containers run Linux');
  assert.equal(detectInDocker({ env: { PFD_DOCKER: '1' }, existsSync: () => false }), true, 'our image, on any host');
  await assert.rejects(checkFolder('/', { inDocker: true }), { code: 'FOLDER_NOT_SHARED' });
});

test('attention: without folders (Cloudflare, sample data) the two alerts are not offered', async (t) => {
  const { live } = await setup(t);
  const kinds = needsAttention(live.runtime.current.db, 'production', { today: '2026-12-31' }).kinds.map((k) => k.kind);
  assert.ok(!kinds.includes('backup') && !kinds.includes('bank_files'));
});

test('coming back to the window before the page has finished loading is harmless', () => {
  const heard = {};
  const page = { window: { addEventListener: (name, fn) => { heard[name] = fn; } } };
  vm.runInNewContext(fs.readFileSync(new URL('../public/look-after.js', import.meta.url), 'utf8'), page);
  assert.equal(typeof heard.focus, 'function');
  heard.focus(); // app.js, which declares currentView, has not run yet
});

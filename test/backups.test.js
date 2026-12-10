import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { backupDatabase, openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import { createSettingsStore } from '../src/settings/store.js';
import {
  BACKUP_MAGIC,
  SQLITE_MAGIC,
  decryptBackupBuffer,
  encryptBackupBuffer,
  resolveLocalBackupPath,
} from '../src/services/backups.js';
import { addManualEntry } from '../src/services/manualEntries.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function mkTmpDir(prefix = 'pfd-bkp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function reqJson(base, reqPath, { method = 'GET', body, cookie, headers = {} } = {}) {
  const hdrs = { ...headers };
  if (cookie) hdrs.Cookie = cookie;
  const init = { method, headers: hdrs, redirect: 'manual' };
  if (body !== undefined) {
    hdrs['Content-Type'] = 'application/json';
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
  const setCookie = res.headers.get('set-cookie');
  const nextCookie = setCookie ? setCookie.split(';')[0] : null;
  return { status: res.status, headers: res.headers, json, text, cookie: nextCookie };
}

async function reqBinary(base, reqPath, { body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${base}${reqPath}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  if (!res.ok) {
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {
      json = null;
    }
  }
  return { status: res.status, headers: res.headers, buf, json };
}

async function loginOn(base, password, headers = {}) {
  return reqJson(base, '/login', { method: 'POST', body: { password }, headers });
}

async function completeMcpOAuth(mcpBase, passphrase) {
  const regRes = await fetch(`${mcpBase}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Backup Test AI App',
      redirect_uris: ['https://ai.example.com/cb'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(`${mcpBase}/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', 'https://ai.example.com/cb');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  const authRes = await fetch(authUrl, { redirect: 'manual' });
  const html = await authRes.text();
  const idMatch = html.match(/name="request_id"\s+value="([^"]+)"/);
  assert.ok(idMatch);

  const approveRes = await fetch(`${mcpBase}/authorize/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ request_id: idMatch[1], passphrase, decision: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(approveRes.status, 302);
  const code = new URL(approveRes.headers.get('location')).searchParams.get('code');

  const tokenRes = await fetch(`${mcpBase}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: 'https://ai.example.com/cb',
    }),
  });
  assert.equal(tokenRes.status, 200);
  return { client, tokens: await tokenRes.json() };
}

async function callMcpInit(mcpBase, bearerToken) {
  return fetch(`${mcpBase}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }),
  });
}

test('PR-12 unit: encrypted backup container (scrypt + AES-256-GCM + AAD) detects wrong passphrase and tampering, and rejects path traversal', async () => {
  const dir = mkTmpDir('pfd-bkp-unit-');
  try {
    const sampleDbPath = path.join(dir, 'sample.db');
    const db = openDatabase(sampleDbPath);
    db.close();
    const rawSqlite = fs.readFileSync(sampleDbPath);
    assert.equal(rawSqlite.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC), true);

    await assert.rejects(() => encryptBackupBuffer(rawSqlite, 'too-short'), { code: 'INVALID_PASSPHRASE' });

    const pass = 'cedar-harbor-backup-42';
    const enc = await encryptBackupBuffer(rawSqlite, pass, { appVersion: '1.1.0', createdAt: '2026-12-10T10:00:00.000Z' });
    assert.equal(enc.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC), true);
    assert.equal(enc.includes(SQLITE_MAGIC), false, 'plaintext SQLite header must not appear in encrypted bytes');

    const dec = await decryptBackupBuffer(enc, pass);
    assert.equal(dec.encrypted, true);
    assert.equal(dec.header.appVersion, '1.1.0');
    assert.equal(dec.sqliteBytes.equals(rawSqlite), true);

    await assert.rejects(() => decryptBackupBuffer(enc, ''), { code: 'PASSPHRASE_REQUIRED' });
    await assert.rejects(() => decryptBackupBuffer(enc, 'wrong-backup-pass-99'), { code: 'WRONG_PASSPHRASE' });

    // Flip 1 byte in ciphertext -> fails GCM auth tag!
    const badCipher = Buffer.from(enc);
    badCipher[badCipher.length - 1] ^= 0xff;
    await assert.rejects(() => decryptBackupBuffer(badCipher, pass), { code: 'WRONG_PASSPHRASE' });

    // Flip 1 byte in authenticated header -> fails GCM AAD check!
    const badHeader = Buffer.from(enc);
    const idx = badHeader.indexOf('1.1.0');
    assert.ok(idx > 0);
    badHeader[idx] = '2'.charCodeAt(0);
    await assert.rejects(() => decryptBackupBuffer(badHeader, pass), { code: 'WRONG_PASSPHRASE' });

    // Garbage non-SQLite non-PFDBKP file rejected cleanly.
    await assert.rejects(() => decryptBackupBuffer(Buffer.from('not a backup file at all'), pass), { code: 'INVALID_BACKUP' });

    // Local filename validation blocks path traversal & non-.db names.
    for (const bad of ['../settings.json', 'sub/file.db', '.hidden.db', 'backup.txt', '']) {
      assert.throws(() => resolveLocalBackupPath(sampleDbPath, bad), { code: 'INVALID_FILENAME' });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PR-12: round-trip restores accounts/transactions/manual entries exactly; excludes Plaid secrets & password hash; refuses wrong passphrase, damaged file, and newer-version backup', { timeout: 40_000 }, async (t) => {
  const dir = mkTmpDir('pfd-bkp-roundtrip-');
  const plaidProdSecret = 'CANARY_PROD_SECRET_NOT_IN_BACKUP_99';
  const plaidSbSecret = 'CANARY_SB_SECRET_NOT_IN_BACKUP_88';
  const pwHash = 'CANARY_PASSWORD_HASH_NOT_IN_BACKUP_77';
  const pwSalt = 'CANARY_PASSWORD_SALT_NOT_IN_BACKUP_66';

  createSettingsStore(dir).update((s) => ({
    ...s,
    mode: 'real',
    password: { algo: 'scrypt', N: 32768, r: 8, p: 1, salt: pwSalt, hash: pwHash, changedAt: 1700000000 },
    plaid: {
      ...s.plaid,
      clientId: 'client-bkp-1',
      secrets: { sandbox: plaidSbSecret, production: plaidProdSecret },
      plan: 'trial',
    },
  }));

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const db = runtime.current.db;

  // Seed connection, account, transactions, and manual entry.
  const connId = Number(
    db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
         VALUES ('plaid', 'production', 'item-orig-1', 'access-orig-1', 'First National', 'active')`
      )
      .run().lastInsertRowid
  );
  const acctId = Number(
    db
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, type, kind, currency)
         VALUES (?, 'acct-orig-1', 'Everyday Checking', 'depository', 'asset', 'USD')`
      )
      .run(connId).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, currency)
     VALUES (?, '2026-11-15', 425000, 'USD')`
  ).run(acctId);
  db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary)
     VALUES (?, 'plaid', 'tx-orig-1', '2026-11-10', 1495, 'Blue Bottle Coffee', 'FOOD_AND_DRINK')`
  ).run(acctId);
  db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, category_primary)
     VALUES (?, 'plaid', 'tx-orig-2', '2026-11-15', -250000, 'Direct Deposit', 'INCOME')`
  ).run(acctId);
  addManualEntry(db, {
    type: 'loan',
    date: '2026-11-12',
    amount: 120,
    counterparty: 'Jordan',
    description: 'Concert tickets',
  });

  // 1. Unencrypted download requires explicit acknowledgedWarning: true.
  const unencRefused = await reqBinary(base, '/api/backups/download', { body: { unencrypted: true } });
  assert.equal(unencRefused.status, 400);
  assert.equal(unencRefused.json.code, 'WARNING_NOT_ACKNOWLEDGED');

  const unencOk = await reqBinary(base, '/api/backups/download', {
    body: { unencrypted: true, acknowledgedWarning: true },
  });
  assert.equal(unencOk.status, 200);
  assert.equal(unencOk.headers.get('cache-control'), 'no-store');
  assert.equal(unencOk.headers.get('x-backup-encrypted'), 'false');
  assert.equal(unencOk.buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC), true);
  // D1: downloaded file contains NO Plaid secret and NO password hash/salt!
  for (const secret of [plaidProdSecret, plaidSbSecret, pwHash, pwSalt]) {
    assert.equal(unencOk.buf.includes(Buffer.from(secret, 'utf8')), false, `unencrypted backup must not contain ${secret}`);
  }

  // 2. Encrypted download (default).
  const bkpPass = 'mountain-river-backup-99';
  const encRes = await reqBinary(base, '/api/backups/download', { body: { passphrase: bkpPass } });
  assert.equal(encRes.status, 200);
  assert.equal(encRes.headers.get('cache-control'), 'no-store');
  assert.equal(encRes.headers.get('x-backup-encrypted'), 'true');
  assert.equal(encRes.buf.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC), true);
  const decCheck = await decryptBackupBuffer(encRes.buf, bkpPass);
  for (const secret of [plaidProdSecret, plaidSbSecret, pwHash, pwSalt]) {
    assert.equal(encRes.buf.includes(Buffer.from(secret, 'utf8')), false);
    assert.equal(decCheck.sqliteBytes.includes(Buffer.from(secret, 'utf8')), false);
  }

  // 3. Mutate live data AFTER backup so we can prove restore brings original data back!
  db.prepare('DELETE FROM transactions').run();
  db.prepare(`UPDATE balance_snapshots SET current_cents = 100 WHERE account_id = ?`).run(acctId);
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 0);

  // 4. Wrong passphrase & damaged file fail cleanly with current data untouched!
  const wrongPassRestore = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: encRes.buf.toString('base64'), passphrase: 'wrong-passphrase-123', confirm: true },
  });
  assert.equal(wrongPassRestore.status, 400);
  assert.equal(wrongPassRestore.json.code, 'WRONG_PASSPHRASE');
  assert.equal(runtime.current.db.prepare('SELECT current_cents FROM balance_snapshots WHERE account_id = ?').pluck().get(acctId), 100);

  const damagedBuf = Buffer.concat([SQLITE_MAGIC, crypto.randomBytes(2048)]);
  const damagedRestore = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: damagedBuf.toString('base64'), confirm: true },
  });
  assert.equal(damagedRestore.status, 400);
  assert.equal(damagedRestore.json.code, 'CORRUPT_BACKUP');
  assert.equal(runtime.current.db.prepare('SELECT current_cents FROM balance_snapshots WHERE account_id = ?').pluck().get(acctId), 100);

  // 5. Newer-version backup (both header appVersion AND unknown migration) refused with 409 NEWER_VERSION!
  const newerHeaderBuf = await encryptBackupBuffer(unencOk.buf, bkpPass, { appVersion: '99.0.0' });
  const newerHeaderRes = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: newerHeaderBuf.toString('base64'), passphrase: bkpPass },
  });
  assert.equal(newerHeaderRes.status, 409);
  assert.equal(newerHeaderRes.json.code, 'NEWER_VERSION');

  const futureDbPath = path.join(dir, 'future.db');
  fs.writeFileSync(futureDbPath, unencOk.buf);
  const fdb = new Database(futureDbPath);
  fdb.prepare(`INSERT INTO schema_migrations (name) VALUES ('999_future_feature.sql')`).run();
  fdb.close();
  const futureMigRes = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: fs.readFileSync(futureDbPath).toString('base64'), confirm: true },
  });
  assert.equal(futureMigRes.status, 409);
  assert.equal(futureMigRes.json.code, 'NEWER_VERSION');
  assert.equal(runtime.current.db.prepare('SELECT current_cents FROM balance_snapshots WHERE account_id = ?').pluck().get(acctId), 100);

  // 6. Inspect + Restore encrypted backup -> accounts, transactions & manual entries restored EXACTLY!
  const inspectRes = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: encRes.buf.toString('base64'), passphrase: bkpPass },
  });
  assert.equal(inspectRes.status, 200);
  assert.equal(inspectRes.json.preview.accountsCount, 1);
  assert.equal(inspectRes.json.preview.transactionsCount, 2);
  assert.equal(inspectRes.json.preview.manualEntriesCount, 1);
  assert.equal(inspectRes.json.preview.firstDate, '2026-11-10');
  assert.equal(inspectRes.json.preview.lastDate, '2026-11-15');

  const restoreRes = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: encRes.buf.toString('base64'), passphrase: bkpPass, confirm: true },
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.json.ok, true);
  assert.match(restoreRes.json.safetyBackupFilename, /before-restore/);

  const restoredTxs = runtime.current.db.prepare('SELECT description, amount_cents FROM transactions ORDER BY date').all();
  assert.deepEqual(restoredTxs, [
    { description: 'Blue Bottle Coffee', amount_cents: 1495 },
    { description: 'Direct Deposit', amount_cents: -250000 },
  ]);
  assert.equal(runtime.current.db.prepare('SELECT current_cents FROM balance_snapshots WHERE account_id = ?').pluck().get(acctId), 425000);
  assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM manual_entries').pluck().get(), 1);

  // Safety backup is listed by GET /api/backups!
  const listRes = await reqJson(base, '/api/backups');
  assert.equal(listRes.status, 200);
  assert.ok(listRes.json.backups.some((b) => b.filename === restoreRes.json.safetyBackupFilename));
});

test('PR-12: keeps banks linked after backup (NULL cursor), keeps Production count from dropping, blocks LINK_IN_PROGRESS, and expires/wipes backup link_sessions without asking Plaid', { timeout: 40_000 }, async (t) => {
  const dir = mkTmpDir('pfd-bkp-banks-');
  let plaidGetSessionCalls = 0;

  createSettingsStore(dir).update((s) => ({
    ...s,
    mode: 'real',
    plaid: {
      ...s.plaid,
      clientId: 'client-keep-banks',
      secrets: { sandbox: 'sb-secret-kb', production: 'prod-secret-kb' },
      plan: 'trial',
    },
  }));

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    autoPollLinkSessions: false,
    plaidFactory: (c) => {
      const inner = createFakePlaid({ env: c.env, enabled: c.enabled });
      inner.getLinkSession = async (lt) => {
        plaidGetSessionCalls += 1;
        return { started: false, results: [], lastFinishedAt: null, lastExit: null };
      };
      return inner;
    },
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const fp = runtime.current.db.prepare('SELECT 1').get() && (await reqJson(base, '/api/status')).json;
  assert.ok(fp);

  // Seed Bank A + an unfinished link_session INSIDE the DB, then take a local raw backup so the backup contains that pending link_session!
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, sync_cursor, status)
       VALUES ('plaid', 'production', 'item-bank-a', 'access-bank-a', 'Bank A', 'cursor-a-1', 'active')`
    )
    .run();
  runtime.current.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, link_token, hosted_url, public_token, status, created_at, expires_at)
       VALUES ('old-bkp-session', 'production', 'new', 'link-stale-token', 'https://hosted.example/stale', 'public-stale-token', 'pending', datetime('now', '-5 minutes'), datetime('now', '+25 minutes'))`
    )
    .run();
  const backupFile = path.basename(
    backupDatabase(runtime.current.db, runtime.current.config.databasePath, 'with-pending', { manual: true })
  );

  // Finish the old session on the live DB, then link Bank B AFTER the backup was taken!
  runtime.current.db.prepare(`UPDATE link_sessions SET status = 'expired', link_token = NULL, public_token = NULL WHERE id = 'old-bkp-session'`).run();
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, sync_cursor, status, plaid_client)
       VALUES ('plaid', 'production', 'item-bank-b', 'access-bank-b', 'Bank B', 'cursor-b-9', 'active', (SELECT plaid_client FROM connections WHERE provider_item_id = 'item-bank-a'))`
    )
    .run();
  // Raise counter by reloading or checking status: 2 production connections now!
  await runtime.reload({ force: true });
  const statusBefore = await reqJson(base, '/api/status');
  assert.equal(statusBefore.json.productionConnectionsUsed, 2);

  // 1. Active new production link session in flight -> restore MUST be refused with 409 LINK_IN_PROGRESS!
  runtime.current.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, link_token, status, created_at, expires_at)
       VALUES ('live-in-flight', 'production', 'new', 'link-live-1', 'pending', datetime('now'), datetime('now', '+20 minutes'))`
    )
    .run();
  const blocked = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { localFilename: backupFile, confirm: true },
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.code, 'LINK_IN_PROGRESS');
  assert.ok(blocked.json.until);

  // Clear live link session -> inspect shows Bank B will be preserved!
  runtime.current.db.prepare(`UPDATE link_sessions SET status = 'cancelled' WHERE id = 'live-in-flight'`).run();
  const preview = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { localFilename: backupFile },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.preview.preservedConnectionsCount, 1);
  assert.deepEqual(preview.json.preview.preservedConnectionNames, ['Bank B']);

  // 2. Restore succeeds: Bank B is preserved with NULL cursor, Production count stays 2,
  //    and old-bkp-session is expired + tokens wiped WITHOUT asking Plaid!
  plaidGetSessionCalls = 0;
  const restored = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { localFilename: backupFile, confirm: true },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.restored.preservedConnectionsCount, 1);

  const conns = runtime.current.db
    .prepare('SELECT provider_item_id, institution_name, sync_cursor, access_token FROM connections ORDER BY provider_item_id')
    .all();
  assert.deepEqual(conns, [
    { provider_item_id: 'item-bank-a', institution_name: 'Bank A', sync_cursor: 'cursor-a-1', access_token: 'access-bank-a' },
    { provider_item_id: 'item-bank-b', institution_name: 'Bank B', sync_cursor: null, access_token: 'access-bank-b' },
  ]);

  const statusAfter = await reqJson(base, '/api/status');
  assert.equal(statusAfter.json.productionConnectionsUsed, 2, 'Production connection count must never drop on restore');

  const bkpSess = runtime.current.db
    .prepare(`SELECT status, link_token, hosted_url, public_token FROM link_sessions WHERE id = 'old-bkp-session'`)
    .get();
  assert.deepEqual(bkpSess, { status: 'expired', link_token: null, hosted_url: null, public_token: null });
  assert.equal(plaidGetSessionCalls, 0, 'restore must close backup link_sessions without asking Plaid');
});

test('PR-12: who is signed in comes from NOW (not the backup) for both browsers and AI apps, and remote download/restore enforce D9 step-up', { timeout: 40_000 }, async (t) => {
  const dir = mkTmpDir('pfd-bkp-auth-');
  let fakeNowMs = Date.now();
  const now = () => fakeNowMs;
  const password = 'backup-stepup-passphrase-77';

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      APP_PASSWORD: password,
      WEB_PUBLIC_URL: 'https://backup.example.com',
      WEB_PUBLIC_PORT: '0',
      MCP_ENABLED: 'true',
      MCP_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await runtime.start();
  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
  const mcpBase = `http://127.0.0.1:${runtime.addresses().mcp.port}`;

  // Browser 1 signs in & AI App 1 is approved -> take raw local backup containing both!
  const browser1 = await loginOn(pubBase, password, { 'X-Forwarded-For': '198.51.100.1' });
  assert.equal(browser1.status, 200);
  const ai1 = await completeMcpOAuth(mcpBase, password);
  assert.equal((await callMcpInit(mcpBase, ai1.tokens.access_token)).status, 200);

  const backupWithOldAuth = path.basename(
    backupDatabase(runtime.current.db, runtime.current.config.databasePath, 'old-auth', { manual: true })
  );

  // Sign out Browser 1 and revoke AI App 1!
  assert.equal((await reqJson(pubBase, '/logout', { method: 'POST', body: {}, cookie: browser1.cookie })).status, 200);
  runtime.current.db.prepare('DELETE FROM mcp_oauth_tokens').run();
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: browser1.cookie })).status, 401);
  assert.equal((await callMcpInit(mcpBase, ai1.tokens.access_token)).status, 401);

  // Sign in Browser 2 and approve AI App 2!
  const browser2 = await loginOn(pubBase, password, { 'X-Forwarded-For': '198.51.100.2' });
  assert.equal(browser2.status, 200);
  const ai2 = await completeMcpOAuth(mcpBase, password);
  assert.equal((await callMcpInit(mcpBase, ai2.tokens.access_token)).status, 200);

  // Advance clock 16 minutes -> remote download & restore MUST return 403 REAUTH_REQUIRED (D9)!
  fakeNowMs += 16 * 60 * 1000;
  const staleDownload = await reqBinary(pubBase, '/api/backups/download', {
    cookie: browser2.cookie,
    body: { passphrase: 'remote-download-pass-12' },
  });
  assert.equal(staleDownload.status, 403);
  assert.equal(staleDownload.json.code, 'REAUTH_REQUIRED');

  const staleRestore = await reqJson(pubBase, '/api/backups/restore', {
    method: 'POST',
    cookie: browser2.cookie,
    body: { localFilename: backupWithOldAuth, confirm: true },
  });
  assert.equal(staleRestore.status, 403);
  assert.equal(staleRestore.json.code, 'REAUTH_REQUIRED');

  // Fresh sign-in for Browser 2 -> download and restore both succeed!
  const freshB2 = await loginOn(pubBase, password, { 'X-Forwarded-For': '198.51.100.2' });
  assert.equal(freshB2.status, 200);

  const okDownload = await reqBinary(pubBase, '/api/backups/download', {
    cookie: freshB2.cookie,
    body: { passphrase: 'remote-download-pass-12' },
  });
  assert.equal(okDownload.status, 200);

  const okRestore = await reqJson(pubBase, '/api/backups/restore', {
    method: 'POST',
    cookie: freshB2.cookie,
    body: { localFilename: backupWithOldAuth, confirm: true },
  });
  assert.equal(okRestore.status, 200);

  // Browser 1 & AI App 1 (signed out AFTER backup) MUST STILL be signed out!
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: browser1.cookie })).status, 401);
  assert.equal((await callMcpInit(mcpBase, ai1.tokens.access_token)).status, 401);

  // Browser 2 & AI App 2 (signed in NOW) MUST STAY signed in!
  assert.equal((await reqJson(pubBase, '/api/status', { cookie: freshB2.cookie })).status, 200);
  assert.equal((await callMcpInit(mcpBase, ai2.tokens.access_token)).status, 200);
});

// ---------------------------------------------------------------------------
// Real Chrome CDP Browser test (Rule 12 & Rule 13)

async function focusElement(cdp, selector) {
  await cdp.send('Page.bringToFront');
  await cdp.evalJs(
    `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('Missing ' + ${JSON.stringify(selector)}); el.focus(); })()`
  );
  await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
}

test('PR-12 (Browser): encrypted download form, warned unencrypted opt-in, local backup preview & restore with D9 step-up, and hidden without capability', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir('pfd-bkp-ui-');
  let fakeNowMs = Date.now();
  const now = () => fakeNowMs;
  const password = 'browser-backup-passphrase-44';

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      APP_PASSWORD: password,
      WEB_PUBLIC_URL: 'https://bkp-ui.example.com',
      WEB_PUBLIC_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    now,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  // Also spin up a direct createApp without capabilities.backups (like the Live Demo).
  const noBkpDb = openDatabase(':memory:');
  const noBkpApp = createApp({ db: noBkpDb, plaid: createFakePlaid() });
  let noBkpServer = null;
  let cdp = null;

  t.after(async () => {
    await cdp?.close();
    await runtime.stop();
    noBkpServer?.close();
    noBkpDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  noBkpServer = await new Promise((resolve) => {
    const s = noBkpApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  await runtime.start();

  // Seed Bank A and create a local backup, then seed Bank B so preview shows preserved Bank B!
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
       VALUES ('plaid', 'production', 'item-ui-a', 'access-ui-a', 'UI Bank A', 'active')`
    )
    .run();
  const localBackupName = path.basename(
    backupDatabase(runtime.current.db, runtime.current.config.databasePath, 'ui-snap', { manual: true })
  );
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
       VALUES ('plaid', 'production', 'item-ui-b', 'access-ui-b', 'UI Bank B', 'active')`
    )
    .run();

  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;
  const noBkpBase = `http://127.0.0.1:${noBkpServer.address().port}`;

  cdp = await createCdpClient(chromePath, { prefix: 'pfd-bkp-ui-cdp-', signal: t.signal });

  // 1. Sign in on public port and open Settings -> Backups & restore.
  await cdp.send('Page.navigate', { url: `${pubBase}/login.html` });
  await cdp.waitFor(`Boolean(document.getElementById('password') && document.getElementById('password').offsetParent !== null)`);
  await focusElement(cdp, '#password');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`location.pathname === '/' && Boolean(document.querySelector('.view[data-view="overview"]:not([hidden])'))`);

  await cdp.evalJs(`location.hash = '#/settings'`);
  await cdp.waitFor(
    `Boolean(document.querySelector('.view[data-view="settings"]:not([hidden])') && document.getElementById('bkp-dl-pass') && document.getElementById('bkp-dl-pass').offsetParent !== null)`
  );

  // 2. Unencrypted button starts disabled until warning checkbox is checked.
  await focusElement(cdp, '#bkp-unenc-details > summary');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('bkp-unenc-details')?.open && document.getElementById('bkp-unenc-btn'))`);
  assert.equal(await cdp.evalJs(`document.getElementById('bkp-unenc-btn').disabled`), true);
  await focusElement(cdp, '#bkp-unenc-ack');
  await cdp.pressKey(' ', 'Space', 32);
  await cdp.waitFor(`document.getElementById('bkp-unenc-btn')?.disabled === false`);

  // 3. Encrypted download works and clears passphrases.
  await focusElement(cdp, '#bkp-dl-pass');
  await cdp.typeText('ui-download-secret-99');
  await focusElement(cdp, '#bkp-dl-confirm');
  await cdp.typeText('ui-download-secret-99');
  await focusElement(cdp, '#bkp-dl-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('bkp-notice')?.textContent || '').includes('Encrypted backup downloaded')`);
  assert.equal(await cdp.evalJs(`document.getElementById('bkp-dl-pass').value`), '');

  // 4. Click Preview & restore on the local copy -> preview names preserved UI Bank B -> advance clock 16m -> D9 step-up fires -> restore succeeds!
  const localBtnSel = `button[data-local-backup="${localBackupName}"]`;
  await cdp.waitFor(`Boolean(document.querySelector(${JSON.stringify(localBtnSel)}))`);
  await focusElement(cdp, localBtnSel);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('bkp-preview')?.textContent || '').includes('UI Bank B')`);

  fakeNowMs += 16 * 60 * 1000;
  await focusElement(cdp, '#bkp-confirm-restore-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.querySelector('#ask-fields input[type="password"]'))`);
  await focusElement(cdp, '#ask-fields input[type="password"]');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);

  await cdp.waitFor(`!document.getElementById('ask')?.open && (document.getElementById('bkp-notice')?.textContent || '').includes('Backup restored')`);
  const noticeText = await cdp.evalJs(`document.getElementById('bkp-notice').textContent`);
  assert.match(noticeText, /Kept 1 bank connection/);
  assert.match(noticeText, /before-restore/);

  // 5. Without capabilities.backups (direct createApp / Live Demo): #backups-section stays hidden!
  await cdp.send('Page.navigate', { url: `${noBkpBase}/#/settings` });
  await cdp.waitFor(`Boolean(document.querySelector('.view[data-view="settings"]:not([hidden])') && document.getElementById('connections')?.children.length > 0)`);
  assert.equal(await cdp.evalJs(`document.getElementById('backups-section').hidden`), true);
});

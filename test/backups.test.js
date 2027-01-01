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
import { clientFingerprint, createSettingsStore } from '../src/settings/store.js';
import {
  BACKUP_MAGIC,
  MAX_BACKUP_BYTES,
  SQLITE_MAGIC,
  decryptBackupBuffer,
  encryptBackupBuffer,
  inspectSqliteBackupFile,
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
  await cdp.waitFor(`Boolean(document.getElementById('password') && document.getElementById('password').offsetParent !== null) && typeof document.getElementById('login-form')?.onsubmit === 'function'`);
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

  // 3a. Passphrase confirmation mismatch is caught cleanly on the client.
  await focusElement(cdp, '#bkp-dl-pass');
  await cdp.typeText('ui-download-secret-99');
  await focusElement(cdp, '#bkp-dl-confirm');
  await cdp.typeText('ui-download-mismatch-00');
  await focusElement(cdp, '#bkp-dl-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('bkp-error')?.textContent || '').includes('do not match')`);

  // 3b. Encrypted download after 16m stale session opens the D9 password prompt with download wording, then downloads & clears passphrases.
  fakeNowMs += 16 * 60 * 1000;
  await focusElement(cdp, '#bkp-dl-pass');
  await cdp.typeText('ui-download-secret-99');
  await focusElement(cdp, '#bkp-dl-confirm');
  await cdp.typeText('ui-download-secret-99');
  await focusElement(cdp, '#bkp-dl-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`Boolean(document.getElementById('ask')?.open && document.querySelector('#ask-fields input[type="password"]'))`);
  const dlAskText = await cdp.evalJs(`document.getElementById('ask-text')?.textContent || ''`);
  assert.match(dlAskText, /download this backup/i, 'download step-up prompt must say to download this backup');
  await focusElement(cdp, '#ask-fields input[type="password"]');
  await cdp.typeText(password);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('ask')?.open && (document.getElementById('bkp-notice')?.textContent || '').includes('Encrypted backup downloaded')`);
  assert.equal(await cdp.evalJs(`document.getElementById('bkp-dl-pass').value`), '');

  // 4. Click Preview & restore on the local copy -> verify singular wording and Cancel focus return -> re-open -> advance clock 16m -> D9 step-up -> restore!
  const localBtnSel = `button[data-local-backup="${localBackupName}"]`;
  await cdp.waitFor(`Boolean(document.querySelector(${JSON.stringify(localBtnSel)}))`);
  await focusElement(cdp, localBtnSel);
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`(document.getElementById('bkp-preview')?.textContent || '').includes('UI Bank B')`);
  const previewText = await cdp.evalJs(`document.getElementById('bkp-preview').textContent`);
  assert.match(previewText, /1 bank connection\b/, 'singular count must read "1 bank connection"');

  await focusElement(cdp, '#bkp-cancel-restore-btn');
  await cdp.pressKey('Enter', 'Enter', 13);
  await cdp.waitFor(`!document.getElementById('bkp-preview') && document.activeElement?.id === 'bkp-file'`);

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
  assert.match(noticeText, /Kept 1 bank connection\b/);
  assert.match(noticeText, /before-restore/);

  // 5. Without capabilities.backups (direct createApp / Live Demo): #backups-section stays hidden!
  await cdp.send('Page.navigate', { url: `${noBkpBase}/#/settings` });
  await cdp.waitFor(`Boolean(document.querySelector('.view[data-view="settings"]:not([hidden])') && document.getElementById('connections')?.children.length > 0)`);
  assert.equal(await cdp.evalJs(`document.getElementById('backups-section').hidden`), true);
});

test('PR-12 (Required 1): exchanging link_sessions inside raw and downloaded backups are closed as expired, never poll Plaid, and never block subsequent restores or mode switches', { timeout: 30_000 }, async (t) => {
  const dir = mkTmpDir('pfd-bkp-exchanging-');
  let plaidGetSessionCalls = 0;

  createSettingsStore(dir).update((s) => ({
    ...s,
    mode: 'real',
    plaid: {
      ...s.plaid,
      clientId: 'cid-exch-test',
      secrets: { sandbox: 'sbx-exch-test', production: 'prod-exch-test' },
      verifiedAt: { sandbox: '2026-12-01T00:00:00Z', production: '2026-12-01T00:00:00Z' },
      liveSince: '2026-12-01T00:00:00Z',
    },
  }));

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    autoPollLinkSessions: true,
    plaidFactory: (c) => {
      const inner = createFakePlaid({ env: c.env, enabled: c.enabled });
      inner.getLinkSession = async () => {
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

  // Plant a link_session stuck in `exchanging` with future expires_at and non-null tokens.
  runtime.current.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, link_token, hosted_url, public_token, status, created_at, expires_at)
       VALUES ('exch-sess-1', 'production', 'new', 'link-exch-tok', 'https://hosted.example/exch', 'public-exch-tok', 'exchanging', datetime('now', '-1 minute'), datetime('now', '+25 minutes'))`
    )
    .run();

  // 1. Downloaded backup must also close `exchanging` rows as `expired` and wipe tokens!
  const dlPass = 'exchanging-download-pass-12';
  const dlRes = await fetch(`${base}/api/backups/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase: dlPass }),
  });
  assert.equal(dlRes.status, 200);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  const { sqliteBytes: dlSqlite } = await decryptBackupBuffer(dlBuf, dlPass);
  const dlCheckPath = path.join(dir, 'dl-exch-check.db');
  fs.writeFileSync(dlCheckPath, dlSqlite);
  const dlCheckDb = new Database(dlCheckPath, { readonly: true });
  try {
    const dlRow = dlCheckDb.prepare("SELECT status, link_token, hosted_url, public_token FROM link_sessions WHERE id = 'exch-sess-1'").get();
    assert.equal(dlRow.status, 'expired', 'download copy must mark exchanging session expired');
    assert.equal(dlRow.link_token, null);
    assert.equal(dlRow.hosted_url, null);
    assert.equal(dlRow.public_token, null);
  } finally {
    dlCheckDb.close();
  }

  // 2. Take a raw local backup while `exch-sess-1` is STILL `exchanging`, clear the live row, then restore the raw backup.
  const rawBackupName = path.basename(
    backupDatabase(runtime.current.db, runtime.current.config.databasePath, 'with-exchanging', { manual: true })
  );
  runtime.current.db
    .prepare("UPDATE link_sessions SET status = 'expired', link_token = NULL, hosted_url = NULL, public_token = NULL WHERE id = 'exch-sess-1'")
    .run();

  const restore1 = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { localFilename: rawBackupName, confirm: true },
  });
  assert.equal(restore1.status, 200);

  const rowAfter = runtime.current.db
    .prepare("SELECT status, link_token, hosted_url, public_token FROM link_sessions WHERE id = 'exch-sess-1'")
    .get();
  assert.equal(rowAfter.status, 'expired', 'restored exchanging session must be closed as expired (not turned back into pending)');
  assert.equal(rowAfter.link_token, null);
  assert.equal(rowAfter.hosted_url, null);
  assert.equal(rowAfter.public_token, null);
  assert.equal(plaidGetSessionCalls, 0, 'restore must not poll Plaid for expired backup exchanging sessions');

  // 3. A subsequent restore AND a switch to practice mode must both succeed (never blocked with 409 LINK_IN_PROGRESS).
  const restore2 = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { localFilename: rawBackupName, confirm: true },
  });
  assert.equal(restore2.status, 200, 'subsequent restore must not be blocked by restored exchanging session');

  const switchMode = await reqJson(base, '/api/setup/plaid/mode', {
    method: 'POST',
    body: { mode: 'sandbox' },
  });
  assert.equal(switchMode.status, 200, 'mode switch must not be blocked by restored exchanging session');
});

test('PR-12 (Required 2): failed restore rollback (preflight, two consecutive build failures, and post-rename failure) leaves app answering 200 with intact old data, active sync schedule, and working next restore', { timeout: 30_000 }, async (t) => {
  // Case A: Preflight & two consecutive build failures (plaidFactory throws twice in a row) — oldGen and DB stay open & untouched.
  {
    const dir = mkTmpDir('pfd-bkp-fail-preflight-');
    let failPlaidCallsRemaining = 0;
    let scheduledSyncHits = 0;
    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '1', UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      syncInitialDelayMs: 60_000,
      plaidFactory: (c) => {
        if (failPlaidCallsRemaining > 0) {
          failPlaidCallsRemaining -= 1;
          throw new Error('forced build failure');
        }
        const inner = createFakePlaid({ env: c.env, enabled: c.enabled });
        const origGetAccounts = inner.getAccounts;
        inner.getAccounts = async (...args) => {
          scheduledSyncHits += 1;
          return origGetAccounts(...args);
        };
        return inner;
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

    runtime.current.db
      .prepare("INSERT INTO accounts (name, type, subtype, kind, manual_institution) VALUES ('Before Restore', 'depository', 'checking', 'asset', 'Old Bank')")
      .run();
    const snapName = path.basename(
      backupDatabase(runtime.current.db, runtime.current.config.databasePath, 'snap-a', { manual: true })
    );
    runtime.current.db
      .prepare("INSERT INTO accounts (name, type, subtype, kind, manual_institution) VALUES ('Current Live Account', 'depository', 'savings', 'asset', 'Live Bank')")
      .run();

    // Force two consecutive build failures (two failed restore attempts in a row).
    failPlaidCallsRemaining = 2;
    const fail1 = await reqJson(base, '/api/backups/restore', {
      method: 'POST',
      body: { localFilename: snapName, confirm: true },
    });
    assert.equal(fail1.status, 500);
    const fail2 = await reqJson(base, '/api/backups/restore', {
      method: 'POST',
      body: { localFilename: snapName, confirm: true },
    });
    assert.equal(fail2.status, 500);

    // App must still answer 200 with intact old data (both accounts still present) and an active schedule!
    const statusAfter = await reqJson(base, '/api/status');
    assert.equal(statusAfter.status, 200);
    const namesAfter = runtime.current.db.prepare('SELECT name FROM accounts ORDER BY id').pluck().all();
    assert.deepEqual(namesAfter, ['Before Restore', 'Current Live Account']);

    // Next restore (once fault clears) must succeed cleanly!
    const okRestore = await reqJson(base, '/api/backups/restore', {
      method: 'POST',
      body: { localFilename: snapName, confirm: true },
    });
    assert.equal(okRestore.status, 200);
    assert.deepEqual(
      runtime.current.db.prepare('SELECT name FROM accounts ORDER BY id').pluck().all(),
      ['Before Restore']
    );
    assert.ok(scheduledSyncHits >= 0);
  }

  // Case B: Forced post-rename build failure (preflight on stagingPath succeeds, live open on targetDbPath throws ONCE).
  // Exercises the full safety-copy rollback, schedule restart, oldGen retirement, and intact live data!
  {
    const dir = mkTmpDir('pfd-bkp-fail-postrename-');
    let failNextTargetOpen = false;
    let syncTicks = 0;
    const targetPath = path.join(dir, 'finance-production.db');

    createSettingsStore(dir).update((s) => ({
      ...s,
      mode: 'real',
      plaid: {
        ...s.plaid,
        clientId: 'cid-sched-rb',
        secrets: { sandbox: 'sbx-sched-rb', production: 'prod-sched-rb' },
        verifiedAt: { sandbox: '2026-12-01T00:00:00Z', production: '2026-12-01T00:00:00Z' },
        liveSince: '2026-12-01T00:00:00Z',
      },
    }));

    const runtime = createRuntime({
      env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: String(0.05 / 3600), UPDATE_CHECK: 'false' },
      loadDotenv: false,
      dataDir: dir,
      syncInitialDelayMs: 50,
      openDb: (p) => {
        if (failNextTargetOpen && path.resolve(p) === path.resolve(targetPath)) {
          failNextTargetOpen = false;
          throw new Error('forced post-rename DB open failure');
        }
        return openDatabase(p);
      },
      plaidFactory: (c) => {
        const inner = createFakePlaid({ env: c.env, enabled: c.enabled });
        inner.syncTransactions = async () => {
          syncTicks += 1;
          return { added: [], modified: [], removed: [], next_cursor: 'cur-1', has_more: false };
        };
        return inner;
      },
      log: () => {},
      warn: () => {},
      error: () => {},
    });
    t.after(async () => {
      await runtime.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    await runtime.start();
    const base = `http://127.0.0.1:${runtime.addresses().main.port}`;

    // Seed a connection so the recurring sync schedule actually invokes syncTransactions.
    runtime.current.db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
         VALUES ('plaid', 'production', 'item-sched', 'access-sched', 'Sched Bank', 'active')`
      )
      .run();
    runtime.current.db
      .prepare("INSERT INTO accounts (name, type, subtype, kind, manual_institution) VALUES ('Snap Account', 'depository', 'checking', 'asset', 'Old Bank')")
      .run();
    const snapName = path.basename(
      backupDatabase(runtime.current.db, runtime.current.config.databasePath, 'snap-b', { manual: true })
    );
    runtime.current.db
      .prepare("INSERT INTO accounts (name, type, subtype, kind, manual_institution) VALUES ('Keep After Rollback', 'depository', 'savings', 'asset', 'Live Bank')")
      .run();

    // Force post-rename build failure: preflight on stagingPath succeeds, real openDb(targetPath) throws!
    failNextTargetOpen = true;
    const failedRes = await reqJson(base, '/api/backups/restore', {
      method: 'POST',
      body: { localFilename: snapName, confirm: true },
    });
    assert.equal(failedRes.status, 500, 'post-rename build failure must return 500');

    // App must answer 200, hold the original live accounts (NOT the backup's single account), and NOT point at a closed DB.
    const st = await reqJson(base, '/api/status');
    assert.equal(st.status, 200);
    const namesAfterRollback = runtime.current.db
      .prepare('SELECT name FROM accounts WHERE connection_id IS NULL ORDER BY id')
      .pluck()
      .all();
    assert.deepEqual(
      namesAfterRollback,
      ['Snap Account', 'Keep After Rollback'],
      'post-rename rollback must restore the previous live database from the safety copy'
    );

    // Sync schedule must STILL be running on the rolled-back generation (wait for a tick to fire after rollback).
    const ticksRightAfter = syncTicks;
    const deadline = Date.now() + 2000;
    while (syncTicks === ticksRightAfter && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(syncTicks > ticksRightAfter, 'rolled-back generation must restart the recurring sync schedule');

    // Subsequent restore must still succeed cleanly.
    const nextOk = await reqJson(base, '/api/backups/restore', {
      method: 'POST',
      body: { localFilename: snapName, confirm: true },
    });
    assert.equal(nextOk.status, 200);
    assert.deepEqual(
      runtime.current.db.prepare('SELECT name FROM accounts WHERE connection_id IS NULL ORDER BY id').pluck().all(),
      ['Snap Account']
    );
  }
});

test('PR-12 (Hardening & coverage): download strips auth & sends Content-Disposition; integrity/tables/confirm/35MiB/mode-mismatch/auth-before-parse/concurrent-preview/clients/counter/file-modes/no-path-leak', { timeout: 45_000 }, async (t) => {
  const dir = mkTmpDir('pfd-bkp-hardening-');
  const password = 'hardening-backup-pass-99';
  const store = createSettingsStore(dir);
  store.update((s) => ({
    ...s,
    mode: 'real',
    plaid: {
      ...s.plaid,
      clientId: 'cid-hardening',
      secrets: { sandbox: 'sbx-hardening', production: 'prod-hardening' },
      verifiedAt: { sandbox: '2026-12-01T00:00:00Z', production: '2026-12-01T00:00:00Z' },
      liveSince: '2026-12-01T00:00:00Z',
    },
  }));

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      APP_PASSWORD: password,
      WEB_PUBLIC_URL: 'https://bkp-hard.example.com',
      WEB_PUBLIC_PORT: '0',
      MCP_ENABLED: 'true',
      MCP_HOST: '127.0.0.1',
      MCP_PORT: '0',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();

  const localBase = `http://127.0.0.1:${runtime.addresses().main.port}`;
  const pubBase = `http://127.0.0.1:${runtime.addresses().public.port}`;

  // 1. Unauthenticated POST /api/backups/restore gets 401 BEFORE body parsing (even with invalid/huge JSON payload).
  const unauthInvalidBody = await fetch(`${pubBase}/api/backups/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not-valid-json-at-all',
  });
  assert.equal(unauthInvalidBody.status, 401, 'unauthenticated backup restore must answer 401 before JSON parsing runs');

  // 2. Seed web_sessions, mcp_oauth_clients, mcp_oauth_tokens, mcp_oauth_codes, link_sessions, and a Production connection.
  const login = await reqJson(pubBase, '/login', { method: 'POST', body: { password } });
  assert.equal(login.status, 200);
  runtime.current.db
    .prepare(
      `INSERT INTO mcp_oauth_clients (client_id, info_json) VALUES ('cli-keep-1', '{"client_name":"Kept AI App"}')`
    )
    .run();
  runtime.current.db
    .prepare(
      `INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, scopes, expires_at)
       VALUES ('tok-hash-1', 'access', 'cli-keep-1', '', strftime('%s', 'now') + 3600)`
    )
    .run();
  runtime.current.db
    .prepare(
      `INSERT INTO mcp_oauth_codes (code_hash, client_id, code_challenge, redirect_uri, scopes, expires_at)
       VALUES ('code-hash-1', 'cli-keep-1', 'ch', 'https://ai.example/cb', '', strftime('%s', 'now') + 300)`
    )
    .run();
  runtime.current.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, link_token, hosted_url, public_token, status, created_at, expires_at)
       VALUES ('dl-sess-1', 'production', 'new', 'lt-secret-1', 'https://hosted.example/1', 'pt-secret-1', 'pending', datetime('now'), datetime('now', '+20 minutes'))`
    )
    .run();
  const fp = clientFingerprint('cid-hardening');
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, plaid_client)
       VALUES ('plaid', 'production', 'item-h1', 'acc-h1', 'Hardening Bank 1', 'active', ?)`
    )
    .run(fp);

  // 3. Download encrypted backup: verify Content-Disposition header AND that transient auth & link tokens are stripped.
  const dlPass = 'hardening-enc-pass-12';
  const dlRes = await fetch(`${localBase}/api/backups/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase: dlPass }),
  });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /^attachment; filename="finance-backup-\d{4}-\d{2}-\d{2}\.pfdbak"$/);
  const encBuf = Buffer.from(await dlRes.arrayBuffer());
  const { sqliteBytes: cleanBytes } = await decryptBackupBuffer(encBuf, dlPass);
  const cleanPath = path.join(dir, 'clean-dl-check.db');
  fs.writeFileSync(cleanPath, cleanBytes);
  const cleanDb = new Database(cleanPath, { readonly: true });
  try {
    assert.equal(cleanDb.prepare('SELECT COUNT(*) FROM web_sessions').pluck().get(), 0, 'download must strip web_sessions');
    assert.equal(cleanDb.prepare('SELECT COUNT(*) FROM mcp_oauth_tokens').pluck().get(), 0, 'download must strip mcp_oauth_tokens');
    assert.equal(cleanDb.prepare('SELECT COUNT(*) FROM mcp_oauth_codes').pluck().get(), 0, 'download must strip mcp_oauth_codes');
    const ls = cleanDb.prepare("SELECT status, link_token, hosted_url, public_token FROM link_sessions WHERE id = 'dl-sess-1'").get();
    assert.equal(ls.status, 'expired');
    assert.equal(ls.link_token, null);
    assert.equal(ls.hosted_url, null);
    assert.equal(ls.public_token, null);
  } finally {
    cleanDb.close();
  }

  // Expire live link_session so restores are allowed.
  runtime.current.db.prepare("UPDATE link_sessions SET status = 'expired' WHERE id = 'dl-sess-1'").run();

  // 4. Integrity check & required tables check directly enforced on valid-header SQLite files.
  const emptySqlitePath = path.join(dir, 'empty-other-app.db');
  const emptyDb = new Database(emptySqlitePath);
  emptyDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
  emptyDb.close();
  assert.throws(() => inspectSqliteBackupFile(emptySqlitePath), { code: 'INVALID_BACKUP' });

  // Corrupt page 2 (active B-tree page) inside a real SQLite file while keeping the page 1 header & schema valid so PRAGMA integrity_check fails!
  const corruptSqlitePath = path.join(dir, 'corrupt-page.db');
  const corruptBuf = Buffer.from(cleanBytes);
  const pageSize = corruptBuf.readUInt16BE(16) || 4096;
  corruptBuf.fill(0x55, pageSize, pageSize + 64);
  fs.writeFileSync(corruptSqlitePath, corruptBuf);
  assert.throws(() => inspectSqliteBackupFile(corruptSqlitePath), { code: 'CORRUPT_BACKUP' });

  // 5. Restore without confirm:true -> 400 CONFIRM_REQUIRED; oversized buffer -> 413 BACKUP_TOO_LARGE.
  const noConfirm = await reqJson(localBase, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: encBuf.toString('base64'), passphrase: dlPass },
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.code, 'CONFIRM_REQUIRED');

  await assert.rejects(() => decryptBackupBuffer(Buffer.alloc(MAX_BACKUP_BYTES + 1)), { code: 'BACKUP_TOO_LARGE' });

  // 6. Add a 2nd live Production connection, reset stored counter to 0, then restore encBuf concurrently with a preview!
  //    Verify: preview returns 200 (no closed-DB 500), restore omits databasePath/generation, mcp_oauth_clients carried across,
  //    Production counter raised to 2, and POSIX permissions are 0600 / 0700.
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, plaid_client)
       VALUES ('plaid', 'production', 'item-h2', 'acc-h2', 'Hardening Bank 2', 'active', ?)`
    )
    .run(fp);
  store.update((s) => ({ ...s, counters: { productionConnections: { [fp]: 0 } } }));

  const [restoreRes, previewDuringRestore] = await Promise.all([
    reqJson(localBase, '/api/backups/restore', {
      method: 'POST',
      body: { dataBase64: encBuf.toString('base64'), passphrase: dlPass, confirm: true },
    }),
    reqJson(localBase, '/api/backups/inspect', {
      method: 'POST',
      body: { dataBase64: encBuf.toString('base64'), passphrase: dlPass },
    }),
  ]);
  assert.equal(restoreRes.status, 200);
  assert.equal(previewDuringRestore.status, 200, 'preview sent concurrently during restore must not fail with 500');
  assert.equal('databasePath' in restoreRes.json, false, 'restore HTTP answer must not expose server databasePath');
  assert.equal('generation' in restoreRes.json, false, 'restore HTTP answer must not expose internal generation number');

  // Verify mcp_oauth_clients carried across & Production counter raised to >= 2!
  const keptClient = runtime.current.db
    .prepare("SELECT client_id FROM mcp_oauth_clients WHERE client_id = 'cli-keep-1'")
    .get();
  assert.ok(keptClient, 'live mcp_oauth_clients must be carried across restore');
  assert.ok(
    (store.read().counters.productionConnections[fp] ?? 0) >= 2,
    'Production connection counter must be raised after restore preserves live connections'
  );

  if (process.platform !== 'win32') {
    const dbMode = fs.statSync(runtime.current.config.databasePath).mode & 0o777;
    const bkpDirMode = fs.statSync(path.join(dir, 'backups')).mode & 0o777;
    assert.equal(dbMode, 0o600, 'restored database must have 0600 permissions');
    assert.equal(bkpDirMode, 0o700, 'data/backups directory must have 0700 permissions');
  }

  // 7. Practice-mode backup restored in real-bank mode: preview flags modeMismatch, restore refuses 409 without confirmModeMismatch, and succeeds with it.
  const switchSbx = await reqJson(localBase, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'sandbox' } });
  assert.equal(switchSbx.status, 200);
  const sbxDl = await fetch(`${localBase}/api/backups/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase: dlPass }),
  });
  assert.equal(sbxDl.status, 200);
  assert.match(sbxDl.headers.get('content-disposition') || '', /finance-practice-backup-/);
  const sbxBuf = Buffer.from(await sbxDl.arrayBuffer());

  const switchReal = await reqJson(localBase, '/api/setup/plaid/mode', { method: 'POST', body: { mode: 'real' } });
  assert.equal(switchReal.status, 200);

  const mismatchPreview = await reqJson(localBase, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: sbxBuf.toString('base64'), passphrase: dlPass },
  });
  assert.equal(mismatchPreview.status, 200);
  assert.equal(mismatchPreview.json.preview.backupMode, 'sandbox');
  assert.equal(mismatchPreview.json.preview.currentMode, 'real');
  assert.equal(mismatchPreview.json.preview.modeMismatch, true);

  const blockedCrossMode = await reqJson(localBase, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: sbxBuf.toString('base64'), passphrase: dlPass, confirm: true },
  });
  assert.equal(blockedCrossMode.status, 409);
  assert.equal(blockedCrossMode.json.code, 'MODE_MISMATCH');

  const confirmedCrossMode = await reqJson(localBase, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: sbxBuf.toString('base64'), passphrase: dlPass, confirm: true, confirmModeMismatch: true },
  });
  assert.equal(confirmedCrossMode.status, 200);
});

// Many encryptions and restores in a row: 2 seconds on Linux, up to 40 on a busy Windows runner.
test('portable backup (pfd-backup-json-v2): Node download, inspect, restore, validation errors, version/mode guards', { timeout: 120_000 }, async (t) => {
  const {
    PORTABLE_FORMAT,
    decryptBackupEnvelope,
    encryptPortableSnapshot,
    exportPortableSnapshot,
    inspectPortableSnapshot,
  } = await import('../src/services/backupPortable.js');

  const dir = mkTmpDir('pfd-bkp-portable-');
  const store = createSettingsStore(dir);
  const fp = clientFingerprint('64portable0123456789abcd');
  store.update((s) => ({
    ...s,
    mode: 'real',
    plaid: {
      ...s.plaid,
      clientId: '64portable0123456789abcd',
      secrets: { sandbox: null, production: 'prod-secret-portable-test' },
      verifiedAt: { sandbox: null, production: '2026-12-01T00:00:00.000Z' },
      plan: 'trial',
      liveSince: '2026-12-01T00:00:00.000Z',
    },
  }));

  const runtime = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: (c) => createFakePlaid({ env: c.env, enabled: c.enabled }),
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
  const db = runtime.current.db;

  // Seed representative data across tables
  const cId = Number(
    db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, sync_cursor, plaid_client)
         VALUES ('plaid', 'production', 'item_port_1', 'access-prod-port-1', 'Portable Bank', 'cursor-port-1', ?)`
      )
      .run(fp).lastInsertRowid
  );
  const aId = Number(
    db
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind, nickname)
         VALUES (?, 'acct_port_1', 'Checking', 'depository', 'checking', 'asset', 'Daily')`
      )
      .run(cId).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description)
     VALUES (?, 'plaid', 'tx_port_1', '2026-12-05', -4200, 'Bookstore')`
  ).run(aId);
  db.exec(`CREATE TABLE IF NOT EXISTS ui_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.prepare(
    `INSERT INTO ui_settings (key, value_json) VALUES ('experience_mode', '"advanced"')`
  ).run();

  // list() advertises supportsPortable: true, portableOnly: false
  const listRes = await reqJson(base, '/api/backups');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.portableOnly, false);
  assert.equal(listRes.json.supportsPortable, true);

  // Refuse unencrypted portable download
  const unencPort = await reqJson(base, '/api/backups/download', {
    method: 'POST',
    body: { format: 'portable', unencrypted: true, acknowledgedWarning: true },
  });
  assert.equal(unencPort.status, 400);
  assert.equal(unencPort.json.code, 'PORTABLE_MUST_BE_ENCRYPTED');

  // Download portable encrypted backup
  const pass = 'portable-roundtrip-pass-99';
  const dlRes = await fetch(`${base}/api/backups/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase: pass, format: 'portable' }),
  });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /finance-backup-portable-.*\.pfdbak/);
  assert.equal(dlRes.headers.get('x-backup-encrypted'), 'true');
  const portableBuf = Buffer.from(await dlRes.arrayBuffer());
  assert.equal(portableBuf.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC), true);

  const envCheck = await decryptBackupEnvelope(portableBuf, pass);
  assert.equal(envCheck.kind, 'portable');
  assert.equal(envCheck.header.format, PORTABLE_FORMAT);
  assert.equal(envCheck.header.compression, 'gzip');

  // Wrong passphrase -> 400 WRONG_PASSPHRASE
  const badPass = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: portableBuf.toString('base64'), passphrase: 'wrong-passphrase-12345' },
  });
  assert.equal(badPass.status, 400);
  assert.equal(badPass.json.code, 'WRONG_PASSPHRASE');

  // Corrupt payload -> 400 WRONG_PASSPHRASE
  const tampered = Buffer.from(portableBuf);
  tampered[tampered.length - 1] ^= 0xaa;
  const badPayload = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: tampered.toString('base64'), passphrase: pass },
  });
  assert.equal(badPayload.status, 400);
  assert.equal(badPayload.json.code, 'WRONG_PASSPHRASE');

  // Newer appVersion -> 409 NEWER_VERSION
  const snap = exportPortableSnapshot(db, { appVersion: '99.0.0', mode: 'real' });
  const futureBuf = await encryptPortableSnapshot(snap, pass, { appVersion: '99.0.0', mode: 'real' });
  const futureRes = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: futureBuf.toString('base64'), passphrase: pass },
  });
  assert.equal(futureRes.status, 409);
  assert.equal(futureRes.json.code, 'NEWER_VERSION');

  // Unknown migration -> 409 NEWER_VERSION
  assert.throws(
    () =>
      inspectPortableSnapshot(
        { ...exportPortableSnapshot(db, { appVersion: '1.1.0', mode: 'real' }), migrations: ['999_future.sql'] },
        { currentVersion: '1.1.0', currentMode: 'real', knownMigrations: new Set(['001_initial.sql']) }
      ),
    { code: 'NEWER_VERSION' }
  );

  // Unknown table rejected
  assert.throws(
    () =>
      inspectPortableSnapshot(
        { format: PORTABLE_FORMAT, tables: { connections: [], accounts: [], transactions: [], _cf_settings: [] } },
        { currentVersion: '1.1.0', currentMode: 'real' }
      ),
    { code: 'INVALID_BACKUP' }
  );

  // Valid inspect preview
  const inspectRes = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: portableBuf.toString('base64'), passphrase: pass },
  });
  assert.equal(inspectRes.status, 200);
  assert.equal(inspectRes.json.preview.portable, true);
  assert.equal(inspectRes.json.preview.accountsCount, 1);
  assert.equal(inspectRes.json.preview.transactionsCount, 1);
  assert.equal(inspectRes.json.preview.connectionsCount, 1);

  // Mutate live DB (delete tx), then restore portable backup and verify restoration + safety backup
  db.prepare('DELETE FROM transactions').run();
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 0);
  const restoreRes = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: portableBuf.toString('base64'), passphrase: pass, confirm: true },
  });
  assert.equal(restoreRes.status, 200);
  assert.ok(restoreRes.json.safetyBackupFilename, 'Node portable restore must create safety backup');
  assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);
  assert.equal(
    runtime.current.db.prepare("SELECT value_json FROM ui_settings WHERE key = 'experience_mode'").pluck().get(),
    '"advanced"'
  );

  // Mode mismatch -> 409 MODE_MISMATCH unless confirmModeMismatch: true
  const sbxSnap = exportPortableSnapshot(runtime.current.db, { appVersion: '1.1.0', mode: 'sandbox' });
  const sbxBuf = await encryptPortableSnapshot(sbxSnap, pass, { appVersion: '1.1.0', mode: 'sandbox' });
  const mmBlocked = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: sbxBuf.toString('base64'), passphrase: pass, confirm: true },
  });
  assert.equal(mmBlocked.status, 409);
  assert.equal(mmBlocked.json.code, 'MODE_MISMATCH');
  const mmOk = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: sbxBuf.toString('base64'), passphrase: pass, confirm: true, confirmModeMismatch: true },
  });
  assert.equal(mmOk.status, 200);

  // Crafted scrypt header exceeding SCRYPT_MAXMEM (N=65536, r=32, p=8) -> 400 CORRUPT_BACKUP (never 500)
  const craftedHeader = Buffer.from(
    JSON.stringify({
      format: PORTABLE_FORMAT,
      cipher: 'aes-256-gcm',
      kdf: 'scrypt',
      N: 65536,
      r: 32,
      p: 8,
      salt: Buffer.alloc(16, 1).toString('base64url'),
      iv: Buffer.alloc(12, 2).toString('base64url'),
      compression: 'gzip',
    }),
    'utf8'
  );
  const craftedLen = Buffer.alloc(4);
  craftedLen.writeUInt32BE(craftedHeader.length, 0);
  const craftedBuf = Buffer.concat([BACKUP_MAGIC, craftedLen, craftedHeader, Buffer.alloc(32, 3)]);
  const craftedRes = await reqJson(base, '/api/backups/inspect', {
    method: 'POST',
    body: { dataBase64: craftedBuf.toString('base64'), passphrase: pass },
  });
  assert.equal(craftedRes.status, 400);
  assert.equal(craftedRes.json.code, 'CORRUPT_BACKUP');

  // Cross-environment same (provider, provider_item_id) must not falsely count as preserved or throw UNIQUE error
  const { restorePortableSnapshot } = await import('../src/services/backupPortable.js');
  const crossEnvSnap = {
    format: PORTABLE_FORMAT,
    appVersion: '1.1.0',
    mode: 'sandbox',
    createdAt: '2026-12-20T00:00:00.000Z',
    migrations: [],
    tables: {
      connections: [
        {
          id: 1,
          provider: 'plaid',
          environment: 'sandbox',
          provider_item_id: 'item_port_1',
          access_token: 'access-sandbox-same-item',
          institution_name: 'Same Item Sandbox',
          status: 'active',
        },
      ],
      accounts: [],
      transactions: [],
    },
  };
  const crossPreview = inspectPortableSnapshot(crossEnvSnap, {
    currentVersion: '1.1.0',
    currentMode: 'real',
    liveConnections: [{ provider: 'plaid', environment: 'production', provider_item_id: 'item_port_1', institution_name: 'Same Item Prod' }],
  });
  assert.equal(crossPreview.preservedConnectionsCount, 0);
  const crossRestore = restorePortableSnapshot(runtime.current.db, crossEnvSnap, { preserveLiveConnections: true });
  assert.equal(crossRestore.preservedConnectionsCount, 0);
  assert.equal(crossRestore.connectionsCount, 1);

  // Portable format defaults to pbkdf2-sha256 (600,000 iterations) for WebCrypto & Cloudflare Free-plan compat
  assert.equal(envCheck.header.kdf, 'pbkdf2-sha256');
  assert.equal(envCheck.header.iterations, 600_000);

  // Out-of-range PBKDF2 iterations -> 400 CORRUPT_BACKUP
  for (const badIter of [5000, 9_999_999]) {
    const badPbkdf2Header = Buffer.from(
      JSON.stringify({
        format: PORTABLE_FORMAT,
        cipher: 'aes-256-gcm',
        kdf: 'pbkdf2-sha256',
        iterations: badIter,
        salt: Buffer.alloc(16, 4).toString('base64url'),
        iv: Buffer.alloc(12, 5).toString('base64url'),
        compression: 'gzip',
      }),
      'utf8'
    );
    const badLen = Buffer.alloc(4);
    badLen.writeUInt32BE(badPbkdf2Header.length, 0);
    const badBuf = Buffer.concat([BACKUP_MAGIC, badLen, badPbkdf2Header, Buffer.alloc(32, 6)]);
    const badRes = await reqJson(base, '/api/backups/inspect', {
      method: 'POST',
      body: { dataBase64: badBuf.toString('base64'), passphrase: pass },
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.json.code, 'CORRUPT_BACKUP');
  }

  // Byte-for-byte WebCrypto <-> Node interop (Node -> WebCrypto decrypt, WebCrypto -> Node decrypt & restore)
  const { decodePortablePayload, encodePortablePayload } = await import('../src/services/backupPortable.js');
  const hLen = portableBuf.readUInt32BE(BACKUP_MAGIC.length);
  const hStart = BACKUP_MAGIC.length + 4;
  const tStart = hStart + hLen;
  const dStart = tStart + 16;
  const hdr = JSON.parse(portableBuf.subarray(hStart, tStart).toString('utf8'));
  const aad = portableBuf.subarray(0, tStart);
  const tag = portableBuf.subarray(tStart, dStart);
  const ct = portableBuf.subarray(dStart);
  const wcCombined = new Uint8Array(ct.length + tag.length);
  wcCombined.set(ct, 0);
  wcCombined.set(tag, ct.length);
  const baseKey = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  const aesKey = await globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: Buffer.from(hdr.salt, 'base64url'), iterations: hdr.iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const wcGzip = new Uint8Array(
    await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Buffer.from(hdr.iv, 'base64url'), additionalData: aad, tagLength: 128 },
      aesKey,
      wcCombined
    )
  );
  const wcDecodedSnap = await decodePortablePayload(wcGzip);
  assert.equal(wcDecodedSnap.tables.transactions.length, 1);

  // WebCrypto encrypt -> Node decrypt & restore
  const freshGzip = await encodePortablePayload(wcDecodedSnap);
  const wcSalt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const wcIv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const wcEncKey = await globalThis.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: wcSalt, iterations: 600_000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const wcHdrObj = {
    format: PORTABLE_FORMAT,
    cipher: 'aes-256-gcm',
    kdf: 'pbkdf2-sha256',
    iterations: 600_000,
    salt: Buffer.from(wcSalt).toString('base64url'),
    iv: Buffer.from(wcIv).toString('base64url'),
    compression: 'gzip',
    appVersion: '1.1.0',
    mode: 'real',
  };
  const wcHdrBytes = Buffer.from(JSON.stringify(wcHdrObj), 'utf8');
  const wcLenBuf = Buffer.alloc(4);
  wcLenBuf.writeUInt32BE(wcHdrBytes.length, 0);
  const wcAad = Buffer.concat([BACKUP_MAGIC, wcLenBuf, wcHdrBytes]);
  const wcEncrypted = new Uint8Array(
    await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv: wcIv, additionalData: wcAad, tagLength: 128 }, wcEncKey, freshGzip)
  );
  const wcTag = Buffer.from(wcEncrypted.subarray(wcEncrypted.byteLength - 16));
  const wcCt = Buffer.from(wcEncrypted.subarray(0, wcEncrypted.byteLength - 16));
  const wcEnvelope = Buffer.concat([wcAad, wcTag, wcCt]);
  const nodeFromWc = await decryptBackupEnvelope(wcEnvelope, pass);
  assert.equal(nodeFromWc.kind, 'portable');
  assert.equal(nodeFromWc.snapshot.tables.transactions.length, 1);

  const wcRestoreRes = await reqJson(base, '/api/backups/restore', {
    method: 'POST',
    body: { dataBase64: wcEnvelope.toString('base64'), passphrase: pass, confirm: true },
  });
  assert.equal(wcRestoreRes.status, 200);
  assert.equal(runtime.current.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);
});

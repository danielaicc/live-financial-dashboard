import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createWebLogin } from '../src/webAuth.js';
import { addPlaidConnection, productionConnectionsUsed, removePlaidConnection } from '../src/services/connections.js';
import { syncConnection } from '../src/services/sync.js';
import { addManualEntry, addRepayment } from '../src/services/manualEntries.js';
import { setAccountHidden } from '../src/services/accountSettings.js';
import { createMcpServer } from '../src/mcp/server.js';
import { PlaidApiError } from '../src/plaid/client.js';
import { createFakePlaid, txn } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function connectMcp(db, environment = 'production') {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = await createMcpServer({ db, environment });
  await server.connect(serverTransport);
  const client = new Client({ name: 'issue24-test', version: '0.0.1' });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test('Issue #24 unit/API/MCP: hidden accounts leave all web & MCP totals consistently and keep syncing', async () => {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  plaid.pages.set(null, {
    added: [
      txn('t1', { account_id: 'acc-checking', date: '2026-11-10', amount: 120, name: 'GROCERY MARKET' }),
      txn('t2', { account_id: 'acc-card', date: '2026-11-12', amount: 85, name: 'BOOKSTORE' }),
    ],
    nextCursor: 'c1',
    hasMore: false,
  });
  const connId = await addPlaidConnection(db, plaid, 'public-hide');
  await syncConnection(db, plaid, connId);

  const ids = Object.fromEntries(db.prepare('SELECT provider_account_id, id FROM accounts').all().map((r) => [r.provider_account_id, r.id]));
  const cardId = ids['acc-card'];
  const app = createApp({ db, plaid });
  const { server, base } = await startServer(app);
  let mcp = null;

  try {
    mcp = await connectMcp(db, 'production');
    const beforeOv = await (await fetch(`${base}/api/overview?month=2026-11`)).json();
    const beforeMcp = (await mcp.client.callTool({ name: 'show_dashboard', arguments: { month: '2026-11' } })).structuredContent;
    assert.equal(beforeOv.balance_sheet.total_debt_cents, Math.round(beforeMcp.balance_sheet.total_debt * 100));
    assert.equal(beforeOv.this_month.spending_cents, 20500);

    // Hide the credit card via API
    const hideRes = await fetch(`${base}/api/accounts/${cardId}/hidden`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: true }),
    });
    assert.equal(hideRes.status, 200);
    const hideBody = await hideRes.json();
    assert.equal(hideBody.accounts.some((a) => a.id === cardId), false);
    assert.equal(hideBody.hidden_accounts.some((a) => a.id === cardId), true);

    // Every web endpoint AND MCP tool reflects the hidden account consistently
    const afterOv = await (await fetch(`${base}/api/overview?month=2026-11`)).json();
    const afterRep = await (await fetch(`${base}/api/report?from=2026-11-01&to=2026-11-30`)).json();
    const afterTx = await (await fetch(`${base}/api/transactions`)).json();
    const afterMcpDash = (await mcp.client.callTool({ name: 'show_dashboard', arguments: { month: '2026-11' } })).structuredContent;
    const afterMcpAccts = (await mcp.client.callTool({ name: 'list_accounts', arguments: {} })).structuredContent;

    assert.equal(afterOv.balance_sheet.total_debt_cents, 0, 'Hidden card debt leaves web overview');
    assert.equal(afterMcpDash.balance_sheet.total_debt, 0, 'Hidden card debt leaves MCP dashboard');
    assert.equal(afterOv.this_month.spending_cents, 12000, 'Hidden card spending leaves overview');
    assert.equal(afterRep.summary.spending_cents, 12000, 'Hidden card spending leaves reports');
    assert.equal(afterTx.transactions.some((t) => t.account_id === cardId), false, 'Hidden card leaves /api/transactions');
    assert.equal(afterMcpAccts.accounts.some((a) => a.id === cardId), false, 'Hidden card leaves MCP list_accounts');

    // Hidden account keeps syncing in the background
    plaid.pages.set('c1', {
      added: [txn('t3', { account_id: 'acc-card', date: '2026-11-15', amount: 40, name: 'COFFEE BAR' })],
      nextCursor: 'c2',
      hasMore: false,
    });
    await syncConnection(db, plaid, connId);
    assert.equal(db.prepare(`SELECT COUNT(*) FROM transactions WHERE account_id = ?`).pluck().get(cardId), 2, 'Hidden account keeps syncing');

    // Showing the account brings back its balance and synced transactions
    setAccountHidden(db, cardId, false);
    const restoredOv = await (await fetch(`${base}/api/overview?month=2026-11`)).json();
    assert.equal(restoredOv.this_month.spending_cents, 24500, 'Unhiding reveals newly synced spending');
  } finally {
    await mcp?.close();
    server.close();
    db.close();
  }
});

test('Issue #24 unit/API: removePlaidConnection retries Plaid revoke, obeys D7/I9, cleans link_sessions, and enforces D9 step-up', async () => {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  plaid.pages.set(null, {
    added: [txn('t1', { account_id: 'acc-checking', date: '2026-11-10', amount: 55, name: 'DINER' })],
    nextCursor: 'c1',
    hasMore: false,
  });

  // 1. Add connection #1, seed link_session, verify transient Plaid removeItem failure is retried and succeeds
  const conn1 = await addPlaidConnection(db, plaid, 'public-c1', { plaidClient: 'fp-1' });
  await syncConnection(db, plaid, conn1);
  db.prepare(
    `INSERT INTO link_sessions (id, environment, kind, connection_id, add_products, link_token, status, created_at, expires_at)
     VALUES ('ls-remove-1', 'production', 'update', ?, '', 'link-tok-1', 'pending', datetime('now'), '2099-01-01T00:00:00Z')`
  ).run(conn1);

  plaid.errors.removeItem = [new PlaidApiError('INTERNAL_SERVER_ERROR', 'transient', 'API_ERROR')];
  const r1 = await removePlaidConnection(db, plaid, conn1, {
    environment: 'production',
    keepHistory: true,
    retries: 2,
    retryDelayMs: 5,
  });
  assert.equal(r1.removed, true, 'Retries transient removeItem failure and succeeds');
  assert.equal(r1.plaid_revoked, true);
  assert.equal(r1.kept_history, true);
  assert.equal(r1.accounts_kept, 2);
  assert.equal(plaid.calls.filter(([m]) => m === 'removeItem').length, 2, 'Called removeItem twice (1 fail + 1 retry)');
  assert.equal(db.prepare('SELECT COUNT(*) FROM connections WHERE id = ?').pluck().get(conn1), 0, 'Connection and access token deleted');
  assert.equal(db.prepare('SELECT COUNT(*) FROM link_sessions WHERE connection_id = ?').pluck().get(conn1), 0, 'Link session removed');
  assert.equal(db.prepare('SELECT COUNT(*) FROM accounts WHERE connection_id IS NULL').pluck().get(), 2, 'Accounts kept as file-fed accounts');
  assert.equal(productionConnectionsUsed(db, 'fp-1'), 1, 'I9: Production count does not drop after removal');

  // 2. Adding a second Production connection increments lifetime count to 2 (not 1!)
  const conn2 = await addPlaidConnection(db, plaid, 'public-c2', { plaidClient: 'fp-1' });
  await syncConnection(db, plaid, conn2);
  assert.equal(productionConnectionsUsed(db, 'fp-1'), 2, 'I9: Lifetime count increases to 2 after adding second bank');

  // 3. Persistent Plaid revoke failure obeys D7 (does not drop connection silently) until forceLocal is passed
  plaid.errors.removeItem = [
    new PlaidApiError('PLAID_UNREACHABLE', 'offline', 'NETWORK_ERROR'),
    new PlaidApiError('PLAID_UNREACHABLE', 'offline', 'NETWORK_ERROR'),
    new PlaidApiError('PLAID_UNREACHABLE', 'offline', 'NETWORK_ERROR'),
  ];
  const failed = await removePlaidConnection(db, plaid, conn2, {
    environment: 'production',
    keepHistory: false,
    retries: 2,
    retryDelayMs: 5,
  });
  assert.equal(failed.removed, false);
  assert.equal(failed.can_force_local, true);
  assert.equal(db.prepare('SELECT COUNT(*) FROM connections WHERE id = ?').pluck().get(conn2), 1, 'D7: Connection preserved when revoke fails');

  // 4. D9 step-up: remote session older than 15 minutes gets 403 REAUTH_REQUIRED on POST /api/connections/:id/remove
  let fakeNow = Date.parse('2026-12-01T12:00:00Z');
  const webLogin = createWebLogin({
    db,
    password: 'super-secret-password-24',
    always: true,
    now: () => fakeNow,
  });
  const app = createApp({ db, plaid, webLogin, connectionLimit: 10, clientFingerprint: 'fp-1' });
  const { server, base } = await startServer(app);
  try {
    const loginRes = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'super-secret-password-24' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Advance clock 20 minutes -> stale session must fail D9 step-up
    fakeNow += 20 * 60 * 1000;
    const staleRes = await fetch(`${base}/api/connections/${conn2}/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ keepHistory: false }),
    });
    assert.equal(staleRes.status, 403);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.code, 'REAUTH_REQUIRED');

    // Fresh sign-in succeeds and deletes history when keepHistory: false
    const relogin = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'super-secret-password-24' }),
    });
    const freshCookie = relogin.headers.get('set-cookie').split(';')[0];
    const okRes = await fetch(`${base}/api/connections/${conn2}/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: freshCookie },
      body: JSON.stringify({ keepHistory: false }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.removed, true);
    assert.equal(okBody.kept_history, false);
    assert.equal(okBody.accounts_deleted, 2);
    assert.equal(okBody.productionConnectionsUsed, 2, 'Trial usage stays 2 after deleting second connection');
  } finally {
    server.close();
    db.close();
  }
});

test('Issue #24 browser: hide/show account, edit loan & delete repayment, and remove bank connection dialog', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  plaid.pages.set(null, {
    added: [txn('t1', { account_id: 'acc-checking', date: '2026-11-10', amount: 40, name: 'MARKET' })],
    nextCursor: 'c1',
    hasMore: false,
  });
  const connId = await addPlaidConnection(db, plaid, 'public-ui-24');
  await syncConnection(db, plaid, connId);
  const loan = addManualEntry(db, {
    type: 'loan',
    date: '2026-10-01',
    amount: 1000,
    counterparty: 'Taylor',
    description: 'Car tires',
    notes: 'Original note',
  });
  addRepayment(db, loan.id, { date: '2026-10-15', amount: 250, notes: 'First check' });

  const app = createApp({ db, plaid, connectionLimit: 10 });
  const { server, base } = await startServer(app);
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

    // 1. Accounts & groups: Hide an account, verify it moves to #cd-hidden-section, then Show it back
    await cdp.send('Page.navigate', { url: `${base}/#/cards` });
    await cdp.waitFor(`document.querySelectorAll('#cd-accounts button[data-focus-key^="hide-acct-"]').length === 2`);
    await cdp.evalJs(`document.querySelector('#cd-accounts button[data-focus-key^="hide-acct-"]').click()`);
    await cdp.waitFor(`!document.getElementById('cd-hidden-section').hidden && document.querySelectorAll('#cd-hidden tr').length === 1 && document.querySelectorAll('#cd-accounts tr').length === 1`);
    await cdp.evalJs(`document.querySelector('#cd-hidden button[data-focus-key^="show-acct-"]').click()`);
    await cdp.waitFor(`document.getElementById('cd-hidden-section').hidden && document.querySelectorAll('#cd-accounts tr').length === 2`);

    // 2. Loans & gifts: Edit loan entry and delete repayment
    await cdp.send('Page.navigate', { url: `${base}/#/loans` });
    await cdp.waitFor(`document.querySelector('#manual-entries button[data-focus-key="edit-${loan.id}"]') != null`);
    await cdp.evalJs(`document.querySelector('#manual-entries button[data-focus-key="edit-${loan.id}"]').click()`);
    await cdp.waitFor(`document.getElementById('ask').open`);
    await cdp.evalJs(`(() => {
      document.querySelector('#ask [name="description"]').value = 'Winter tires';
      document.querySelector('#ask [name="amount"]').value = '1200.00';
      document.getElementById('ask-ok').click();
    })()`);
    await cdp.waitFor(`!document.getElementById('ask').open && document.getElementById('manual-entries').textContent.includes('Winter tires')`);

    // Expand repayment disclosure and delete repayment
    await cdp.evalJs(`document.querySelector('#manual-entries .repayments-disclosure summary').click()`);
    await cdp.waitFor(`document.querySelector('#manual-entries .repayments-list button') != null`);
    await cdp.evalJs(`document.querySelector('#manual-entries .repayments-list button').click()`);
    await cdp.waitFor(`document.getElementById('ask').open && document.getElementById('ask-title').textContent.includes('Delete this repayment')`);
    await cdp.evalJs(`document.getElementById('ask-ok').click()`);
    await cdp.waitFor(`!document.getElementById('ask').open && document.querySelector('#manual-entries .repayments-disclosure') === null && document.getElementById('me-owed').textContent.includes('$1,200.00')`);

    // 3. Banks & sync: Remove bank connection shows Trial warning & Keep/Delete options and converts accounts cleanly
    await cdp.send('Page.navigate', { url: `${base}/#/settings` });
    await cdp.waitFor(`document.querySelector('#connections button[data-focus-key="remove-conn-${connId}"]') != null`);
    await cdp.evalJs(`document.querySelector('#connections button[data-focus-key="remove-conn-${connId}"]').click()`);
    await cdp.waitFor(`document.getElementById('ask').open`);
    const dlgInfo = await cdp.evalJs(`({
      title: document.getElementById('ask-title').textContent,
      warn: document.querySelector('#ask .ask-warn')?.textContent || '',
      radios: [...document.querySelectorAll('#ask input[type="radio"]')].map((r) => r.value),
    })`);
    assert.ok(dlgInfo.title.includes('Remove Chase'), `Dialog title should name bank: ${dlgInfo.title}`);
    assert.ok(dlgInfo.warn.includes('Trial'), `Should show Trial warning: ${dlgInfo.warn}`);
    assert.deepEqual(dlgInfo.radios, ['keep', 'delete']);
    await cdp.evalJs(`document.getElementById('ask-ok').click()`);
    await cdp.waitFor(`!document.getElementById('ask').open && document.getElementById('connections').textContent.includes('No banks linked yet')`);
    assert.equal(db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 0);
    assert.equal(db.prepare('SELECT COUNT(*) FROM accounts WHERE connection_id IS NULL').pluck().get(), 2, 'Accounts kept as file-fed accounts');
    assert.equal(productionConnectionsUsed(db), 1, 'Trial slot count preserved');
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addPlaidConnection, getConnection } from '../src/services/connections.js';
import { syncConnection } from '../src/services/sync.js';
import { createFakePlaid, plaidError, txn } from './fake-plaid.js';

test('addPlaidConnection stores the connection before fetching the bank name, and survives getInstitution failure', async () => {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });

  // Verify the row is already in the database at the moment getInstitution is called,
  // and that a failure there does not lose the connection.
  let storedBeforeNameLookup = null;
  plaid.getInstitution = async (accessToken) => {
    storedBeforeNameLookup = db
      .prepare('SELECT id, environment, provider_item_id, access_token, institution_name FROM connections WHERE access_token = ?')
      .get(accessToken);
    throw plaidError('PLAID_UNREACHABLE');
  };

  const connectionId = await addPlaidConnection(db, plaid, 'public-h5-1');
  assert.ok(storedBeforeNameLookup, 'connection must already be stored before getInstitution runs');
  assert.equal(storedBeforeNameLookup.id, connectionId);
  assert.equal(storedBeforeNameLookup.access_token, 'access-public-h5-1');
  assert.equal(storedBeforeNameLookup.institution_name, null);

  const saved = getConnection(db, connectionId);
  assert.equal(saved.provider_item_id, 'item-public-h5-1');
  assert.equal(saved.access_token, 'access-public-h5-1');
  assert.equal(saved.institution_name, null);
});

test('link session complete route stores and syncs a connection when getInstitution fails, and the next sync fills in the bank name', async () => {
  const { createLinkSessionRoutes, createLinkSessionsService } = await import('../src/services/linkSessions.js');
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'sandbox' });
  plaid.pages.set(null, { added: [txn('t-h5')], nextCursor: 'c1', hasMore: false });
  // Fail both the lookup during fillInstitutionInfo and the lookup during the initial sync
  // so the connection starts with no bank name, then succeeds on the following sync.
  plaid.errors.getInstitution = [plaidError('PLAID_UNREACHABLE'), plaidError('PLAID_UNREACHABLE')];

  const linkSessions = createLinkSessionsService({ db, plaid, environment: 'sandbox', autoPoll: false, error: () => {} });
  const app = createApp({
    db,
    plaid,
    routes: [createLinkSessionRoutes({ linkSessions })],
    capabilities: { linkSessions: true },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });

  try {
    const sessRes = await post('/api/link/sessions', {});
    assert.equal(sessRes.status, 200);
    const { sessionId } = await sessRes.json();

    const exRes = await post(`/api/link/sessions/${sessionId}/complete`, {
      publicToken: 'public-h5-route',
      attemptId: 'att-h5-route',
    });
    assert.equal(exRes.status, 200);
    const ex = await exRes.json();
    assert.ok(ex.connectionId);
    assert.equal(ex.sync.ok, true);
    assert.equal(ex.sync.added, 1);

    const statusBefore = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusBefore.connections.length, 1);
    assert.equal(statusBefore.connections[0].institution_name, null);

    const syncRes = await post('/api/sync');
    assert.equal(syncRes.status, 200);
    const syncBody = await syncRes.json();
    assert.equal(syncBody.results[0].ok, true);

    const statusAfter = await (await fetch(`${base}/api/status`)).json();
    assert.equal(statusAfter.connections[0].institution_name, 'Chase');
    assert.equal(statusAfter.connections[0].institution_id, 'ins_3');

    // Once the name is filled in, further syncs do not call getInstitution again.
    const callsBefore = plaid.calls.filter((c) => c[0] === 'getInstitution').length;
    await syncConnection(db, plaid, ex.connectionId);
    const callsAfter = plaid.calls.filter((c) => c[0] === 'getInstitution').length;
    assert.equal(callsAfter, callsBefore);
  } finally {
    linkSessions.retire();
    server.close();
  }
});

test('POST /api/connections/:id/nickname validates input, updates status/accounts/reports/dataStatus, and resets on empty string', async () => {
  const { dataStatus } = await import('../src/services/dashboard.js');
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  const connId = Number(
    db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'production', 'item-rename-1', 'access-rename-1', 'Chase')`
      )
      .run().lastInsertRowid
  );
  const acctId = Number(
    db
      .prepare(
        `INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind)
         VALUES (?, 'acct-rename-1', 'Ink Business Preferred', 'credit', 'credit card', 'liability')`
      )
      .run(connId).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO transactions (account_id, provider_transaction_id, date, amount_cents, description, source)
     VALUES (?, 'tx-rename-1', '2026-12-10', -4200, 'Office Supplies', 'plaid')`
  ).run(acctId);

  const app = createApp({ db, plaid });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) =>
    fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  try {
    // Missing connection returns 404.
    const missingRes = await post('/api/connections/999999/nickname', { nickname: 'Nope' });
    assert.equal(missingRes.status, 404);

    // Too long (>60 chars) returns 400.
    const tooLongRes = await post(`/api/connections/${connId}/nickname`, { nickname: 'A'.repeat(61) });
    assert.equal(tooLongRes.status, 400);

    // Valid rename updates status, accounts, meta, report, and dataStatus.
    const okRes = await post(`/api/connections/${connId}/nickname`, { nickname: '  Chase — Business  ' });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.connections[0].nickname, 'Chase — Business');
    assert.equal(okBody.connections[0].display_name, 'Chase — Business');
    assert.equal(okBody.connections[0].institution_name, 'Chase');

    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.connections[0].display_name, 'Chase — Business');
    assert.equal(status.connections[0].institution_name, 'Chase');

    const accounts = await (await fetch(`${base}/api/accounts`)).json();
    assert.equal(accounts.accounts[0].institution_name, 'Chase — Business');

    const meta = await (await fetch(`${base}/api/meta`)).json();
    assert.equal(meta.accounts[0].institution, 'Chase — Business');

    const report = await (await fetch(`${base}/api/report?from=2026-12-01&to=2026-12-31`)).json();
    assert.equal(report.transactions[0].institution_name, 'Chase — Business');

    const ds = dataStatus(db, 'production');
    assert.equal(ds.connections[0].institution, 'Chase — Business');
    assert.equal(ds.connections[0].institution_name, 'Chase');
    assert.equal(ds.connections[0].nickname, 'Chase — Business');

    // Empty string clears nickname and restores original bank name everywhere.
    const resetRes = await post(`/api/connections/${connId}/nickname`, { nickname: '   ' });
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.equal(resetBody.connections[0].nickname, null);
    assert.equal(resetBody.connections[0].display_name, 'Chase');

    const metaAfterReset = await (await fetch(`${base}/api/meta`)).json();
    assert.equal(metaAfterReset.accounts[0].institution, 'Chase');
  } finally {
    server.close();
    db.close();
  }
});

test('browser UI: bank connection rename, manual account rename, conspicuous Add account buttons, and zero mobile overflow', { timeout: 60_000 }, async (t) => {
  const { createCdpClient, requireChrome } = await import('./cdp-helper.js');
  const { addFileAccount } = await import('../src/services/accounts.js');
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production', enabled: false });
  const connId = Number(
    db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
         VALUES ('plaid', 'production', 'item-ui-rename-1', 'access-ui-rename-1', 'Chase')`
      )
      .run().lastInsertRowid
  );
  db.prepare(
    `INSERT INTO accounts (connection_id, provider_account_id, name, type, subtype, kind)
     VALUES (?, 'acct-ui-rename-1', 'Freedom Unlimited', 'credit', 'credit card', 'liability')`
  ).run(connId);
  const manualAcctId = addFileAccount(db, { name: 'Checking 1234', kind: 'checking', institution: 'Local Credit Union' });

  const app = createApp({ db, plaid });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cdp;

  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });

    // 1. Desktop (1280x900): conspicuous Add account buttons on Overview & Cards, plus Rename flow.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${base}/#/overview` });
    await cdp.waitFor(`document.querySelector('[data-view="overview"]')?.hidden === false && (document.querySelector('#ov-live-meta')?.textContent?.trim()?.length ?? 0) > 0`);

    const desktopOv = await cdp.evalJs(`(() => {
      const vis = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
      };
      return {
        sideAdd: vis('#side-add-account'),
        ovAdd: vis('#ov-add-account'),
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    })()`);
    assert.equal(desktopOv.sideAdd, true, '#side-add-account should be visible on desktop');
    assert.equal(desktopOv.ovAdd, true, '#ov-add-account should be visible on Overview');
    assert.equal(desktopOv.overflow, false, 'desktop Overview must not overflow horizontally');

    // Clicking Add account when Plaid is disabled routes directly to Banks & sync.
    await cdp.evalJs(`document.querySelector('#ov-add-account').click()`);
    await cdp.waitFor(`document.querySelector('[data-view="settings"]')?.hidden === false && document.querySelector('#connections li strong')?.textContent === 'Chase'`);

    // Rename the bank connection through the Rename modal.
    await cdp.evalJs(`document.querySelector('#connections button[data-focus-key="rename-conn-${connId}"]').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('#ask')?.open) && Boolean(document.querySelector('#ask-fields input[name="nickname"]'))`);
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('#ask-fields input[name="nickname"]');
      inp.value = 'Chase — Personal';
      document.querySelector('#ask-ok').click();
    })()`);
    await cdp.waitFor(`document.querySelector('#connections li strong')?.textContent === 'Chase — Personal'`);

    const afterRename = await cdp.evalJs(`(() => ({
      connTitle: document.querySelector('#connections li strong')?.textContent,
      connSub: document.querySelector('#connections li .muted')?.textContent,
      aprTitle: document.querySelector('#apr-connections li strong')?.textContent,
      focusedKey: document.activeElement?.getAttribute('data-focus-key'),
    }))()`);
    assert.equal(afterRename.connTitle, 'Chase — Personal');
    assert.match(afterRename.connSub, /^Chase · /);
    assert.equal(afterRename.aprTitle, 'Chase — Personal');
    assert.equal(afterRename.focusedKey, `rename-conn-${connId}`, 'focus should return to the Rename button');

    // Verify the renamed bank propagates to Cards & groups and #cd-add-account is visible.
    await cdp.evalJs(`location.hash = '#/cards'`);
    await cdp.waitFor(`document.querySelector('[data-view="cards"]')?.hidden === false && document.querySelector('#cd-accounts td')?.textContent?.includes('Chase — Personal')`);
    const cardsCheck = await cdp.evalJs(`(() => {
      const btn = document.querySelector('#cd-add-account');
      const r = btn?.getBoundingClientRect();
      return {
        cdAddVisible: Boolean(btn && r.width > 0 && r.height > 0),
        bankCells: [...document.querySelectorAll('#cd-accounts tr td:first-child')].map((td) => td.textContent),
      };
    })()`);
    assert.equal(cardsCheck.cdAddVisible, true, '#cd-add-account should be visible on Cards & groups');
    assert.ok(cardsCheck.bankCells.includes('Chase — Personal'));

    // Verify manual account Rename button in Import view.
    await cdp.evalJs(`location.hash = '#/import'`);
    await cdp.waitFor(`document.querySelector('[data-view="import"]')?.hidden === false && Boolean(document.querySelector('button[data-focus-key="rename-acct-${manualAcctId}"]'))`);
    await cdp.evalJs(`document.querySelector('button[data-focus-key="rename-acct-${manualAcctId}"]').click()`);
    await cdp.waitFor(`Boolean(document.querySelector('#ask')?.open) && Boolean(document.querySelector('#ask-fields input[name="nickname"]'))`);
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('#ask-fields input[name="nickname"]');
      inp.value = 'Household Checking';
      document.querySelector('#ask-ok').click();
    })()`);
    await cdp.waitFor(`document.querySelector('#im-accounts')?.textContent?.includes('Household Checking')`);

    // 2. Mobile (390x844) & narrow phone (320x700): #topbar-add-account visible and zero horizontal overflow.
    for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 700 }]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: true });
      await cdp.evalJs(`location.hash = '#/overview'`);
      await cdp.waitFor(`document.querySelector('[data-view="overview"]')?.hidden === false`);
      const m = await cdp.evalJs(`(() => {
        const topAdd = document.querySelector('#topbar-add-account');
        const r = topAdd?.getBoundingClientRect();
        return {
          topAddVisible: Boolean(topAdd && r.width >= 44 && r.height >= 44),
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);
      assert.equal(m.topAddVisible, true, `#topbar-add-account should be visible & >=44px touch target at ${vp.width}px`);
      assert.ok(m.scrollWidth <= m.innerWidth, `Overview overflowed horizontally at ${vp.width}px (${m.scrollWidth} > ${m.innerWidth})`);
    }
  } finally {
    await cdp?.close();
    server.close();
    db.close();
  }
});


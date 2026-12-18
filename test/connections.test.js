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

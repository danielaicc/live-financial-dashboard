import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { PlaidApiError, createPlaidClient, parseLinkTokenGetResponse } from '../src/plaid/client.js';
import { createApp } from '../src/app.js';
import { createRuntime } from '../src/runtime.js';
import {
  EXPIRY_GRACE_MS,
  FAST_POLL_INTERVAL_MS,
  FAST_POLL_WINDOW_MS,
  LATE_SAVE_WINDOW_MS,
  PLAID_HISTORY_WINDOW_MS,
  REUSE_MIN_REMAINING_MS,
  SESSION_LIFETIME_SECONDS,
  SLOW_POLL_INTERVAL_MS,
  checkReloadAllowedForLinkSessions,
  countPendingNewProductionSessions,
  createLinkSessionRoutes,
  createLinkSessionsService,
} from '../src/services/linkSessions.js';
import { createFakePlaid, createFakePlaidAccount } from './fake-plaid.js';
import { CANARIES, assertNoCanaries, captureLogs } from './canary.js';

const BASE_TIME = Date.parse('2026-12-04T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function mkTmpDir(prefix = 'pfd-linksess-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeClock(start = BASE_TIME) {
  let t = start;
  return {
    now: () => t,
    set: (ms) => {
      t = ms;
    },
    advance: (ms) => {
      t += ms;
    },
    iso: () => new Date(t).toISOString(),
  };
}

function createHarness({
  env = 'production',
  connectionLimit = 10,
  publicUrl = null,
  hasRedirectUri = false,
  startMs = BASE_TIME,
  plaid,
  db,
  clientFingerprint = 'fp-test-acct-1',
} = {}) {
  const clock = makeClock(startMs);
  const database = db ?? openDatabase(':memory:');
  const fakePlaid = plaid ?? createFakePlaid({ env, enabled: true });
  let storedCounter = 0;
  const afterLinkCalls = [];
  const liabilitiesUpdates = [];
  const redirectRejections = [];
  const errorLogs = [];

  const getUsed = () => {
    const dbCount = database
      .prepare(`SELECT COUNT(*) FROM connections WHERE provider = 'plaid' AND environment = 'production'`)
      .pluck()
      .get();
    return Math.max(storedCounter, dbCount);
  };

  const service = createLinkSessionsService({
    db: database,
    plaid: fakePlaid,
    environment: env,
    clientFingerprint,
    connectionLimit,
    publicUrl,
    hasRedirectUri,
    getProductionConnectionsUsed: getUsed,
    onProductionConnectionStored: ({ isNew }) => {
      const dbCount = database
        .prepare(`SELECT COUNT(*) FROM connections WHERE provider = 'plaid' AND environment = 'production'`)
        .pluck()
        .get();
      storedCounter = Math.max(isNew ? storedCounter + 1 : storedCounter, dbCount);
    },
    onProductionResultLost: () => {
      storedCounter = getUsed() + 1;
    },
    onTrialLimitReached: () => {
      if (connectionLimit > 0) storedCounter = Math.max(storedCounter, connectionLimit);
    },
    onLiabilitiesProductStatus: (e, st) => liabilitiesUpdates.push([e, st]),
    onRedirectUriRejected: () => redirectRejections.push(clock.now()),
    afterLink: (connId) => afterLinkCalls.push(connId),
    now: clock.now,
    autoPoll: false,
    error: (...args) => errorLogs.push(args.join(' ')),
  });

  return {
    db: database,
    plaid: fakePlaid,
    clock,
    service,
    getUsed,
    getStoredCounter: () => storedCounter,
    setStoredCounter: (n) => {
      storedCounter = n;
    },
    afterLinkCalls,
    liabilitiesUpdates,
    redirectRejections,
    errorLogs,
  };
}

async function startHttpApp(service, { db, plaid, connectionLimit = 10, webLogin } = {}) {
  const app = createApp({
    db,
    plaid,
    connectionLimit,
    webLogin,
    routes: [createLinkSessionRoutes({ linkSessions: service })],
    capabilities: { linkSessions: true },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (method, p, body, headers = {}) =>
    fetch(`${base}${p}`, {
      method,
      headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  return { server, base, req };
}

function seedConnection(db, { env = 'production', itemId = 'item-existing-1', accessToken = 'access-existing-1', status = 'needs_reauth' } = {}) {
  return db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, status, institution_name)
       VALUES ('plaid', ?, ?, ?, ?, 'Test Bank') RETURNING id`
    )
    .get(env, itemId, accessToken, status).id;
}

// --- 1. Real createPlaidClient hosted_link & getLinkSession parsing ----------

test('PR-08: real createPlaidClient supports hosted_link + omitRedirectUri and getLinkSession handles all 2026-12-04 Sandbox shapes', async () => {
  const seenRequests = [];
  let nextLinkTokenGetPayload = { link_token: 'lt-1' };

  const client = createPlaidClient({
    enabled: true,
    clientId: 'client-1',
    secret: 'secret-1',
    env: 'sandbox',
    redirectUri: 'https://dash.example.com/',
    adapter: async (reqConfig) => {
      const url = String(reqConfig.url || '');
      const body = reqConfig.data ? JSON.parse(reqConfig.data) : {};
      seenRequests.push({ url, body });
      if (url.endsWith('/link/token/create')) {
        return {
          status: 200,
          headers: {},
          config: reqConfig,
          data: {
            link_token: 'lt-hosted-1',
            expiration: '2026-12-04T12:30:00Z',
            hosted_link_url: 'https://secure.plaid.com/hl/abc123',
          },
        };
      }
      if (url.endsWith('/link/token/get')) {
        return { status: 200, headers: {}, config: reqConfig, data: nextLinkTokenGetPayload };
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  // Without hosted: exact legacy shape, no hosted_link in request and no hostedLinkUrl in output.
  const plain = await client.createLinkToken({});
  assert.deepEqual(plain, { linkToken: 'lt-hosted-1', expiration: '2026-12-04T12:30:00Z' });
  assert.equal('hosted_link' in seenRequests[0].body, false);
  assert.equal(seenRequests[0].body.redirect_uri, 'https://dash.example.com/');

  // With hosted + omitRedirectUri: sends hosted_link and omits redirect_uri.
  const hosted = await client.createLinkToken({
    hosted: { completionRedirectUri: 'http://localhost:3000/link-done.html?s=abc', lifetimeSeconds: 1800 },
    omitRedirectUri: true,
  });
  assert.deepEqual(hosted, {
    linkToken: 'lt-hosted-1',
    expiration: '2026-12-04T12:30:00Z',
    hostedLinkUrl: 'https://secure.plaid.com/hl/abc123',
  });
  assert.deepEqual(seenRequests[1].body.hosted_link, {
    completion_redirect_uri: 'http://localhost:3000/link-done.html?s=abc',
    url_lifetime_seconds: 1800,
  });
  assert.equal('redirect_uri' in seenRequests[1].body, false);

  // Missing link_sessions key -> not started.
  nextLinkTokenGetPayload = { link_token: 'lt-hosted-1' };
  assert.deepEqual(await client.getLinkSession('lt-hosted-1'), {
    started: false,
    results: [],
    lastFinishedAt: null,
    lastExit: null,
  });

  // Empty link_sessions list -> not started.
  nextLinkTokenGetPayload = { link_token: 'lt-hosted-1', link_sessions: [] };
  assert.deepEqual(await client.getLinkSession('lt-hosted-1'), {
    started: false,
    results: [],
    lastFinishedAt: null,
    lastExit: null,
  });

  // Multiple attempts: abandoned attempt, exited attempt, newer finished exit, early result with no finished_at,
  // and another abandoned attempt -> returns every result, latest finished_at, and exit of most recently finished only.
  nextLinkTokenGetPayload = {
    link_token: 'lt-hosted-1',
    link_sessions: [
      { link_session_id: 'att-abandoned-1', started_at: '2026-12-04T12:01:00Z', results: { item_add_results: [] } },
      {
        link_session_id: 'att-exit-old',
        started_at: '2026-12-04T12:02:00Z',
        finished_at: '2026-12-04T12:03:00Z',
        results: { item_add_results: [] },
        exit: { error: { error_code: 'INSTITUTION_DOWN' }, status: 'requires_credentials' },
      },
      {
        link_session_id: 'att-exit-new',
        started_at: '2026-12-04T12:04:00Z',
        finished_at: '2026-12-04T12:05:00Z',
        results: { item_add_results: [] },
        exit: { error: null, status: null },
      },
      {
        link_session_id: 'att-early-result',
        started_at: '2026-12-04T12:06:00Z',
        results: { item_add_results: [{ public_token: 'pt-early' }] },
      },
      { link_session_id: 'att-abandoned-2', started_at: '2026-12-04T12:07:00Z', results: { item_add_results: [] } },
    ],
  };
  assert.deepEqual(await client.getLinkSession('lt-hosted-1'), {
    started: true,
    results: [{ attemptId: 'att-early-result', publicToken: 'pt-early' }],
    lastFinishedAt: '2026-12-04T12:05:00Z',
    lastExit: { at: '2026-12-04T12:05:00Z', code: null, status: null },
  });

  // Attempt with BOTH a result AND an exit (`status: 'connected'`) -> result wins, no exit recorded.
  assert.deepEqual(
    parseLinkTokenGetResponse({
      link_sessions: [
        {
          link_session_id: 'att-connected-exit',
          started_at: '2026-12-04T12:08:00Z',
          finished_at: '2026-12-04T12:09:00Z',
          results: { item_add_results: [{ public_token: 'pt-connected' }] },
          exit: { error: null, status: 'connected' },
        },
      ],
    }),
    {
      started: true,
      results: [{ attemptId: 'att-connected-exit', publicToken: 'pt-connected' }],
      lastFinishedAt: '2026-12-04T12:09:00Z',
      lastExit: null,
    }
  );

  // Deprecated on_success is read ONLY when an attempt has no `results` key.
  assert.deepEqual(
    parseLinkTokenGetResponse({
      link_sessions: [
        {
          link_session_id: 'att-legacy',
          finished_at: '2026-12-04T12:10:00Z',
          on_success: { public_token: 'pt-legacy' },
        },
        {
          link_session_id: 'att-modern-empty',
          finished_at: '2026-12-04T12:11:00Z',
          results: { item_add_results: [] },
          on_success: { public_token: 'pt-must-ignore' },
        },
      ],
    }),
    {
      started: true,
      results: [{ attemptId: 'att-legacy', publicToken: 'pt-legacy' }],
      lastFinishedAt: '2026-12-04T12:11:00Z',
      lastExit: null,
    }
  );
});

// --- 2. New session happy path, atomic store+linked, sync, completion URI ----

test('PR-08: new session (new-tab way) carries localhost completion URI, links once atomically, syncs, and keeps link_token until expiry', async () => {
  const h = createHarness({ env: 'production', connectionLimit: 10 });

  const created = await h.service.createSession({
    acknowledgedSlot: true,
    requestBaseUrl: 'http://localhost:3000',
  });
  assert.equal(created.statusCode, 200);
  assert.match(created.body.sessionId, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(created.body.linkToken);
  assert.ok(created.body.url.startsWith('https://secure.plaid.com/hl/'));
  assert.equal(countPendingNewProductionSessions(h.db), 1);

  // Verify completion_redirect_uri carries the exact sessionId on http://localhost.
  const createCall = h.plaid.calls.find(([m]) => m === 'createLinkToken');
  assert.equal(
    createCall[1].hosted.completionRedirectUri,
    `http://localhost:3000/link-done.html?s=${created.body.sessionId}`
  );
  assert.equal(createCall[1].hosted.lifetimeSeconds, SESSION_LIFETIME_SECONDS);

  // Browser never returns; Plaid finishes the attempt on hosted URL.
  h.plaid.hosted.addResult(created.body.linkToken, {
    attemptId: 'att-1',
    publicToken: 'pt-bank-1',
    finishedAt: h.clock.iso(),
  });

  // First poll saves connection and marks session linked in the same transaction, then syncs.
  await h.service.tick({ force: true });

  const status = h.service.getSessionStatus(created.body.sessionId);
  assert.equal(status.status, 'linked');
  assert.equal(status.kind, 'new');
  assert.ok(Number.isInteger(status.connectionId));
  assert.equal(status.sync.ok, true);
  assert.equal('linkToken' in status, false);
  assert.equal('url' in status, false);

  const exchangeCalls = h.plaid.calls.filter(([m]) => m === 'exchangePublicToken');
  assert.equal(exchangeCalls.length, 1);
  assert.equal(h.afterLinkCalls.length, 1);
  assert.equal(h.afterLinkCalls[0], status.connectionId);
  assert.equal(h.getUsed(), 1);
  assert.equal(countPendingNewProductionSessions(h.db), 0);

  // Row cleared hosted_url and public_token, but kept link_token for watch window (V5).
  const rowAfterLink = h.db.prepare('SELECT * FROM link_sessions WHERE id = ?').get(created.body.sessionId);
  assert.equal(rowAfterLink.hosted_url, null);
  assert.equal(rowAfterLink.public_token, null);
  assert.equal(rowAfterLink.link_token, created.body.linkToken);

  // Advance past expires_at + 1 minute -> answered poll clears link_token, status stays linked.
  h.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + EXPIRY_GRACE_MS);
  await h.service.tick({ force: true });
  const rowAfterWatch = h.db.prepare('SELECT * FROM link_sessions WHERE id = ?').get(created.body.sessionId);
  assert.equal(rowAfterWatch.status, 'linked');
  assert.equal(rowAfterWatch.link_token, null);
  assert.equal(h.plaid.calls.filter(([m]) => m === 'exchangePublicToken').length, 1);
});

// --- 3. Reuse, fallback, nearly-expired replacement, and pending count limit -

test('PR-08: asking twice reuses session, nearly expired replaces only if room under limit, and pending counts from creation', async () => {
  const h = createHarness({ env: 'production', connectionLimit: 2 });

  // Create session 1 -> counts immediately toward limit (0 used + 1 pending = 1/2).
  const s1 = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(s1.statusCode, 200);
  assert.equal(countPendingNewProductionSessions(h.db), 1);

  // Asking again while >= 5 minutes remain returns the exact same session without creating a second token.
  h.clock.advance(24 * MIN); // 6 minutes left
  const s1Again = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(s1Again.statusCode, 200);
  assert.equal(s1Again.body.sessionId, s1.body.sessionId);
  assert.equal(s1Again.body.linkToken, s1.body.linkToken);
  assert.equal(s1Again.body.url, s1.body.url);
  assert.equal(h.plaid.calls.filter(([m]) => m === 'createLinkToken').length, 1);

  // Advance so < 5 minutes remain (4 min left): room exists (0 used + 1 pending < 2), so fresh session 2 is made.
  h.clock.advance(2 * MIN);
  const s2 = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(s2.statusCode, 200);
  assert.notEqual(s2.body.sessionId, s1.body.sessionId);
  assert.equal(countPendingNewProductionSessions(h.db), 2);

  // Advance so s2 also has < 5 minutes left (but s1 is still not yet answered expired):
  // Now 0 used + 2 pending >= 2 -> replacement is refused with 409 LINK_IN_PROGRESS!
  h.clock.advance(26 * MIN);
  const refused = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.body.code, 'LINK_IN_PROGRESS');
  assert.match(refused.body.error, /try again after \d{1,2}:\d{2} (am|pm)\./);

  // Old s1 is still watched: if user finishes in s1 before expiry check, it still links!
  h.plaid.hosted.addResult(s1.body.linkToken, { attemptId: 'att-s1', publicToken: 'pt-s1', finishedAt: h.clock.iso() });
  await h.service.tick({ force: true });
  assert.equal(h.service.getSessionStatus(s1.body.sessionId).status, 'linked');
  assert.equal(h.getUsed(), 1);
  assert.equal(countPendingNewProductionSessions(h.db), 1); // s2 still pending
});

// --- 4. Poller + complete race, early result, result+exit --------------------

test('PR-08: poller and complete arriving together exchange exactly once; early result and result+exit save with no exit recorded', async () => {
  const h = createHarness({ env: 'production' });
  const s1 = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });

  // Hold exchangePublicToken open so poller and complete genuinely overlap.
  let releaseExchange;
  const origExchange = h.plaid.exchangePublicToken.bind(h.plaid);
  let exchangeStarts = 0;
  h.plaid.exchangePublicToken = async (pt) => {
    exchangeStarts += 1;
    await new Promise((r) => {
      releaseExchange = r;
    });
    return origExchange(pt);
  };

  // Early result: NO finished_at yet!
  h.plaid.hosted.addResult(s1.body.linkToken, {
    attemptId: 'att-race-1',
    publicToken: 'pt-race-1',
    finishedAt: null,
  });

  const pollPromise = h.service.tick({ force: true });
  // Wait one microtask until poller enters exchangePublicToken.
  await new Promise((r) => setImmediate(r));
  assert.equal(exchangeStarts, 1);

  const completePromise = h.service.completeSession(s1.body.sessionId, {
    attemptId: 'att-race-1',
    publicToken: 'pt-race-1',
  });
  releaseExchange();

  const [, completeRes] = await Promise.all([pollPromise, completePromise]);
  assert.equal(exchangeStarts, 1, 'must exchange exactly once even when poller and complete overlap');
  assert.equal(completeRes.statusCode, 200);
  // Complete may observe exchanging or linked depending on scheduling; final DB state must be linked with 1 connection.
  assert.equal(h.service.getSessionStatus(s1.body.sessionId).status, 'linked');
  assert.equal(h.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 1);

  // Restore exchange for second test: attempt with result AND exit (`status: 'connected'`).
  h.plaid.exchangePublicToken = origExchange;
  const s2 = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h.plaid.hosted.addResult(s2.body.linkToken, {
    attemptId: 'att-conn-exit',
    publicToken: 'pt-conn-exit',
    finishedAt: h.clock.iso(),
    exit: { error: null, status: 'connected' },
  });
  await h.service.tick({ force: true });
  const row2 = h.db.prepare('SELECT * FROM link_sessions WHERE id = ?').get(s2.body.sessionId);
  assert.equal(row2.status, 'linked');
  assert.equal(row2.last_exit_at, null);
  assert.equal(row2.last_exit_code, null);
});

// --- 5. One address, several results (V5), simultaneous two attempts, limit bypass, failed further result ---

test('PR-08: reused address saves further bank in its own row even at limit, handles simultaneous attempts, and counts failed further result', async () => {
  const h = createHarness({ env: 'production', connectionLimit: 1 });
  const s1 = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });

  // First bank links -> hits the connectionLimit of 1!
  h.plaid.hosted.addResult(s1.body.linkToken, { attemptId: 'att-first', publicToken: 'pt-first', finishedAt: h.clock.iso() });
  await h.service.tick({ force: true });
  assert.equal(h.service.getSessionStatus(s1.body.sessionId).status, 'linked');
  assert.equal(h.getUsed(), 1);

  // Asking for a new session now is refused (CONNECTION_LIMIT), AND never returns any further-result row.
  const atLimit = await h.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(atLimit.statusCode, 409);
  assert.equal(atLimit.body.code, 'CONNECTION_LIMIT');

  // User opens the SAME hosted address again (V5) and links a 2nd bank -> saved in its own row despite limit!
  h.clock.advance(2 * MIN);
  h.plaid.hosted.addResult(s1.body.linkToken, { attemptId: 'att-second', publicToken: 'pt-second', finishedAt: h.clock.iso() });
  await h.service.tick({ force: true });
  // Repeated polls and a startup reconciliation must NOT duplicate the 2nd bank!
  await h.service.tick({ force: true });
  await h.service.onEnterMode();

  assert.equal(h.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 2);
  assert.equal(h.service.getSessionStatus(s1.body.sessionId).status, 'linked');
  const childRows = h.db.prepare('SELECT * FROM link_sessions WHERE origin_id = ?').all(s1.body.sessionId);
  assert.equal(childRows.length, 1);
  assert.equal(childRows[0].attempt_id, 'att-second');
  assert.equal(childRows[0].status, 'linked');
  assert.equal(childRows[0].link_token, null);

  // Now simulate two results arriving at the SAME moment on a fresh session (limit raised so we can create one):
  const h2 = createHarness({ env: 'production', connectionLimit: 10 });
  const s2 = await h2.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h2.plaid.hosted.addResult(s2.body.linkToken, { attemptId: 'att-poller', publicToken: 'pt-poller', finishedAt: h2.clock.iso() });

  const [, completeRes] = await Promise.all([
    h2.service.tick({ force: true }),
    h2.service.completeSession(s2.body.sessionId, { attemptId: 'att-page', publicToken: 'pt-page' }),
  ]);
  assert.equal(completeRes.statusCode, 200);
  assert.equal(completeRes.body.status, 'linked');
  assert.equal(h2.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 2);
  const allRows2 = h2.db.prepare('SELECT id, origin_id, attempt_id, status FROM link_sessions').all();
  assert.equal(allRows2.length, 2);
  const pageRow = allRows2.find((r) => r.attempt_id === 'att-page');
  assert.ok(pageRow);
  if (pageRow.id !== s2.body.sessionId) {
    assert.equal(completeRes.body.sessionId, pageRow.id, 'complete must return child sessionId when saved in a further-result row');
  }

  // Further result that fails with INVALID_PUBLIC_TOKEN -> own row ends failed/LINK_NOT_SAVED, count +1.
  const usedBeforeFail = h2.getUsed();
  h2.plaid.errors.exchangePublicToken = [new PlaidApiError('INVALID_PUBLIC_TOKEN', 'expired', 'INVALID_INPUT')];
  h2.plaid.hosted.addResult(s2.body.linkToken, { attemptId: 'att-bad-pt', publicToken: 'pt-bad', finishedAt: h2.clock.iso() });
  await h2.service.tick({ force: true });
  const badChild = h2.db.prepare('SELECT * FROM link_sessions WHERE attempt_id = ?').get('att-bad-pt');
  assert.equal(badChild.status, 'failed');
  assert.equal(badChild.error_code, 'LINK_NOT_SAVED');
  assert.equal(h2.getUsed(), usedBeforeFail + 1);

  // Further result currently being retried (pending with public_token) DOES count as pending and is NEVER returned by createSession.
  h2.plaid.errors.exchangePublicToken = [new PlaidApiError('PLAID_UNREACHABLE', 'net down', 'NETWORK_ERROR')];
  h2.plaid.hosted.addResult(s2.body.linkToken, { attemptId: 'att-retry-child', publicToken: 'pt-retry-child', finishedAt: h2.clock.iso() });
  await h2.service.tick({ force: true });
  const retryChild = h2.db.prepare('SELECT * FROM link_sessions WHERE attempt_id = ?').get('att-retry-child');
  assert.equal(retryChild.status, 'pending');
  assert.equal(retryChild.public_token, 'pt-retry-child');
  assert.equal(countPendingNewProductionSessions(h2.db), 1);

  // createSession must NEVER hand out retryChild!
  const nextSession = await h2.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(nextSession.statusCode, 200);
  assert.notEqual(nextSession.body.sessionId, retryChild.id);
});

// --- 6. Cancel, Expiry, Abandoned attempt, Exit with error & retry -----------

test('PR-08: cancel still links if user finishes; abandoned attempts do not stop expiry; exit with error stays pending and allows retry', async () => {
  // (a) Cancel then user finishes anyway -> linked
  const h1 = createHarness({ env: 'production' });
  const s1 = await h1.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  const cancelRes = h1.service.cancelSession(s1.body.sessionId);
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(h1.db.prepare('SELECT cancel_requested FROM link_sessions WHERE id = ?').get(s1.body.sessionId).cancel_requested, 1);
  h1.plaid.hosted.addResult(s1.body.linkToken, { attemptId: 'att-after-cancel', publicToken: 'pt-after-cancel', finishedAt: h1.clock.iso() });
  await h1.service.tick({ force: true });
  assert.equal(h1.service.getSessionStatus(s1.body.sessionId).status, 'linked');

  // (b) Abandoned attempt + past expires_at + 1 min -> expired, nothing created
  const h2 = createHarness({ env: 'production' });
  const s2 = await h2.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h2.plaid.hosted.openAttempt(s2.body.linkToken, { attemptId: 'att-abandoned', startedAt: h2.clock.iso() });
  await h2.service.tick({ force: true });
  assert.equal(h2.service.getSessionStatus(s2.body.sessionId).status, 'pending');
  h2.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + EXPIRY_GRACE_MS);
  await h2.service.tick({ force: true });
  const st2 = h2.service.getSessionStatus(s2.body.sessionId);
  assert.equal(st2.status, 'expired');
  assert.equal(h2.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 0);
  const row2 = h2.db.prepare('SELECT link_token, hosted_url FROM link_sessions WHERE id = ?').get(s2.body.sessionId);
  assert.equal(row2.link_token, null);
  assert.equal(row2.hosted_url, null);

  // (c) Exit with error -> pending with lastExit + plain-language help; second attempt succeeds
  const h3 = createHarness({ env: 'production' });
  const s3 = await h3.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h3.clock.advance(1 * MIN);
  h3.plaid.hosted.exitAttempt(s3.body.linkToken, {
    attemptId: 'att-err-1',
    finishedAt: h3.clock.iso(),
    errorCode: 'INSTITUTION_DOWN',
  });
  await h3.service.tick({ force: true });
  const st3a = h3.service.getSessionStatus(s3.body.sessionId);
  assert.equal(st3a.status, 'pending');
  assert.equal(st3a.lastExit.code, 'INSTITUTION_DOWN');
  assert.match(st3a.lastExit.help.title, /not answering/i);

  h3.clock.advance(1 * MIN);
  h3.plaid.hosted.addResult(s3.body.linkToken, { attemptId: 'att-ok-2', publicToken: 'pt-ok-2', finishedAt: h3.clock.iso() });
  await h3.service.tick({ force: true });
  assert.equal(h3.service.getSessionStatus(s3.body.sessionId).status, 'linked');
});

// --- 7. Exchange retries, LINK_NOT_SAVED, terminal exchange error, OUTCOME_UNKNOWN, late complete ---

test('PR-08: transient exchange retries (poller and complete), LINK_NOT_SAVED, terminal error, OUTCOME_UNKNOWN, and late complete window', async () => {
  // (a) Plaid unreachable during complete -> returns to pending with token kept, next poll saves it
  const h1 = createHarness({ env: 'production' });
  const s1 = await h1.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h1.plaid.errors.exchangePublicToken = [new PlaidApiError('PLAID_UNREACHABLE', 'offline', 'NETWORK_ERROR')];
  const comp1 = await h1.service.completeSession(s1.body.sessionId, { attemptId: 'att-c1', publicToken: 'pt-c1' });
  assert.equal(comp1.statusCode, 200);
  assert.equal(comp1.body.status, 'pending');
  assert.equal(comp1.body.saving, true);

  // Browser never comes back; next poll retries and links!
  h1.clock.advance(FAST_POLL_INTERVAL_MS);
  await h1.service.tick({ force: true });
  assert.equal(h1.service.getSessionStatus(s1.body.sessionId).status, 'linked');
  assert.equal(h1.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 1);

  // (b) Exchange keeps failing until past expires_at + 30 min -> LINK_NOT_SAVED, count +1, no connection row
  const h2 = createHarness({ env: 'production' });
  const s2 = await h2.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h2.plaid.errors.exchangePublicToken = [
    new PlaidApiError('INTERNAL_SERVER_ERROR', 'boom', 'API_ERROR'),
    new PlaidApiError('PLAID_UNREACHABLE', 'still down', 'NETWORK_ERROR'),
  ];
  h2.plaid.hosted.addResult(s2.body.linkToken, { attemptId: 'att-t1', publicToken: 'pt-t1', finishedAt: h2.clock.iso() });
  await h2.service.tick({ force: true });
  assert.equal(h2.service.getSessionStatus(s2.body.sessionId).status, 'pending');
  h2.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + LATE_SAVE_WINDOW_MS);
  await h2.service.tick({ force: true });
  const st2 = h2.service.getSessionStatus(s2.body.sessionId);
  assert.equal(st2.status, 'failed');
  assert.equal(st2.code, 'LINK_NOT_SAVED');
  assert.match(st2.help.action, /Plaid created this connection, but the dashboard could not save it in time/);
  assert.equal(h2.getUsed(), 1);
  assert.equal(h2.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 0);

  // (c) Other terminal exchange error -> failed with Plaid's code, count +1
  const h3 = createHarness({ env: 'production' });
  const s3 = await h3.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h3.plaid.errors.exchangePublicToken = [new PlaidApiError('INSTITUTION_NOT_SUPPORTED', 'not supported', 'INSTITUTION_ERROR')];
  h3.plaid.hosted.addResult(s3.body.linkToken, { attemptId: 'att-term', publicToken: 'pt-term', finishedAt: h3.clock.iso() });
  await h3.service.tick({ force: true });
  const st3 = h3.service.getSessionStatus(s3.body.sessionId);
  assert.equal(st3.status, 'failed');
  assert.equal(st3.code, 'INSTITUTION_NOT_SUPPORTED');
  assert.equal(h3.getUsed(), 1);

  // (d) Failing /link/token/get past expiry does NOT expire; answered empty DOES; unanswered until +30m -> OUTCOME_UNKNOWN (count unchanged)
  const h4 = createHarness({ env: 'production' });
  const s4 = await h4.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h4.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + 2 * MIN);
  h4.plaid.errors.getLinkSession = [new PlaidApiError('PLAID_UNREACHABLE', 'net', 'NETWORK_ERROR')];
  await h4.service.tick({ force: true });
  assert.equal(h4.service.getSessionStatus(s4.body.sessionId).status, 'pending', 'failed check must NOT expire session');

  // Unanswered all the way past +30m -> OUTCOME_UNKNOWN with count unchanged
  h4.clock.advance(LATE_SAVE_WINDOW_MS);
  h4.plaid.errors.getLinkSession = [new PlaidApiError('PLAID_UNREACHABLE', 'still down', 'NETWORK_ERROR')];
  await h4.service.tick({ force: true });
  const st4 = h4.service.getSessionStatus(s4.body.sessionId);
  assert.equal(st4.status, 'failed');
  assert.equal(st4.code, 'OUTCOME_UNKNOWN');
  assert.match(st4.help.action, /could not find out how this link ended/);
  assert.equal(h4.getUsed(), 0);

  // (e) Late complete on already-expired AND already-OUTCOME_UNKNOWN sessions:
  // Accepted inside expires_at + 30 min (exact once), refused (410) after +30 min!
  const h5 = createHarness({ env: 'production' });
  const s5 = await h5.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h5.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + 2 * MIN);
  await h5.service.tick({ force: true });
  assert.equal(h5.service.getSessionStatus(s5.body.sessionId).status, 'expired');

  // Inside +30m (at +2m): late complete still links!
  const lateOk = await h5.service.completeSession(s5.body.sessionId, { attemptId: 'att-late-1', publicToken: 'pt-late-1' });
  assert.equal(lateOk.statusCode, 200);
  assert.equal(lateOk.body.status, 'linked');
  assert.equal(h5.db.prepare('SELECT COUNT(*) FROM connections').pluck().get(), 1);
  // Second late complete for same attemptId does not double-exchange.
  const lateDup = await h5.service.completeSession(s5.body.sessionId, { attemptId: 'att-late-1', publicToken: 'pt-late-1' });
  assert.equal(lateDup.statusCode, 200);
  assert.equal(h5.plaid.calls.filter(([m]) => m === 'exchangePublicToken').length, 1);

  // After +30m: refused with 410
  h5.clock.advance(LATE_SAVE_WINDOW_MS);
  const tooLate = await h5.service.completeSession(s5.body.sessionId, { attemptId: 'att-too-late', publicToken: 'pt-too-late' });
  assert.equal(tooLate.statusCode, 410);
  assert.equal(tooLate.body.code, 'SESSION_EXPIRED');

  // Also verify late complete on OUTCOME_UNKNOWN right at expires_at + 29 min (seeded via DB):
  const h6 = createHarness({ env: 'production' });
  const s6 = await h6.service.createSession({ acknowledgedSlot: true, requestBaseUrl: 'http://localhost:3000' });
  h6.db.prepare(`UPDATE link_sessions SET status = 'failed', error_code = 'OUTCOME_UNKNOWN', finished_at = ? WHERE id = ?`).run(
    h6.clock.iso(),
    s6.body.sessionId
  );
  h6.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + 29 * MIN);
  const lateFromUnknown = await h6.service.completeSession(s6.body.sessionId, {
    attemptId: 'att-from-unknown',
    publicToken: 'pt-from-unknown',
  });
  assert.equal(lateFromUnknown.statusCode, 200);
  assert.equal(lateFromUnknown.body.status, 'linked');
});

// --- 8. Startup & mode entry reconciliation (every row of BOTH tables in H2) -

test('PR-08: onEnterMode handles every row of both H2 startup tables and deletes rows older than 30 days', async () => {
  const h = createHarness({ env: 'production', startMs: BASE_TIME });
  const expAt = (offsetMs) => new Date(BASE_TIME + offsetMs).toISOString();
  const createdAt = (offsetMs) => new Date(BASE_TIME + offsetMs).toISOString();

  const insertRow = (row) => {
    h.db
      .prepare(
        `INSERT INTO link_sessions
           (id, environment, kind, link_token, hosted_url, public_token, attempt_id, status, created_at, expires_at, finished_at)
         VALUES (?, 'production', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.kind ?? 'new',
        row.linkToken ?? null,
        row.hostedUrl ?? null,
        row.publicToken ?? null,
        row.attemptId ?? null,
        row.status,
        row.createdAt ?? createdAt(-10 * MIN),
        row.expiresAt,
        row.finishedAt ?? null
      );
  };

  // Row > 30 days old -> deleted on startup
  insertRow({ id: 'old-31d', status: 'expired', createdAt: createdAt(-31 * DAY), expiresAt: expAt(-31 * DAY) });

  // Table 1 row 1+2: `exchanging` with public_token and < expires_at + 30m -> reset to pending & retried -> linked
  insertRow({
    id: 't1-exchanging',
    status: 'exchanging',
    publicToken: 'pt-t1-ex',
    attemptId: 'att-t1-ex',
    expiresAt: expAt(-5 * MIN),
  });

  // Table 1 row 3: `pending` with public_token and >= expires_at + 30m -> LINK_NOT_SAVED (count +1)
  insertRow({
    id: 't1-pt-expired',
    status: 'pending',
    publicToken: 'pt-t1-old',
    attemptId: 'att-t1-old',
    expiresAt: expAt(-35 * MIN),
  });

  // Table 1 row 4: `pending` no public_token, < expires_at + 30m -> left pending (watched as normal)
  insertRow({
    id: 't1-watch-normal',
    status: 'pending',
    linkToken: 'lt-t1-normal',
    hostedUrl: 'https://secure.plaid.com/hl/normal',
    expiresAt: expAt(10 * MIN),
  });

  // Table 1 row 5a: no public_token, > 30m past expiry, < 6h -> 1 check finds result (stale token -> LINK_NOT_SAVED, count +1)
  insertRow({
    id: 't1-mid-result',
    status: 'pending',
    linkToken: 'lt-t1-mid-res',
    expiresAt: expAt(-2 * HOUR),
  });
  h.plaid.hosted.addResult('lt-t1-mid-res', { attemptId: 'att-mid', publicToken: 'pt-mid-stale', finishedAt: expAt(-2 * HOUR) });

  // Table 1 row 5b: no public_token, > 30m, < 6h -> 1 check answers empty -> expired
  insertRow({
    id: 't1-mid-empty',
    status: 'pending',
    linkToken: 'lt-t1-mid-empty',
    expiresAt: expAt(-2 * HOUR),
  });

  // Table 1 row 5c: no public_token, > 30m, < 6h -> 1 check fails -> OUTCOME_UNKNOWN (count unchanged)
  insertRow({
    id: 't1-mid-fail',
    status: 'pending',
    linkToken: 'lt-t1-mid-fail',
    expiresAt: expAt(-2 * HOUR),
  });

  // Table 1 row 6: no public_token, > 6h past expiry -> OUTCOME_UNKNOWN WITHOUT calling Plaid
  insertRow({
    id: 't1-over-6h',
    status: 'pending',
    linkToken: 'lt-t1-over-6h',
    expiresAt: expAt(-7 * HOUR),
  });

  // Table 2 row 1: final `new` with link_token, < expires_at + 1m -> keeps link_token
  insertRow({
    id: 't2-still-open',
    status: 'linked',
    linkToken: 'lt-t2-open',
    expiresAt: expAt(5 * MIN),
    finishedAt: createdAt(-1 * MIN),
  });

  // Table 2 row 2: final `new` with link_token, > 1m and < 6h -> 1 check finds unseen further result, clears link_token
  insertRow({
    id: 't2-mid-watch',
    status: 'linked',
    linkToken: 'lt-t2-mid',
    attemptId: 'att-orig',
    expiresAt: expAt(-1 * HOUR),
    finishedAt: createdAt(-90 * MIN),
  });
  h.plaid.hosted.addResult('lt-t2-mid', { attemptId: 'att-t2-extra', publicToken: 'pt-t2-extra', finishedAt: expAt(-1 * HOUR) });

  // Table 2 row 3: final `new` with link_token, > 6h -> clears link_token WITHOUT calling Plaid
  insertRow({
    id: 't2-over-6h',
    status: 'linked',
    linkToken: 'lt-t2-over-6h',
    expiresAt: expAt(-7 * HOUR),
    finishedAt: createdAt(-8 * HOUR),
  });

  // Intercept getLinkSession and exchangePublicToken for the specific error cases above.
  const origGet = h.plaid.getLinkSession.bind(h.plaid);
  const queriedTokens = [];
  h.plaid.getLinkSession = async (lt, opts) => {
    queriedTokens.push(lt);
    if (lt === 'lt-t1-mid-fail') throw new PlaidApiError('PLAID_UNREACHABLE', 'net err', 'NETWORK_ERROR');
    return origGet(lt, opts);
  };
  const origEx = h.plaid.exchangePublicToken.bind(h.plaid);
  h.plaid.exchangePublicToken = async (pt) => {
    if (pt === 'pt-mid-stale') throw new PlaidApiError('INVALID_PUBLIC_TOKEN', 'expired', 'INVALID_INPUT');
    return origEx(pt);
  };

  await h.service.onEnterMode();

  const row = (id) => h.db.prepare('SELECT * FROM link_sessions WHERE id = ?').get(id);

  assert.equal(row('old-31d'), undefined, 'rows older than 30 days must be deleted at startup');
  assert.equal(row('t1-exchanging').status, 'linked');
  assert.equal(row('t1-pt-expired').status, 'failed');
  assert.equal(row('t1-pt-expired').error_code, 'LINK_NOT_SAVED');
  assert.equal(row('t1-watch-normal').status, 'pending');
  assert.equal(row('t1-mid-result').status, 'failed');
  assert.equal(row('t1-mid-result').error_code, 'LINK_NOT_SAVED');
  assert.equal(row('t1-mid-result').link_token, null);
  assert.equal(row('t1-mid-empty').status, 'expired');
  assert.equal(row('t1-mid-empty').link_token, null);
  assert.equal(row('t1-mid-fail').status, 'failed');
  assert.equal(row('t1-mid-fail').error_code, 'OUTCOME_UNKNOWN');
  assert.equal(row('t1-over-6h').status, 'failed');
  assert.equal(row('t1-over-6h').error_code, 'OUTCOME_UNKNOWN');
  assert.equal(queriedTokens.includes('lt-t1-over-6h'), false, '>6h non-final row must NOT call Plaid');

  assert.equal(row('t2-still-open').link_token, 'lt-t2-open');
  assert.equal(row('t2-mid-watch').link_token, null);
  const t2Child = h.db.prepare('SELECT * FROM link_sessions WHERE origin_id = ?').get('t2-mid-watch');
  assert.ok(t2Child);
  assert.equal(t2Child.status, 'linked');
  assert.equal(row('t2-over-6h').link_token, null);
  assert.equal(queriedTokens.includes('lt-t2-over-6h'), false, '>6h final row must NOT call Plaid');

  // Count check: 2 linked (t1-exchanging + t2Child) + 2 lost (t1-pt-expired + t1-mid-result) = 4!
  // (t1-mid-fail and t1-over-6h are OUTCOME_UNKNOWN so they must NOT bump the count.)
  assert.equal(h.getUsed(), 4);
});

// --- 9. Update mode (H6): zero exchanges, syncs once per ended attempt, distinct add_products ---

test('PR-08 (H6): update mode never exchanges, syncs once per ended attempt, clears link_token at repaired, and separates Reconnect vs Liabilities', async () => {
  const h = createHarness({ env: 'production' });
  const connId = seedConnection(h.db, { env: 'production', status: 'needs_reauth' });
  const usedBefore = h.getUsed();

  const reconnect = await h.service.createSession({ connectionId: connId, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(reconnect.statusCode, 200);
  // Reconnect session must NOT be reused for "turn on interest rates" (addProducts: ['liabilities']), and vice versa.
  const liab = await h.service.createSession({
    connectionId: connId,
    addProducts: ['liabilities'],
    requestBaseUrl: 'http://localhost:3000',
  });
  assert.equal(liab.statusCode, 200);
  assert.notEqual(liab.body.sessionId, reconnect.body.sessionId);
  // Asking again for Reconnect reuses `reconnect`, NOT `liab`.
  const reconnectAgain = await h.service.createSession({ connectionId: connId, requestBaseUrl: 'http://localhost:3000' });
  assert.equal(reconnectAgain.body.sessionId, reconnect.body.sessionId);

  // Update sessions never count in connections.pending!
  assert.equal(countPendingNewProductionSessions(h.db), 0);

  // Attempt 1 finishes (even with a public_token like real Sandbox V2!) while bank still returns ITEM_LOGIN_REQUIRED.
  h.plaid.errors.getAccounts = [new PlaidApiError('ITEM_LOGIN_REQUIRED', 'relogin', 'ITEM_ERROR')];
  h.clock.advance(1 * MIN);
  h.plaid.hosted.addResult(reconnect.body.linkToken, {
    attemptId: 'upd-att-1',
    publicToken: 'pt-must-never-exchange',
    finishedAt: h.clock.iso(),
  });

  await h.service.tick({ force: true });
  const syncCountAfterFirst = h.plaid.calls.filter(([m]) => m === 'getAccounts').length;
  assert.equal(syncCountAfterFirst, 1);
  assert.equal(h.service.getSessionStatus(reconnect.body.sessionId).status, 'pending');

  // Polling again with the SAME lastFinishedAt must NOT sync again!
  h.clock.advance(FAST_POLL_INTERVAL_MS);
  await h.service.tick({ force: true });
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getAccounts').length, 1, 'must sync once per ended attempt, not once per poll');

  // Attempt 2 finishes at a LATER timestamp and bank now succeeds -> repaired, link_token cleared!
  h.clock.advance(1 * MIN);
  h.plaid.hosted.addResult(reconnect.body.linkToken, {
    attemptId: 'upd-att-2',
    publicToken: 'pt-must-never-exchange-2',
    finishedAt: h.clock.iso(),
  });
  await h.service.tick({ force: true });
  assert.equal(h.service.getSessionStatus(reconnect.body.sessionId).status, 'repaired');
  assert.equal(h.db.prepare('SELECT link_token FROM link_sessions WHERE id = ?').get(reconnect.body.sessionId).link_token, null);

  // In-page complete for `liab` update session (no fields required):
  const liabComplete = await h.service.completeSession(liab.body.sessionId, {});
  assert.equal(liabComplete.statusCode, 200);
  assert.equal(liabComplete.body.status, 'repaired');

  // Zero exchangePublicToken calls ever, connection count unchanged!
  assert.equal(h.plaid.calls.filter(([m]) => m === 'exchangePublicToken').length, 0);
  assert.equal(h.getUsed(), usedBefore);
});

// --- 10. Server API validation, recent failed (24h), manual check throttle, redirect retry, TRIAL_CONNECTION_LIMIT ---

test('PR-08: Production slot ack (even when reusing), complete validation, recent 24h failures, check 2s throttle, redirect retry, and TRIAL_CONNECTION_LIMIT', async (t) => {
  const h = createHarness({ env: 'production', connectionLimit: 10, hasRedirectUri: true });
  h.plaid.rejectRedirectUri = true;

  const { server, req } = await startHttpApp(h.service, { db: h.db, plaid: h.plaid, connectionLimit: 10 });
  t.after(() => new Promise((r) => server.close(r)));

  // 1. Refused without acknowledgedSlot (409 SLOT_ACK_REQUIRED)
  const noAck1 = await req('POST', '/api/link/sessions', {});
  assert.equal(noAck1.status, 409);
  assert.equal((await noAck1.json()).code, 'SLOT_ACK_REQUIRED');
  assert.equal(noAck1.headers.get('cache-control'), 'no-store');

  // 2. With acknowledgedSlot: redirect_uri rejected once -> retried without redirect_uri -> succeeds!
  const ok1 = await req('POST', '/api/link/sessions', { acknowledgedSlot: true });
  assert.equal(ok1.status, 200);
  const body1 = await ok1.json();
  assert.equal(body1.redirectUriRejected, true);
  assert.equal(h.redirectRejections.length, 1);
  const createCalls = h.plaid.calls.filter(([m]) => m === 'createLinkToken');
  assert.equal(createCalls.length, 2);
  assert.equal(Boolean(createCalls[0][1].omitRedirectUri), false);
  assert.equal(createCalls[1][1].omitRedirectUri, true);

  // 3. Even when an existing session qualifies for reuse, missing acknowledgedSlot is STILL refused!
  const noAck2 = await req('POST', '/api/link/sessions', {});
  assert.equal(noAck2.status, 409);
  assert.equal((await noAck2.json()).code, 'SLOT_ACK_REQUIRED');

  // 4. complete without attemptId is refused with 400
  const badComplete = await req('POST', `/api/link/sessions/${body1.sessionId}/complete`, { publicToken: 'pt-only' });
  assert.equal(badComplete.status, 400);

  // 5. Manual check throttles to at most once every 2 seconds per session
  const c1 = await req('POST', `/api/link/sessions/${body1.sessionId}/check`, {});
  assert.equal(c1.status, 200);
  const gets1 = h.plaid.calls.filter(([m]) => m === 'getLinkSession').length;
  assert.equal(gets1, 1);
  h.clock.advance(1_000);
  const c2 = await req('POST', `/api/link/sessions/${body1.sessionId}/check`, {});
  assert.equal(c2.status, 200);
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 1, 'must throttle check within 2s');
  h.clock.advance(1_500);
  await req('POST', `/api/link/sessions/${body1.sessionId}/check`, {});
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 2);

  // 6. GET /api/link/sessions lists failures in last 24h only
  const nowIso = h.clock.iso();
  const oldIso = new Date(h.clock.now() - 25 * HOUR).toISOString();
  h.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, status, error_code, error_message, created_at, expires_at, finished_at)
       VALUES (?, 'production', 'new', 'failed', 'LINK_NOT_SAVED', 'msg', ?, ?, ?)`
    )
    .run('fail-recent', nowIso, nowIso, nowIso);
  h.db
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, status, error_code, error_message, created_at, expires_at, finished_at)
       VALUES (?, 'production', 'new', 'failed', 'OUTCOME_UNKNOWN', 'msg', ?, ?, ?)`
    )
    .run('fail-old-25h', oldIso, oldIso, oldIso);

  const recentRes = await req('GET', '/api/link/sessions');
  assert.equal(recentRes.status, 200);
  assert.equal(recentRes.headers.get('cache-control'), 'no-store');
  const recentBody = await recentRes.json();
  assert.deepEqual(
    recentBody.recent.map((r) => r.sessionId),
    ['fail-recent']
  );
  assert.equal(recentBody.recent[0].code, 'LINK_NOT_SAVED');
  assert.match(recentBody.recent[0].help.action, /could not save it in time/);

  // 7. Plaid TRIAL_CONNECTION_LIMIT on createLinkToken raises stored count to connectionLimit!
  h.db.prepare('DELETE FROM link_sessions').run();
  h.plaid.rejectRedirectUri = false;
  h.plaid.errors.createLinkToken = [
    new PlaidApiError('TRIAL_CONNECTION_LIMIT', 'trial max reached', 'RATE_LIMIT_EXCEEDED'),
  ];
  const trialRes = await req('POST', '/api/link/sessions', { acknowledgedSlot: true });
  assert.equal(trialRes.status, 502);
  assert.equal((await trialRes.json()).code, 'TRIAL_CONNECTION_LIMIT');
  assert.equal(h.getStoredCounter(), 10);
});

// --- 11. Polling cadence (5s first 3m, 15s after 3m) -------------------------

test('PR-08: poller cadence is 5s for the first 3 minutes and 15s thereafter', async () => {
  const h = createHarness({ env: 'sandbox' });
  await h.service.createSession({ requestBaseUrl: 'http://localhost:3000' });

  await h.service.tick();
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 1);

  h.clock.advance(FAST_POLL_INTERVAL_MS - 1);
  await h.service.tick();
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 1);

  h.clock.advance(1);
  await h.service.tick();
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 2);

  // Move past 3-minute fast window -> 5s is no longer due, 15s IS due.
  h.clock.advance(FAST_POLL_WINDOW_MS);
  await h.service.tick();
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 3);

  h.clock.advance(FAST_POLL_INTERVAL_MS);
  await h.service.tick();
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 3);

  h.clock.advance(SLOW_POLL_INTERVAL_MS - FAST_POLL_INTERVAL_MS);
  await h.service.tick();
  assert.equal(h.plaid.calls.filter(([m]) => m === 'getLinkSession').length, 4);
});

// --- 12. Runtime integration: LINK_IN_PROGRESS, reload-during-exchange, generation retirement, capabilities, secret logs ---

test('PR-08 (D5 + runtime): LINK_IN_PROGRESS matrix, reload waits for exchange & holds new session creation across swap, old poller stops, and no secrets leak', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pr08-rt-');
  const clock = makeClock(BASE_TIME);
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-acct-one-1111',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });
  fakeAcct.addAccount({
    clientId: 'client-acct-two-2222',
    sandboxSecret: 'other-sandbox-secret-2222',
    productionSecret: 'other-production-secret-2222',
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    now: clock.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  let releaseInFlightExchange = null;
  t.after(async () => {
    fakeAcct.state.onExchangePublicToken = null;
    releaseInFlightExchange?.();
    releaseInFlightExchange = null;
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Configure app-managed real mode with both keys & liveSince.
  runtime.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.secrets.production = fakeAcct.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clock.iso();
    s.plaid.verifiedAt.production = clock.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clock.iso();
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;
  const getJson = async (p) => (await fetch(`${base}${p}`)).json();
  const postJson = async (p, body) => {
    const r = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, headers: r.headers, body: await r.json() };
  };

  // capabilities.linkSessions === true under runtime (and false on standalone demo createApp).
  const appStatus = await getJson('/api/status');
  assert.equal(appStatus.capabilities.linkSessions, true);
  const demoApp = createApp({ db: openDatabase(':memory:'), plaid: createFakePlaid({ env: 'sandbox' }) });
  const demoSrv = await new Promise((r) => {
    const s = demoApp.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => new Promise((r) => demoSrv.close(r)));
  const demoStatus = await (await fetch(`http://127.0.0.1:${demoSrv.address().port}/api/status`)).json();
  assert.equal(demoStatus.capabilities.linkSessions, false);

  // Create a `new` Production session -> connections.pending === 1!
  const created = await postJson('/api/link/sessions', { acknowledgedSlot: true });
  assert.equal(created.status, 200);
  const setupBefore = await getJson('/api/setup/plaid');
  assert.equal(setupBefore.connections.pending, 1);

  // (a) Leaving real mode -> 409 LINK_IN_PROGRESS with time
  const leaveReal = await postJson('/api/setup/plaid/mode', { mode: 'sandbox' });
  assert.equal(leaveReal.status, 409);
  assert.equal(leaveReal.body.code, 'LINK_IN_PROGRESS');
  assert.match(leaveReal.body.error, /try again after \d{1,2}:\d{2} (am|pm)\./);
  assert.ok(leaveReal.body.until);

  // (b) Removing Production keys -> 409 LINK_IN_PROGRESS
  const removeProd = await postJson('/api/setup/plaid/remove', { which: 'production', confirm: true });
  assert.equal(removeProd.status, 409);
  assert.equal(removeProd.body.code, 'LINK_IN_PROGRESS');

  // (c) Restoring backup over real DB -> refused by runtime.reload({ force: true, restoringBackup: true })
  await assert.rejects(
    () => runtime.reload({ force: true, restoringBackup: true }),
    (err) => err.code === 'LINK_IN_PROGRESS'
  );

  // (d) Saving keys for a DIFFERENT client_id -> 409 LINK_IN_PROGRESS
  const switchAcct = await postJson('/api/setup/plaid/keys', {
    clientId: 'client-acct-two-2222',
    secret: 'other-production-secret-2222',
    expect: 'production',
    confirm: 'REPLACE',
  });
  assert.equal(switchAcct.status, 409);
  assert.equal(switchAcct.body.code, 'LINK_IN_PROGRESS');

  // (e) Rotating Production secret for the SAME client_id WHILE an exchange is under way:
  // Reload must wait for the exchange, exchange exactly once, store connection, AND hold any
  // incoming POST /api/link/sessions until after the swap so it runs on the NEW generation!
  const rotatedSecret = 'fake-production-secret-rotated-3333';
  const oldGen = runtime.current;
  const oldLinkSessions = oldGen.linkSessions;
  let exchangeEnteredResolve;
  const exchangeEntered = new Promise((r) => {
    exchangeEnteredResolve = r;
  });
  let exchangeCount = 0;

  fakeAcct.state.onExchangePublicToken = async ({ publicToken }) => {
    if (publicToken === 'pt-during-reload') {
      exchangeCount += 1;
      exchangeEnteredResolve();
      await new Promise((r) => {
        releaseInFlightExchange = r;
      });
    }
  };

  fakeAcct.hosted.addResult(created.body.linkToken, {
    attemptId: 'att-during-reload',
    publicToken: 'pt-during-reload',
    finishedAt: clock.iso(),
  });

  // Start exchange on oldGen via tick(), wait until it is actively inside exchangePublicToken.
  const tickPromise = oldLinkSessions.tick({ force: true });
  await exchangeEntered;

  // Update settings to rotated secret and kick off runtime.reload() while exchange is in flight!
  runtime.store.update((s) => {
    s.plaid.secrets.production = rotatedSecret;
  });
  const reloadPromise = runtime.reload();
  // Give reload() a turn to enter pauseLinkWork() and wait on waitForInFlightExchange().
  await new Promise((r) => setImmediate(r));
  assert.equal(oldLinkSessions.isPaused, true);

  // Fire a POST /api/link/sessions RIGHT NOW (between reload's pause and swap).
  // It must wait until the swap finishes and be served by the NEW generation!
  const concurrentSessionPromise = postJson('/api/link/sessions', { acknowledgedSlot: true });
  let concurrentSettledEarly = false;
  concurrentSessionPromise.then(() => {
    concurrentSettledEarly = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(concurrentSettledEarly, false, 'session creation must wait across reload pause -> swap');

  // Now finish the in-flight exchange; once old generation's tick finishes, switch fake Plaid to rotatedSecret.
  releaseInFlightExchange();
  await tickPromise;
  fakeAcct.state.onExchangePublicToken = null;
  fakeAcct.account.productionSecret = rotatedSecret;

  const reloadRes = await reloadPromise;
  assert.equal(reloadRes.reloaded, true);
  assert.notEqual(runtime.current.id, oldGen.id);
  assert.equal(exchangeCount, 1);

  const concurrentSession = await concurrentSessionPromise;
  assert.equal(concurrentSession.status, 200);
  assert.notEqual(concurrentSession.body.sessionId, created.body.sessionId);

  // Old generation's poller is retired: calling tick() on it makes ZERO Plaid calls and ZERO DB access!
  assert.equal(oldLinkSessions.isRetired, true);
  const callsBeforeOldTick = fakeAcct.state.calls.length;
  await oldLinkSessions.tick({ force: true });
  assert.equal(fakeAcct.state.calls.length, callsBeforeOldTick, 'retired poller must never call Plaid');

  // Verify original connection from the in-flight exchange was stored and linked!
  const oldSessionStatus = await getJson(`/api/link/sessions/${created.body.sessionId}`);
  assert.equal(oldSessionStatus.status, 'linked');

  // Final session only being watched (created.body.sessionId) does NOT block leaving real mode once concurrentSession finishes!
  fakeAcct.hosted.addResult(concurrentSession.body.linkToken, {
    attemptId: 'att-concurrent',
    publicToken: 'pt-concurrent',
    finishedAt: clock.iso(),
  });
  await runtime.current.linkSessions.tick({ force: true });
  assert.equal((await getJson('/api/setup/plaid')).connections.pending, 0);

  // Now BOTH linked sessions still hold link_tokens (watch-only), yet leaving real mode IS ALLOWED!
  const toSandbox = await postJson('/api/setup/plaid/mode', { mode: 'sandbox' });
  assert.equal(toSandbox.status, 200);
  assert.equal(toSandbox.body.status.mode, 'sandbox');

  // Leaving practice mode with a Sandbox session in flight IS ALLOWED!
  const sbSession = await postJson('/api/link/sessions', {});
  assert.equal(sbSession.status, 200);
  const backToReal = await postJson('/api/setup/plaid/mode', { mode: 'real' });
  assert.equal(backToReal.status, 200);
  assert.equal(backToReal.body.status.mode, 'real');

  // Check diagnostics and logs contain zero link tokens, hosted URLs, public tokens, or access tokens!
  const { logs } = await captureLogs(async () => {
    const diag = await getJson('/api/diagnostics');
    const bundle = await (await fetch(`${base}/api/diagnostics/bundle.txt`)).text();
    const markers = [
      created.body.linkToken,
      created.body.url,
      concurrentSession.body.linkToken,
      concurrentSession.body.url,
      'pt-during-reload',
      'pt-concurrent',
      'access-production-pt-during-reload',
    ];
    assertNoCanaries(diag, { markers, label: '/api/diagnostics' });
    assertNoCanaries(bundle, { markers, label: '/api/diagnostics/bundle.txt' });
  });
  assertNoCanaries(logs.join('\n'), {
    markers: [created.body.linkToken, created.body.url, 'pt-during-reload'],
    label: 'logs',
  });
});

// --- 13. D5 / I15: in-flight createLinkToken cannot slip a real-bank session past reload's check ---

test('PR-08 (D5 / I15): an in-flight createLinkToken held alongside a sync cannot slip a real-bank session past a mode switch leaving real mode', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pr08-create-race-');
  const clock = makeClock(BASE_TIME);
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-create-race-1111',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });

  let holdSync = false;
  let syncEnteredResolve = null;
  const syncEntered = new Promise((r) => {
    syncEnteredResolve = r;
  });
  let releaseSync = null;

  let holdCreate = false;
  let createEnteredResolve = null;
  const createEntered = new Promise((r) => {
    createEnteredResolve = r;
  });
  let releaseCreate = null;

  const wrappedFactory = (cfg) => {
    const inner = fakeAcct.factory(cfg);
    const origSync = inner.syncTransactions.bind(inner);
    const origCreate = inner.createLinkToken.bind(inner);
    inner.syncTransactions = async (...args) => {
      if (holdSync) {
        holdSync = false;
        syncEnteredResolve?.();
        await new Promise((r) => {
          releaseSync = r;
        });
      }
      return origSync(...args);
    };
    inner.createLinkToken = async (...args) => {
      if (holdCreate) {
        holdCreate = false;
        createEnteredResolve?.();
        await new Promise((r) => {
          releaseCreate = r;
        });
      }
      return origCreate(...args);
    };
    return inner;
  };

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: wrappedFactory,
    now: clock.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });

  t.after(async () => {
    holdSync = false;
    holdCreate = false;
    releaseCreate?.();
    releaseSync?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  runtime.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.secrets.production = fakeAcct.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clock.iso();
    s.plaid.verifiedAt.production = clock.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clock.iso();
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;

  // Seed one active production connection so POST /api/sync enters syncTransactions.
  runtime.current.db
    .prepare(
      `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status)
       VALUES ('plaid', 'production', 'item-sync-hold', 'tok-sync-hold', 'Hold Bank', 'active')`
    )
    .run();

  const postJson = async (p, body) => {
    const r = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, body: await r.json() };
  };

  // 1. Start a sync and hold it inside Plaid.
  holdSync = true;
  const syncPromise = postJson('/api/sync', {});
  await syncEntered;

  // 2. Start POST /api/link/sessions and hold it inside Plaid's createLinkToken.
  holdCreate = true;
  const createPromise = postJson('/api/link/sessions', { acknowledgedSlot: true });
  await createEntered;

  // 3. Request leaving real mode while BOTH sync and createLinkToken are in flight.
  const modeSwitchPromise = postJson('/api/setup/plaid/mode', { mode: 'sandbox' });
  await new Promise((r) => setTimeout(r, 40));

  // 4. Release createLinkToken first, then release the sync.
  releaseCreate();
  const createRes = await createPromise;
  assert.equal(createRes.status, 200);
  assert.ok(createRes.body.sessionId);

  releaseSync();
  const [syncRes, modeRes] = await Promise.all([syncPromise, modeSwitchPromise]);
  assert.equal(syncRes.status, 200);
  assert.equal(modeRes.status, 409, 'mode switch leaving real mode must be refused after in-flight create completes');
  assert.equal(modeRes.body.code, 'LINK_IN_PROGRESS');
  assert.equal(runtime.current.config.mode, 'real', 'app must remain in real mode rather than stranding a pending session');
  assert.equal(countPendingNewProductionSessions(runtime.current.db), 1);
});

// --- 14. D5: background exchange promises never reject unhandled and log only error types ---

test('PR-08 (D5): background exchange promises never produce unhandled rejections on stop or closed DB, and log only error type', { timeout: 15_000 }, async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // Part A: runtime.stop() while an exchange is in flight.
  const dir = mkTmpDir('pfd-pr08-stop-exch-');
  const clock = makeClock(BASE_TIME);
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-stop-exch-1111',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });
  let releaseExch = null;
  let exchEnteredResolve = null;
  const exchEntered = new Promise((r) => {
    exchEnteredResolve = r;
  });
  const loggedLines = [];

  fakeAcct.state.onExchangePublicToken = async () => {
    exchEnteredResolve?.();
    await new Promise((r) => {
      releaseExch = r;
    });
  };

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    now: clock.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: (...args) => loggedLines.push(args.join(' ')),
  });
  t.after(async () => {
    fakeAcct.state.onExchangePublicToken = null;
    releaseExch?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  runtime.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.secrets.production = fakeAcct.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clock.iso();
    s.plaid.verifiedAt.production = clock.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clock.iso();
  });

  await runtime.start();
  const created = await runtime.current.linkSessions.createSession({ acknowledgedSlot: true });
  assert.equal(created.statusCode, 200);
  fakeAcct.hosted.addResult(created.body.linkToken, {
    attemptId: 'att-stop-1',
    publicToken: 'pt-stop-1',
    finishedAt: clock.iso(),
  });

  const tickP = runtime.current.linkSessions.tick({ force: true });
  await exchEntered;
  const stopP = runtime.stop();
  await new Promise((r) => setTimeout(r, 50));
  releaseExch();
  await Promise.all([tickP, stopP]);

  // Verify stop() waited for the exchange to finish and store the bank (single exchange call, no lost token).
  const checkDb = openDatabase(path.join(dir, 'finance-production.db'));
  try {
    const savedSess = checkDb.prepare('SELECT status, result_connection_id FROM link_sessions WHERE id = ?').get(created.body.sessionId);
    assert.equal(savedSess?.status, 'linked', 'stop() must wait for an in-flight exchange so the session finishes linked');
    assert.ok(savedSess?.result_connection_id, 'stop() must let the in-flight exchange save the connection row');
  } finally {
    checkDb.close();
  }
  const stopExchanges = fakeAcct.state.calls.filter(([fn]) => fn === 'exchangePublicToken');
  assert.equal(stopExchanges.length, 1, 'public token must be exchanged exactly once');

  // Part B: direct closed-DB throw inside runExchangeForRow (never rejects unhandled; logs ONLY error type, not message!).
  const dbB = openDatabase(':memory:');
  const secretErrMsg = 'CANARY_DB_CLOSED_SECRET_DETAIL_99999';
  let releaseB = null;
  let enteredBResolve = null;
  const enteredB = new Promise((r) => {
    enteredBResolve = r;
  });
  const plaidB = {
    env: 'production',
    enabled: true,
    async exchangePublicToken() {
      enteredBResolve?.();
      await new Promise((r) => {
        releaseB = r;
      });
      return { itemId: 'item-closed-db', accessToken: 'tok-closed-db' };
    },
    async getLinkSession() {
      return { results: [], updates: [] };
    },
  };
  const serviceErrors = [];
  const svcB = createLinkSessionsService({
    db: dbB,
    plaid: plaidB,
    environment: 'production',
    now: clock.now,
    autoPoll: false,
    error: (...args) => serviceErrors.push(args.join(' ')),
  });
  t.after(() => {
    releaseB?.();
    svcB.retire();
    try {
      dbB.close();
    } catch {
      // Already closed.
    }
  });

  dbB
    .prepare(
      `INSERT INTO link_sessions
         (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
       VALUES ('sess-closed-db', 'production', 'new', 'att-closed', 'pt-closed', 'pending', ?, ?)`
    )
    .run(clock.iso(), new Date(clock.now() + 30 * MIN).toISOString());

  const retryP = svcB.tick({ force: true });
  await enteredB;
  // Close DB while exchange is in flight WITHOUT retiring, so saveTransaction throws a TypeError with a message.
  dbB.close();
  // Also make db.transaction throw a custom message on another check if needed; native SQLite throws TypeError("The database connection is not open").
  releaseB();
  await retryP.catch(() => {});
  await new Promise((r) => setImmediate(r));

  assert.equal(unhandled.length, 0, `expected 0 unhandled rejections, got: ${unhandled.map(String).join('; ')}`);
  assert.ok(serviceErrors.some((line) => line.includes('TypeError')), `expected error type logged, got: ${serviceErrors.join(' | ')}`);
  for (const line of serviceErrors) {
    assert.doesNotMatch(line, /not open/i, 'error log must only log the error type, never the error message');
    assert.doesNotMatch(line, new RegExp(secretErrMsg));
  }
});

// --- 15. Runtime onEnterMode() on start() AND on mode switch back to real, plus plaid_client & H6 update guard ---

test('PR-08 (I8 + H6 runtime): start() and mode switch invoke onEnterMode() to save pending results with plaid_client fingerprint, and update rows are never exchanged', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pr08-onenter-');
  const clock = makeClock(BASE_TIME);
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-onenter-5555',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: fakeAcct.factory,
    now: clock.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  runtime.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.secrets.production = fakeAcct.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clock.iso();
    s.plaid.verifiedAt.production = clock.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clock.iso();
  });

  // Seed finance-production.db BEFORE runtime.start():
  // 1) a pending `new` session holding a public_token (must be saved by start()'s onEnterMode)
  // 2) a made-up `update` session holding a public_token (must NEVER be exchanged per H6)
  const prodDbPath = path.join(dir, 'finance-production.db');
  const seedDb = openDatabase(prodDbPath);
  const expIso = new Date(clock.now() + 30 * MIN).toISOString();
  seedDb
    .prepare(
      `INSERT INTO link_sessions
         (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
       VALUES ('sess-on-start', 'production', 'new', 'att-on-start', 'pt-on-start', 'pending', ?, ?)`
    )
    .run(clock.iso(), expIso);
  seedDb
    .prepare(
      `INSERT INTO link_sessions
         (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
       VALUES ('sess-update-no-exch', 'production', 'update', 'att-upd', 'pt-update-never-exchange', 'pending', ?, ?)`
    )
    .run(clock.iso(), expIso);
  seedDb.close();

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;

  // 1. Verify runtime.start() ran initialGen.linkSessions.onEnterMode() and saved the bank with plaid_client!
  const startRow = runtime.current.db.prepare('SELECT * FROM link_sessions WHERE id = ?').get('sess-on-start');
  assert.equal(startRow.status, 'linked', 'runtime.start() must run onEnterMode() and save pending public_token');
  assert.ok(startRow.result_connection_id);
  const startConn = runtime.current.db
    .prepare('SELECT id, plaid_client FROM connections WHERE id = ?')
    .get(startRow.result_connection_id);
  assert.match(String(startConn?.plaid_client || ''), /^[0-9a-f]{12}$/, 'connection saved via session must record plaid_client fingerprint');

  // Verify H6: update session with a public_token was NEVER exchanged!
  const exchangedTokens = fakeAcct.state.calls
    .filter(([fn]) => fn === 'exchangePublicToken')
    .map(([, args]) => args.publicToken);
  assert.ok(exchangedTokens.includes('pt-on-start'));
  assert.ok(!exchangedTokens.includes('pt-update-never-exchange'), 'update sessions must never be exchanged (H6)');

  // 2. Switch to sandbox, seed a second pending `new` session in finance-production.db, then switch back to real!
  const toSandbox = await fetch(`${base}/api/setup/plaid/mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'sandbox' }),
  });
  assert.equal(toSandbox.status, 200);

  const seedDb2 = openDatabase(prodDbPath);
  seedDb2
    .prepare(
      `INSERT INTO link_sessions
         (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
       VALUES ('sess-on-reenter', 'production', 'new', 'att-on-reenter', 'pt-on-reenter', 'pending', ?, ?)`
    )
    .run(clock.iso(), expIso);
  seedDb2.close();

  const backToReal = await fetch(`${base}/api/setup/plaid/mode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'real' }),
  });
  assert.equal(backToReal.status, 200);

  const reenterRow = runtime.current.db.prepare('SELECT * FROM link_sessions WHERE id = ?').get('sess-on-reenter');
  assert.equal(reenterRow.status, 'linked', 'switching mode back to real must run nextGen.linkSessions.onEnterMode()');
  assert.ok(reenterRow.result_connection_id);
  const reenterConn = runtime.current.db
    .prepare('SELECT id, plaid_client FROM connections WHERE id = ?')
    .get(reenterRow.result_connection_id);
  assert.equal(reenterConn?.plaid_client, startConn.plaid_client);
});

// --- 16. Boundary precision: 1-min expiry grace, 30-min retry halves, pre-guard 401/415 no-store, client_id check ---

test('PR-08 (boundaries & headers): 1-min expiry grace, both halves of 30-min retry window, pre-guard 401/415 no-store, and checkReloadAllowed client_id refusal', { timeout: 15_000 }, async (t) => {
  // 1. 1-minute expiry grace (expires_at + 30s stays pending; expires_at + 61s becomes expired).
  const hGrace = createHarness();
  t.after(() => {
    hGrace.service.retire();
    hGrace.db.close();
  });
  const sGrace = await hGrace.service.createSession({ acknowledgedSlot: true });
  assert.equal(sGrace.statusCode, 200);
  hGrace.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + 30_000);
  await hGrace.service.tick({ force: true });
  assert.equal(
    hGrace.service.getSessionStatus(sGrace.body.sessionId).status,
    'pending',
    'session must stay pending during the 1-minute grace window after expires_at'
  );
  hGrace.clock.advance(31_000);
  await hGrace.service.tick({ force: true });
  assert.equal(
    hGrace.service.getSessionStatus(sGrace.body.sessionId).status,
    'expired',
    'session must expire once expires_at + EXPIRY_GRACE_MS has elapsed'
  );

  // 2. Both halves of the 30-minute retry window independently.
  const retryAcct = createFakePlaidAccount({
    clientId: 'client-retry-win-1111',
    sandboxSecret: 'sb-retry-1111',
    productionSecret: 'pr-retry-1111',
  });
  const hRetry = createHarness({
    plaid: retryAcct.factory({ env: 'production', clientId: 'client-retry-win-1111', secret: 'pr-retry-1111' }),
  });
  t.after(() => {
    hRetry.service.retire();
    hRetry.db.close();
  });
  const sEarly = await hRetry.service.createSession({ acknowledgedSlot: true });
  retryAcct.hosted.addResult(sEarly.body.linkToken, {
    attemptId: 'att-retry-early',
    publicToken: 'pt-retry-early',
    finishedAt: hRetry.clock.iso(),
  });
  retryAcct.state.onExchangePublicToken = async () => {
    throw new PlaidApiError('INTERNAL_SERVER_ERROR', 'temporary outage', 'API_ERROR', 'req-500-early');
  };
  // Advance to expires_at + 10 min (inside 30-min retry window) -> stays pending with saving: true!
  hRetry.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + 10 * MIN);
  await hRetry.service.tick({ force: true });
  const earlyMid = hRetry.service.getSessionStatus(sEarly.body.sessionId);
  assert.equal(earlyMid.status, 'pending');
  assert.equal(earlyMid.saving, true);

  // Now clear outage (still inside 30-min window) -> retries and links!
  retryAcct.state.onExchangePublicToken = null;
  await hRetry.service.tick({ force: true });
  assert.equal(hRetry.service.getSessionStatus(sEarly.body.sessionId).status, 'linked');

  // Second session: advance past expires_at + 31 min (outside 30-min retry window) -> fails LINK_NOT_SAVED!
  const sLate = await hRetry.service.createSession({ acknowledgedSlot: true });
  retryAcct.hosted.addResult(sLate.body.linkToken, {
    attemptId: 'att-retry-late',
    publicToken: 'pt-retry-late',
    finishedAt: hRetry.clock.iso(),
  });
  retryAcct.state.onExchangePublicToken = async () => {
    throw new PlaidApiError('INTERNAL_SERVER_ERROR', 'temporary outage', 'API_ERROR', 'req-500-late');
  };
  hRetry.clock.advance(SESSION_LIFETIME_SECONDS * 1000 + LATE_SAVE_WINDOW_MS + MIN);
  await hRetry.service.tick({ force: true });
  const lateRow = hRetry.db.prepare('SELECT status, error_code, public_token, link_token FROM link_sessions WHERE id = ?').get(sLate.body.sessionId);
  assert.equal(lateRow.status, 'failed');
  assert.equal(lateRow.error_code, 'LINK_NOT_SAVED');
  assert.equal(lateRow.public_token, null);
  assert.equal(lateRow.link_token, null);

  // Also prove retryPendingExchange's OWN 30-minute check fails a stale pending-with-token row WITHOUT calling Plaid!
  retryAcct.state.onExchangePublicToken = null;
  const callsBeforeStaleRetry = retryAcct.state.calls.filter(([fn]) => fn === 'exchangePublicToken').length;
  hRetry.db
    .prepare(
      `INSERT INTO link_sessions
         (id, environment, kind, attempt_id, public_token, status, created_at, expires_at)
       VALUES ('sess-retry-stale-direct', 'production', 'new', 'att-stale-direct', 'pt-stale-direct', 'pending', ?, ?)`
    )
    .run(
      new Date(hRetry.clock.now() - (SESSION_LIFETIME_SECONDS * 1000 + LATE_SAVE_WINDOW_MS + 2 * MIN)).toISOString(),
      new Date(hRetry.clock.now() - (LATE_SAVE_WINDOW_MS + MIN)).toISOString()
    );
  await hRetry.service.tick({ force: true });
  const staleDirectRow = hRetry.db
    .prepare('SELECT status, error_code, public_token FROM link_sessions WHERE id = ?')
    .get('sess-retry-stale-direct');
  assert.equal(staleDirectRow.status, 'failed');
  assert.equal(staleDirectRow.error_code, 'LINK_NOT_SAVED');
  assert.equal(staleDirectRow.public_token, null);
  assert.equal(
    retryAcct.state.calls.filter(([fn]) => fn === 'exchangePublicToken').length,
    callsBeforeStaleRetry,
    'retryPendingExchange must not call Plaid past the 30-minute window'
  );

  // 3. Direct unit check of checkReloadAllowedForLinkSessions refusing a different client_id.
  const dbCheck = openDatabase(':memory:');
  t.after(() => dbCheck.close());
  dbCheck
    .prepare(
      `INSERT INTO link_sessions (id, environment, kind, status, created_at, expires_at)
       VALUES ('sess-client-check', 'production', 'new', 'pending', ?, ?)`
    )
    .run(new Date(BASE_TIME).toISOString(), new Date(BASE_TIME + 30 * MIN).toISOString());
  assert.throws(
    () =>
      checkReloadAllowedForLinkSessions(
        dbCheck,
        { mode: 'real', plaid: { clientId: 'client-aaa', secret: 'sec-1' } },
        { mode: 'real', plaid: { clientId: 'client-bbb', secret: 'sec-2' } }
      ),
    (err) => err.code === 'LINK_IN_PROGRESS'
  );
  // Same clientId with rotated secret is allowed.
  assert.doesNotThrow(() =>
    checkReloadAllowedForLinkSessions(
      dbCheck,
      { mode: 'real', plaid: { clientId: 'client-aaa', secret: 'sec-1' } },
      { mode: 'real', plaid: { clientId: 'client-aaa', secret: 'sec-2' } }
    )
  );

  // 4. Cache-Control: no-store on pre-guard 401 and 415 responses to /api/link/sessions and /api/link/sessions/:id/...
  const dirPub = mkTmpDir('pfd-pr08-nostore-');
  const rtPub = createRuntime({
    env: {
      PORT: '0',
      HOST: '127.0.0.1',
      WEB_PUBLIC_PORT: '0',
      WEB_PUBLIC_URL: 'https://dash.example.com',
      APP_PASSWORD: 'nostore-test-password-1234',
      SYNC_INTERVAL_HOURS: '0',
      UPDATE_CHECK: 'false',
    },
    loadDotenv: false,
    dataDir: dirPub,
    plaidFactory: createFakePlaidAccount().factory,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    await rtPub.stop();
    fs.rmSync(dirPub, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const pubAddrs = await rtPub.start();
  const pubBase = `http://127.0.0.1:${pubAddrs.public.port}`;
  const mainBase = `http://127.0.0.1:${pubAddrs.main.port}`;

  // Pre-guard 401 on collection and session subpath (unauthenticated GET on public port)
  const res401 = await fetch(`${pubBase}/api/link/sessions`);
  assert.equal(res401.status, 401);
  assert.equal(res401.headers.get('cache-control'), 'no-store');

  const res401Sub = await fetch(`${pubBase}/api/link/sessions/some-session-id`);
  assert.equal(res401Sub.status, 401);
  assert.equal(res401Sub.headers.get('cache-control'), 'no-store');

  // Pre-guard 415 on collection and session subpath (wrong Content-Type POST on local port)
  const res415 = await fetch(`${mainBase}/api/link/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'not-json',
  });
  assert.equal(res415.status, 415);
  assert.equal(res415.headers.get('cache-control'), 'no-store');

  const res415Sub = await fetch(`${mainBase}/api/link/sessions/some-session-id/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'not-json',
  });
  assert.equal(res415Sub.status, 415);
  assert.equal(res415Sub.headers.get('cache-control'), 'no-store');
});

// --- 17. PR-00 / H2 / D5: further result found by an in-flight check during reload is never dropped ---

test('PR-08 (PR-00 + H2 + D5): a further result returned while a check is held across a reload leaving real mode writes a pending child row, refuses with 409 LINK_IN_PROGRESS, and saves the second bank', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pr08-check-race-');
  const clock = makeClock(BASE_TIME);
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-check-race-1111',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });

  let holdGetLinkSession = false;
  let checkEnteredResolve = null;
  const checkEntered = new Promise((r) => {
    checkEnteredResolve = r;
  });
  let releaseCheck = null;

  const wrappedFactory = (cfg) => {
    const inner = fakeAcct.factory(cfg);
    const origGet = inner.getLinkSession.bind(inner);
    inner.getLinkSession = async (...args) => {
      if (holdGetLinkSession) {
        holdGetLinkSession = false;
        checkEnteredResolve?.();
        await new Promise((r) => {
          releaseCheck = r;
        });
      }
      return origGet(...args);
    };
    return inner;
  };

  let pauseEnteredResolve = null;
  const pauseEntered = new Promise((r) => {
    pauseEnteredResolve = r;
  });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    plaidFactory: wrappedFactory,
    linkGuard: {
      pauseLinkWork() {
        pauseEnteredResolve?.();
      },
    },
    now: clock.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    holdGetLinkSession = false;
    releaseCheck?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  runtime.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.secrets.production = fakeAcct.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clock.iso();
    s.plaid.verifiedAt.production = clock.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clock.iso();
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;
  const postJson = async (p, body) => {
    const r = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, body: await r.json() };
  };

  // 1. Create a real-bank session and link the FIRST bank so the session is `linked` and still watched.
  const created = await postJson('/api/link/sessions', { acknowledgedSlot: true });
  assert.equal(created.status, 200);
  fakeAcct.hosted.addResult(created.body.linkToken, {
    attemptId: 'att-bank-1',
    publicToken: 'pt-bank-1',
    finishedAt: clock.iso(),
  });
  await runtime.current.linkSessions.tick({ force: true });
  assert.equal(
    runtime.current.db.prepare('SELECT status FROM link_sessions WHERE id = ?').get(created.body.sessionId)?.status,
    'linked'
  );

  // 2. User finishes a SECOND bank at the same watched address. Start a poll check and hold it inside getLinkSession.
  fakeAcct.hosted.addResult(created.body.linkToken, {
    attemptId: 'att-bank-2',
    publicToken: 'pt-bank-2',
    finishedAt: clock.iso(),
  });
  holdGetLinkSession = true;
  const checkPromise = runtime.current.linkSessions.checkSession(created.body.sessionId);
  await checkEntered;

  // 3. Request leaving real mode while the check is actively asking Plaid, and wait until reload pauses link work.
  const modeSwitchPromise = postJson('/api/setup/plaid/mode', { mode: 'sandbox' });
  await pauseEntered;
  assert.equal(runtime.current.linkSessions.isPaused, true, 'reload must have paused link work before we release the held check');

  // 4. Release the check: it must write the pending child row so LINK_IN_PROGRESS refuses leaving real mode!
  releaseCheck();
  await checkPromise;
  const modeRes = await modeSwitchPromise;
  assert.equal(modeRes.status, 409, 'leaving real mode must be refused when an in-flight check discovers a further bank result');
  assert.equal(modeRes.body.code, 'LINK_IN_PROGRESS');
  assert.equal(runtime.current.config.mode, 'real', 'app must remain in real mode so the second bank is never stranded');

  const childBeforeResume = runtime.current.db
    .prepare('SELECT id, status, public_token FROM link_sessions WHERE origin_id = ? AND attempt_id = ?')
    .get(created.body.sessionId, 'att-bank-2');
  assert.ok(childBeforeResume, 'further result must be saved as a child row rather than dropped');
  assert.equal(childBeforeResume.status, 'pending');
  assert.equal(childBeforeResume.public_token, 'pt-bank-2');

  // 5. Next poll tick after reload resumes saves the second bank!
  await runtime.current.linkSessions.tick({ force: true });
  const childAfterTick = runtime.current.db
    .prepare('SELECT status, result_connection_id FROM link_sessions WHERE id = ?')
    .get(childBeforeResume.id);
  assert.equal(childAfterTick.status, 'linked');
  assert.ok(childAfterTick.result_connection_id);
  const totalConns = runtime.current.db
    .prepare(`SELECT COUNT(*) FROM connections WHERE provider = 'plaid' AND environment = 'production'`)
    .pluck()
    .get();
  assert.equal(totalConns, 2, 'both banks linked at the reused address must be saved');
});

// --- 18. Issue #64: stop pauses link work, keeps DB open for slow exchange within stopExchangeWaitMs, and logs late post-stop exchange safely ---

test('PR-08 (#64): stop pauses link work, saves slow exchanges within stopExchangeWaitMs without post-sync, and logs post-stop exchange without leaking access token', { timeout: 15_000 }, async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  // Part A: slow exchange exceeding stopSyncWaitMs (60ms) but finishing inside stopExchangeWaitMs (500ms)
  // is still saved to SQLite cleanly, stop pauses link work immediately, and post-link sync is skipped.
  const dirA = mkTmpDir('pfd-pr08-64-save-');
  const clockA = makeClock(BASE_TIME);
  const fakeA = createFakePlaidAccount({
    clientId: 'client-64-save-1111',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });
  let releaseExchA = null;
  let exchEnteredAResolve = null;
  const exchEnteredA = new Promise((r) => {
    exchEnteredAResolve = r;
  });
  let syncCallsA = 0;

  fakeA.state.onExchangePublicToken = async () => {
    exchEnteredAResolve?.();
    await new Promise((r) => {
      releaseExchA = r;
    });
  };

  const rtA = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dirA,
    stopSyncWaitMs: 60,
    stopExchangeWaitMs: 500,
    plaidFactory: (cfg) => {
      const inner = fakeA.factory(cfg);
      const origSync = inner.syncTransactions.bind(inner);
      inner.syncTransactions = async (...args) => {
        syncCallsA += 1;
        return origSync(...args);
      };
      return inner;
    },
    now: clockA.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    releaseExchA?.();
    await rtA.stop();
    fs.rmSync(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  rtA.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeA.account.clientId;
    s.plaid.secrets.sandbox = fakeA.account.sandboxSecret;
    s.plaid.secrets.production = fakeA.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clockA.iso();
    s.plaid.verifiedAt.production = clockA.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clockA.iso();
  });

  await rtA.start();
  const linkSvcA = rtA.current.linkSessions;
  const createdA = await linkSvcA.createSession({ acknowledgedSlot: true });
  assert.equal(createdA.statusCode, 200);
  fakeA.hosted.addResult(createdA.body.linkToken, {
    attemptId: 'att-64-slow-save',
    publicToken: 'pt-64-slow-save',
    finishedAt: clockA.iso(),
  });

  const tickA = linkSvcA.tick({ force: true });
  await exchEnteredA;
  const stopPA = rtA.stop();

  // Wait past stopSyncWaitMs (60ms) while still inside stopExchangeWaitMs (500ms).
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(linkSvcA.isPaused, true, 'stop() must pause link work while waiting for exchanges');
  const getCallsBeforeTickDuringStop = fakeA.state.calls.filter(([fn]) => fn === 'getLinkSession').length;
  await linkSvcA.tick({ force: true });
  assert.equal(
    fakeA.state.calls.filter(([fn]) => fn === 'getLinkSession').length,
    getCallsBeforeTickDuringStop,
    'paused link work during stop must not start new Plaid checks'
  );

  // Release exchange at ~120ms (> stopSyncWaitMs, < stopExchangeWaitMs) -> saved!
  releaseExchA();
  await Promise.all([tickA, stopPA]);

  const verifyDbA = openDatabase(path.join(dirA, 'finance-production.db'));
  try {
    const row = verifyDbA.prepare('SELECT status, result_connection_id FROM link_sessions WHERE id = ?').get(createdA.body.sessionId);
    assert.equal(row?.status, 'linked', 'slow exchange finishing inside stopExchangeWaitMs must be saved');
    assert.ok(row?.result_connection_id, 'connection row must be saved before DB closes');
  } finally {
    verifyDbA.close();
  }
  assert.equal(syncCallsA, 0, 'post-link sync must be skipped during shutdown once the connection is persisted');

  // Part B: exchange answering AFTER stopExchangeWaitMs logs "exchange finished after stop"
  // and NEVER prints the access token or public token.
  const dirB = mkTmpDir('pfd-pr08-64-late-');
  const clockB = makeClock(BASE_TIME);
  const fakeB = createFakePlaidAccount({
    clientId: 'client-64-late-2222',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });
  const lateAccessCanary = 'access-production-late-stop-secret-77777';
  const latePubCanary = 'pt-late-stop-canary-77777';
  let releaseExchB = null;
  let exchEnteredBResolve = null;
  const exchEnteredB = new Promise((r) => {
    exchEnteredBResolve = r;
  });
  const errLogsB = [];

  const rtB = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dirB,
    stopSyncWaitMs: 30,
    stopExchangeWaitMs: 60,
    plaidFactory: (cfg) => {
      const inner = fakeB.factory(cfg);
      inner.exchangePublicToken = async () => {
        exchEnteredBResolve?.();
        await new Promise((r) => {
          releaseExchB = r;
        });
        return { accessToken: lateAccessCanary, itemId: 'item-late-stop-77777' };
      };
      return inner;
    },
    now: clockB.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: (...args) => errLogsB.push(args.join(' ')),
  });
  t.after(async () => {
    releaseExchB?.();
    await rtB.stop();
    fs.rmSync(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  rtB.store.update((s) => {
    s.mode = 'real';
    s.plaid.clientId = fakeB.account.clientId;
    s.plaid.secrets.sandbox = fakeB.account.sandboxSecret;
    s.plaid.secrets.production = fakeB.account.productionSecret;
    s.plaid.verifiedAt.sandbox = clockB.iso();
    s.plaid.verifiedAt.production = clockB.iso();
    s.plaid.plan = 'trial';
    s.plaid.liveSince = clockB.iso();
  });

  await rtB.start();
  const createdB = await rtB.current.linkSessions.createSession({ acknowledgedSlot: true });
  assert.equal(createdB.statusCode, 200);
  fakeB.hosted.addResult(createdB.body.linkToken, {
    attemptId: 'att-late-stop',
    publicToken: latePubCanary,
    finishedAt: clockB.iso(),
  });

  const tickB = rtB.current.linkSessions.tick({ force: true });
  await exchEnteredB;
  await rtB.stop();

  // Now release the late exchange AFTER stop() has retired linkSessions and closed the DB.
  releaseExchB();
  await tickB;
  await new Promise((r) => setImmediate(r));

  assert.ok(
    errLogsB.some((line) => line.includes('exchange finished after stop')),
    `expected "exchange finished after stop" log line, got: ${JSON.stringify(errLogsB)}`
  );
  const allLogsB = errLogsB.join('\n');
  assert.equal(allLogsB.includes(lateAccessCanary), false, 'late post-stop log must NEVER include the access token');
  assert.equal(allLogsB.includes(latePubCanary), false, 'late post-stop log must NEVER include the public token');
  assert.deepEqual(unhandled, [], 'no unhandled rejections allowed');
});

// --- 19. Issue #64: queued createSession hands off cleanly across an allowed reload, and reload bounds wait for hung link work ---

test('PR-08 (#64): queued createSession succeeds across an allowed reload (no 503), and reload times out cleanly when link work hangs', { timeout: 15_000 }, async (t) => {
  const dir = mkTmpDir('pfd-pr08-64-r2-');
  const clock = makeClock(BASE_TIME);
  const fakeAcct = createFakePlaidAccount({
    clientId: 'client-64-r2-3333',
    sandboxSecret: CANARIES.plaidSandboxSecret,
    productionSecret: CANARIES.plaidProductionSecret,
  });

  let holdCreate = false;
  let createEnteredResolve = null;
  const createEntered = new Promise((r) => {
    createEnteredResolve = r;
  });
  let releaseCreate = null;

  let holdCheck = false;
  let checkEnteredResolve = null;
  const checkEntered = new Promise((r) => {
    checkEnteredResolve = r;
  });
  let releaseCheck = null;

  let pauseResolve = null;
  const nextPause = () =>
    new Promise((r) => {
      pauseResolve = r;
    });

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    reloadLinkWaitMs: 120,
    plaidFactory: (cfg) => {
      const inner = fakeAcct.factory(cfg);
      const origCreate = inner.createLinkToken.bind(inner);
      const origGet = inner.getLinkSession.bind(inner);
      inner.createLinkToken = async (...args) => {
        if (holdCreate) {
          holdCreate = false;
          createEnteredResolve?.();
          await new Promise((r) => {
            releaseCreate = r;
          });
        }
        return origCreate(...args);
      };
      inner.getLinkSession = async (...args) => {
        if (holdCheck) {
          holdCheck = false;
          checkEnteredResolve?.();
          await new Promise((r) => {
            releaseCheck = r;
          });
        }
        return origGet(...args);
      };
      return inner;
    },
    linkGuard: {
      pauseLinkWork() {
        const fn = pauseResolve;
        pauseResolve = null;
        fn?.();
      },
    },
    now: clock.now,
    autoPollLinkSessions: false,
    log: () => {},
    warn: () => {},
    error: () => {},
  });
  t.after(async () => {
    releaseCreate?.();
    releaseCheck?.();
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  runtime.store.update((s) => {
    s.mode = 'sandbox';
    s.plaid.clientId = fakeAcct.account.clientId;
    s.plaid.secrets.sandbox = fakeAcct.account.sandboxSecret;
    s.plaid.verifiedAt.sandbox = clock.iso();
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;
  const postJson = async (p, body) => {
    const r = await fetch(`${base}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, body: await r.json() };
  };

  // Part A: Request A is inside createLinkToken, Request B queues behind it on oldGen's createQueue,
  // then an allowed reload starts -> after swap, Request B hands off to nextGen and returns 200 (never 503)!
  holdCreate = true;
  const reqA = postJson('/api/link/sessions', {});
  await createEntered;

  const genBefore = runtime.current;
  const reqB = postJson('/api/link/sessions', {});
  // Wait until Request B has entered genBefore's HTTP handler (queued on createQueue).
  const waitInFlightDeadline = Date.now() + 2000;
  while (genBefore.inFlight < 2 && Date.now() < waitInFlightDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(genBefore.inFlight, 2, 'second create request must be queued inside oldGen before reload pauses dispatch');

  const paused1 = nextPause();
  const reloadP = runtime.reload({ force: true });
  await paused1;

  releaseCreate();
  const [resA, resB, reloadRes] = await Promise.all([reqA, reqB, reloadP]);
  assert.equal(resA.status, 200);
  assert.equal(reloadRes.reloaded, true);
  assert.equal(resB.status, 200, 'queued create behind another create during an allowed reload must hand off to nextGen instead of returning 503');
  assert.equal(resB.body.sessionId, resA.body.sessionId, 'queued create must reuse the newly created session');

  // Part B: Reload bounds its wait for hung link work via reloadLinkWaitMs, leaves current generation
  // untouched, resumes link work, and lets the delayed check finish cleanly afterwards.
  holdCheck = true;
  const hungCheck = runtime.current.linkSessions.checkSession(resA.body.sessionId);
  await checkEntered;

  const genIdBeforeTimeout = runtime.current.id;
  const t0 = Date.now();
  await assert.rejects(
    () => runtime.reload({ force: true }),
    (err) => err?.code === 'LINK_WAIT_TIMEOUT' && err?.statusCode === 503
  );
  assert.ok(Date.now() - t0 < 2000, 'reload must fail promptly when link work exceeds reloadLinkWaitMs');
  assert.equal(runtime.current.id, genIdBeforeTimeout, 'failed reload must keep current generation active');
  assert.equal(runtime.current.linkSessions.isPaused, false, 'link work must be resumed after reload timeout');

  releaseCheck();
  await hungCheck;
});




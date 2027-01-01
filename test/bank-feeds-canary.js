/**
 * Canary sweep inputs for connecting banks with SimpleFIN. `provider` is an
 * offline stand-in whose key carries a marker that must never leave the app.
 */
import { createSimpleFinClient } from '../src/providers/simplefin.js';
import { createFakeSimpleFin, FEED_SECRET, feedAccount, feedTxn, SETUP_TOKEN } from './fake-simplefin.js';

export { FEED_SECRET };

export function createCanaryBankFeed() {
  const fake = createFakeSimpleFin({
    accounts: [feedAccount('canary-feed-1', 'Canary checking (5151)', '88.40', [feedTxn('canary-t1', '2026-12-18', '-3.10', 'CANARY KIOSK')])],
  });
  return createSimpleFinClient({
    async fetchImpl(url, options) {
      fake.claimed = false; // the sweep pastes the same token more than once
      return fake.fetchImpl(url, options);
    },
  });
}

export function bankFeedRouteCases(currentDb) {
  return {
    'GET /api/setup/simplefin': { expectedStatus: 200 },
    'POST /api/setup/simplefin/connect': { expectedStatus: 200, body: { token: SETUP_TOKEN }, failBody: { token: 'not-a-token' } },
    'POST /api/setup/simplefin/accounts': {
      expectedStatus: 200,
      // Read when used: other routes swap the database, and the accounts are known once connected.
      get body() {
        const ids = currentDb().prepare('SELECT id FROM feed_accounts').pluck().all();
        return { accounts: ids.map((id) => ({ id, choice: 'new', kind: 'checking' })) };
      },
      failBody: { accounts: [] },
    },
  };
}

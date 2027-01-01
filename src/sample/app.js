/**
 * The dashboard filled with made-up data: the "look around with sample data"
 * visit, `npm run demo` and the live demo all build it here. It can never link
 * a bank and holds no keys. The caller supplies an empty, migrated database
 * that is separate from the real one.
 *
 * No Node-only imports: this also runs on Cloudflare and in the browser.
 */
import { createApp } from '../app.js';
import { PlaidApiError } from '../plaid/client.js';
import { createBankFeedRoutes, createBankFeeds } from '../services/bankFeeds.js';
import { seedDemo, seedSuggestion } from './seed.js';
import { createSampleSimpleFin } from './simplefin.js';

const ENVIRONMENT = 'sandbox';
export const SAMPLE_LINK_MESSAGE =
  'This is sample data, so linking a bank is turned off. Leave the sample data to connect your own bank.';

export function createSampleApp({
  db,
  linkMessage = SAMPLE_LINK_MESSAGE,
  allowedHosts = [],
  addressSuggest,
  routes = [],
  capabilities = {},
}) {
  seedDemo(db, { environment: ENVIRONMENT });
  seedSuggestion(db, { environment: ENVIRONMENT });
  const noLinking = async () => {
    throw new PlaidApiError('DEMO', linkMessage);
  };
  // "Sync now" finds nothing new, and linking is turned off.
  const plaid = {
    env: ENVIRONMENT,
    enabled: true,
    createLinkToken: noLinking,
    exchangePublicToken: noLinking,
    getInstitution: noLinking,
    getAccounts: async () => [],
    syncTransactions: async (accessToken, cursor) => ({
      added: [], modified: [], removed: [], nextCursor: cursor ?? 'demo', hasMore: false,
    }),
  };
  const linkRoutes = (app) => {
    app.post('/api/link/sessions', (req, res) => {
      res.status(502).json({ error: linkMessage, code: 'DEMO' });
    });
    app.get('/api/link/sessions', (req, res) => res.json({ recent: [] }));
  };
  let feedKey = null;
  const bankFeeds = createBankFeeds({
    db,
    provider: createSampleSimpleFin(),
    environment: ENVIRONMENT,
    mode: 'demo',
    readSecret: () => feedKey,
    saveSecret(key) {
      feedKey = key;
    },
  });
  return createApp({
    db,
    plaid,
    bankFeeds,
    mode: 'demo',
    allowedHosts,
    addressSuggest,
    routes: [linkRoutes, createBankFeedRoutes({ bankFeeds }), ...routes],
    capabilities: { linkSessions: true, ...capabilities },
  });
}

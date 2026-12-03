// `npm run demo`: the web dashboard filled with made-up data (the same data
// as the GitHub Pages demo, from demo/seed.js), for trying the design or
// taking screenshots. It never contacts Plaid or touches your real database:
// everything lives in memory and disappears when you stop it.
//
//   npm run demo            -> http://localhost:3300
//   DEMO_PORT=4000 npm run demo

import { openDatabase } from '../db/index.js';
import { createApp } from '../app.js';
import { PlaidApiError } from '../plaid/client.js';
import { seedDemo } from '../../demo/seed.js';

const port = Number(process.env.DEMO_PORT || 3300);

// A pretend bank link: "Sync now" finds nothing new, and linking is turned off.
const noLinking = async () => {
  throw new PlaidApiError('DEMO', 'Linking a real bank is turned off in demo mode. Run the real app to add banks.');
};
const demoPlaid = {
  env: 'sandbox',
  enabled: true,
  createLinkToken: noLinking,
  exchangePublicToken: noLinking,
  getInstitution: noLinking,
  getAccounts: async () => [],
  syncTransactions: async (accessToken, cursor) => ({ added: [], modified: [], removed: [], nextCursor: cursor ?? 'demo', hasMore: false }),
};

const db = openDatabase(':memory:');
seedDemo(db, { environment: demoPlaid.env });
createApp({ db, plaid: demoPlaid }).listen(port, '127.0.0.1', () => {
  console.log(`Demo dashboard (made-up data, nothing saved): http://localhost:${port}`);
});

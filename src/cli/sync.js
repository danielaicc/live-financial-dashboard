// Usage: npm run sync
// Pulls the latest balances and transactions for every linked account.
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { createPlaidClient } from '../plaid/client.js';
import { createSimpleFinClient } from '../providers/simplefin.js';
import { createBankFeeds } from '../services/bankFeeds.js';
import { syncAll } from '../services/sync.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const plaid = createPlaidClient(config.plaid);

const bankFeeds = createBankFeeds({
  db,
  provider: createSimpleFinClient(),
  environment: config.plaid.env,
  mode: config.mode,
  readSecret: () => config.simplefin.accessUrl,
  saveSecret() {},
});
const results = [...(await syncAll(db, plaid)), ...(await bankFeeds.sync())];
if (!config.plaid.enabled && results.length === 0) {
  console.log('No bank is connected, so there is nothing to sync. Open Banks & sync in the dashboard to connect one (see docs/SIMPLEFIN.md and docs/PLAID.md).');
} else if (results.length === 0) {
  console.log(`No ${config.plaid.env} accounts linked yet. Start the app with "npm start" and click "Add account".`);
}
let failed = 0;
for (const r of results) {
  if (r.ok) {
    console.log(`Connection ${r.connectionId}: ${r.accounts} account${r.accounts === 1 ? '' : 's'}, +${r.added} new, ${r.modified} updated, ${r.removed} removed${r.note ? `. ${r.note}` : ''}`);
  } else {
    failed++;
    console.log(`Connection ${r.connectionId}: ${r.status} - ${r.errorCode ?? ''} ${r.error}`);
  }
}
db.close();
process.exitCode = failed ? 1 : 0;

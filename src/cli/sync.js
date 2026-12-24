// Usage: npm run sync
// Pulls the latest balances and transactions for every linked account.
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { createPlaidClient } from '../plaid/client.js';
import { syncAll } from '../services/sync.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const plaid = createPlaidClient(config.plaid);

const results = await syncAll(db, plaid);
if (!config.plaid.enabled) {
  console.log('Plaid is not set up, so there is nothing to sync. Open Banks & sync in the dashboard to set up Plaid (see docs/PLAID.md).');
} else if (results.length === 0) {
  console.log(`No ${config.plaid.env} accounts linked yet. Start the app with "npm start" and click "Add account".`);
}
let failed = 0;
for (const r of results) {
  if (r.ok) {
    console.log(`Connection ${r.connectionId}: ${r.accounts} account${r.accounts === 1 ? '' : 's'}, +${r.added} new, ${r.modified} updated, ${r.removed} removed`);
  } else {
    failed++;
    console.log(`Connection ${r.connectionId}: ${r.status} - ${r.errorCode ?? ''} ${r.error}`);
  }
}
db.close();
process.exitCode = failed ? 1 : 0;

// Usage: npm run status
// Prints linked connections, account balances and the transaction count.
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { listConnections, productionConnectionsUsed } from '../services/connections.js';
import { cashSummary, listAccounts } from '../services/queries.js';
import { manualEntriesSummary } from '../services/manualEntries.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const env = config.plaid.env;
const money = (c) => (c == null ? '—' : (c / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' }));

console.log(`Plaid: ${config.plaid.enabled ? env : 'off (bank files only)'}`);
console.log(`Database: ${config.databasePath}`);
const limit = config.plaid.enabled ? config.plaid.connectionLimit : 0;
console.log(`Real bank logins linked through Plaid: ${productionConnectionsUsed(db)}${limit ? ` of ${limit}` : ''}\n`);

for (const c of listConnections(db, env)) {
  console.log(`[${c.id}] ${c.institution_name ?? 'Unknown bank'}: ${c.status}, ${c.account_count} account${c.account_count === 1 ? '' : 's'}, last sync ${c.last_synced_at ?? 'never'}`);
  if (c.last_error_code) console.log(`     last error: ${c.last_error_code}`);
}

const accounts = listAccounts(db, env);
console.log('');
for (const a of accounts) {
  console.log(`${(a.institution_name ?? '').padEnd(20)} ${`${a.name} ${a.mask ? `…${a.mask}` : ''}`.padEnd(36)} ${a.kind.padEnd(9)} ${money(a.current_cents)}`);
}
const s = cashSummary(accounts);
const txCount = db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
console.log(`\nCash ${money(s.cashCents)}   Card/loan debt ${money(s.debtCents)}   Net ${money(s.netCashCents)}`);
console.log(`Transactions stored: ${txCount}`);
const m = manualEntriesSummary(db);
if (m.entryCount) {
  console.log(`\nLoans and gifts: ${m.entryCount} ${m.entryCount === 1 ? 'entry' : 'entries'}. Still owed on loans ${money(m.loansOutstandingCents)}, gifts received ${money(m.giftsTotalCents)}`);
  for (const p of m.byCounterparty) {
    console.log(`  ${p.counterparty}: owe ${money(p.outstandingCents)}, repaid ${money(p.repaidCents)}, gifts ${money(p.giftsCents)}`);
  }
}
db.close();

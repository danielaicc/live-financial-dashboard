import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { addPlaidConnection } from '../src/services/connections.js';
import { syncConnection, syncAll } from '../src/services/sync.js';
import { listAccounts, cashSummary, listTransactions } from '../src/services/queries.js';
import { createFakePlaid, plaidError, txn } from './fake-plaid.js';

async function setup() {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid();
  const connectionId = await addPlaidConnection(db, plaid, 'public-1');
  return { db, plaid, connectionId };
}

const now = new Date(2026, 9, 20, 12, 0, 0);

test('first sync saves accounts, balances (in cents) and transactions', async () => {
  const { db, plaid, connectionId } = await setup();
  plaid.pages.set(null, {
    added: [txn('t1'), txn('t2', { amount: -2500, name: 'Payroll', merchant_name: null })],
    nextCursor: 'c1',
    hasMore: false,
  });

  const result = await syncConnection(db, plaid, connectionId, { now });
  assert.equal(result.ok, true);
  assert.equal(result.accounts, 2);
  assert.equal(result.added, 2);

  const accounts = listAccounts(db, 'sandbox');
  const checking = accounts.find((a) => a.mask === '0000');
  const card = accounts.find((a) => a.mask === '3333');
  assert.equal(checking.kind, 'asset');
  assert.equal(checking.current_cents, 110025);
  assert.equal(checking.available_cents, 100025);
  assert.equal(checking.balance_date, '2026-10-20');
  assert.equal(card.kind, 'liability');
  assert.equal(card.current_cents, 41010);
  assert.equal(card.credit_limit_cents, 200000);

  assert.deepEqual(cashSummary(accounts), { cashCents: 110025, debtCents: 41010, netCashCents: 69015 });

  const txns = listTransactions(db, 'sandbox');
  const coffee = txns.find((t) => t.description === 'Purchase t1');
  const payroll = txns.find((t) => t.description === 'Payroll');
  assert.equal(coffee.amount_cents, -1250, 'money out is negative');
  assert.equal(coffee.category_primary, 'FOOD_AND_DRINK');
  assert.equal(payroll.amount_cents, 250000, 'money in is positive');

  const conn = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
  assert.equal(conn.sync_cursor, 'c1');
  assert.equal(conn.status, 'active');
  assert.equal(conn.institution_name, 'Chase');
  assert.equal(conn.environment, 'sandbox');
});

test('later syncs continue from the cursor and apply modified and removed transactions', async () => {
  const { db, plaid, connectionId } = await setup();
  plaid.pages.set(null, { added: [txn('t1', { pending: true }), txn('t2')], nextCursor: 'c1', hasMore: false });
  await syncConnection(db, plaid, connectionId, { now });

  plaid.pages.set('c1', {
    added: [txn('t3', { pending_transaction_id: 't1', amount: 13 })],
    modified: [txn('t2', { amount: 20 })],
    removed: [{ transaction_id: 't1' }],
    nextCursor: 'c2',
    hasMore: false,
  });
  const result = await syncConnection(db, plaid, connectionId, { now });
  assert.deepEqual([result.added, result.modified, result.removed], [1, 1, 1]);

  const byId = Object.fromEntries(
    db.prepare('SELECT provider_transaction_id id, amount_cents, pending FROM transactions').all().map((t) => [t.id, t])
  );
  assert.equal(byId.t1, undefined, 'pending transaction replaced by posted one');
  assert.equal(byId.t2.amount_cents, -2000);
  assert.equal(byId.t3.amount_cents, -1300);
  assert.deepEqual(plaid.calls.filter((c) => c[0] === 'syncTransactions').map((c) => c[1]), [null, 'c1']);
});

test('reads every page before saving, and syncing twice does not duplicate', async () => {
  const { db, plaid, connectionId } = await setup();
  plaid.pages.set(null, { added: [txn('t1')], nextCursor: 'p1', hasMore: true });
  plaid.pages.set('p1', { added: [txn('t2'), txn('t3')], nextCursor: 'p2', hasMore: false });
  const result = await syncConnection(db, plaid, connectionId, { now });
  assert.equal(result.added, 3);

  await syncConnection(db, plaid, connectionId, { now });
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 3);
  assert.equal(db.prepare('SELECT COUNT(*) FROM balance_snapshots').pluck().get(), 2, 'one snapshot per account per day');
});

test('restarts pagination when Plaid reports data changed mid-sync', async () => {
  const { db, plaid, connectionId } = await setup();
  plaid.pages.set(null, { added: [txn('t1')], nextCursor: 'p1', hasMore: true });
  plaid.pages.set('p1', { added: [txn('t2')], nextCursor: 'p2', hasMore: false });
  // First page succeeds, second page fails, then a clean restart from the saved cursor.
  plaid.errors.syncTransactions = [null, plaidError('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION')];

  const result = await syncConnection(db, plaid, connectionId, { now });
  assert.equal(result.ok, true);
  assert.equal(result.added, 2);
  assert.deepEqual(plaid.calls.filter((c) => c[0] === 'syncTransactions').map((c) => c[1]), [null, 'p1', null, 'p1']);
});

test('a login problem marks the connection as needing reauth and keeps existing data', async () => {
  const { db, plaid, connectionId } = await setup();
  plaid.pages.set(null, { added: [txn('t1')], nextCursor: 'c1', hasMore: false });
  await syncConnection(db, plaid, connectionId, { now });

  plaid.errors.getAccounts = [plaidError('ITEM_LOGIN_REQUIRED')];
  const result = await syncConnection(db, plaid, connectionId, { now });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'needs_reauth');

  const conn = db.prepare('SELECT * FROM connections WHERE id = ?').get(connectionId);
  assert.equal(conn.status, 'needs_reauth');
  assert.equal(conn.last_error_code, 'ITEM_LOGIN_REQUIRED');
  assert.equal(conn.sync_cursor, 'c1', 'cursor unchanged so nothing is lost');
  assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 1);

  const runs = db.prepare('SELECT status, error_code FROM sync_runs ORDER BY id').all();
  assert.deepEqual(runs.map((r) => r.status), ['ok', 'error']);

  // Next good sync clears the error.
  await syncConnection(db, plaid, connectionId, { now });
  assert.equal(db.prepare('SELECT status FROM connections WHERE id = ?').pluck().get(connectionId), 'active');
});

test('syncAll only touches connections for the current Plaid environment', async () => {
  const { db, plaid } = await setup();
  const prodPlaid = createFakePlaid({ env: 'production' });
  await addPlaidConnection(db, prodPlaid, 'public-prod');

  const results = await syncAll(db, plaid, { now });
  assert.equal(results.length, 1);
  assert.equal(prodPlaid.calls.filter((c) => c[0] === 'getAccounts').length, 0);
});

test('migrations are applied once and re-opening is safe', async () => {
  const db = openDatabase(':memory:');
  const { migrate } = await import('../src/db/index.js');
  migrate(db);
  assert.deepEqual(db.prepare('SELECT name FROM schema_migrations').pluck().all(), [
    '001_initial.sql',
    '002_manual_entries.sql',
    '003_cards_and_interest.sql',
    '004_imports.sql',
    '005_file_accounts.sql',
    '006_connection_plaid_client.sql',
    '007_link_sessions.sql',
    '008_personal_assets.sql',
    '009_credit_profile.sql',
    '010_connection_nickname.sql',
    '011_upcoming_payments.sql',
    '012_file_balances.sql',
    '013_corrections.sql',
    '014_loan_details.sql',
    '015_bank_feeds.sql',
    '016_budgets.sql',
    '017_ai_suggestions.sql',
    '018_holdings.sql',
    '019_goals.sql',
    '020_people.sql',
  ]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp/server.js';
import { addFileAccount } from '../src/services/accounts.js';
import { PORTABLE_TABLES, exportPortableSnapshot, restorePortableSnapshot } from '../src/services/backupPortable.js';
import { addPlaidConnection } from '../src/services/connections.js';
import {
  addTransaction,
  confirmCategories,
  correctTransaction,
  deleteRule,
  deleteTransaction,
  listChanges,
  listRules,
  orderRules,
  previewRule,
  resetCategory,
  saveRule,
  suggestMatch,
  toCheck,
  undoChange,
  updateTransaction,
} from '../src/services/corrections.js';
import { commitImport, planImport, readFile, undoImport } from '../src/services/imports.js';
import { overview, report, reportCsv } from '../src/services/reports.js';
import { syncConnection } from '../src/services/sync.js';
import { createFakePlaid, txn } from './fake-plaid.js';

const ENV = 'sandbox';
const TODAY = '2026-10-31';
const GROCERIES = 'FOOD_AND_DRINK_GROCERIES';
const shopping = { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_SUPERSTORES' };
const costco = (id, over = {}) => txn(id, { name: `COSTCO WHSE #${id}`, merchant_name: 'Costco', amount: 100, personal_finance_category: shopping, ...over });

async function setup(added) {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid();
  plaid.pages.set(null, { added, nextCursor: 'c1', hasMore: false });
  const connectionId = await addPlaidConnection(db, plaid, 'public-1');
  await syncConnection(db, plaid, connectionId);
  const id = (providerId) => db.prepare('SELECT id FROM transactions WHERE provider_transaction_id = ?').pluck().get(providerId);
  const row = (providerId) => report(db, ENV, { limit: 1000 }).transactions.find((t) => t.id === id(providerId));
  const next = async (page, cursor) => {
    plaid.pages.set(cursor, { added: [], modified: [], removed: [], nextCursor: `${cursor}+`, hasMore: false, ...page });
    const r = await syncConnection(db, plaid, connectionId);
    assert.equal(r.ok, true, r.error);
  };
  const spent = () => Object.fromEntries(report(db, ENV, { detailed: true }).by_category.map((c) => [c.category, c.spending_cents]));
  return { db, id, row, next, spent, plaid };
}

test('correcting one transaction changes reports, the overview, the CSV and AI answers, and survives a sync', async () => {
  const { db, id, row, next, spent } = await setup([costco('a'), costco('b')]);
  const r = correctTransaction(db, ENV, id('a'), { category: GROCERIES, note: 'Party food' });
  assert.equal(r.transaction.category_detailed, GROCERIES);
  assert.equal(r.transaction.category_source, 'you');
  assert.deepEqual(spent(), { [GROCERIES]: 10000, GENERAL_MERCHANDISE_SUPERSTORES: 10000 });
  assert.equal(row('b').category_primary, 'GENERAL_MERCHANDISE', 'other transactions stay as they were');

  const cats = overview(db, ENV, { month: '2026-10', today: TODAY }).categories.map((c) => c.category).sort();
  assert.deepEqual(cats, ['FOOD_AND_DRINK', 'GENERAL_MERCHANDISE']);
  assert.match(reportCsv(db, ENV, {}), /Costco,Food and drink,FOOD_AND_DRINK_GROCERIES,spending,-100\.00,,Party food/);
  assert.equal(report(db, ENV, { text: 'party' }).transactions.length, 1, 'notes are found by search');
  assert.equal(report(db, ENV, { category: GROCERIES }).transactions.length, 1);

  // The same answer through the AI tools.
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const ai = await createMcpServer({ db, environment: ENV });
  await Promise.all([ai.connect(a), client.connect(b)]);
  const found = await client.callTool({ name: 'search_transactions', arguments: { category: GROCERIES } });
  assert.equal(found.structuredContent.match_count, 1);
  await client.close();

  // The bank changes its mind; the correction stays and the bank's new value is kept beside it.
  await next({ modified: [costco('a', { amount: 110, personal_finance_category: { primary: 'TRAVEL', detailed: 'TRAVEL_FLIGHTS' } })] }, 'c1');
  assert.equal(row('a').category_detailed, GROCERIES);
  assert.equal(row('a').amount_cents, -11000);
  assert.equal(row('a').note, 'Party food');
  assert.equal(resetCategory(db, ENV, id('a')).transaction.category_detailed, 'TRAVEL_FLIGHTS');
});

test('corrections move from a pending transaction to the posted one that replaces it', async () => {
  const { db, id, row, plaid, next } = await setup([costco('p', { pending: true })]);
  correctTransaction(db, ENV, id('p'), { category: GROCERIES, merchant_name: 'Big shop', note: 'hi' });
  // The removal can arrive on an earlier page of the same sync than the posted copy.
  plaid.pages.set('c2', { added: [costco('p2', { pending_transaction_id: 'p' })], nextCursor: 'c3', hasMore: false });
  await next({ removed: [{ transaction_id: 'p' }], nextCursor: 'c2', hasMore: true }, 'c1');
  assert.equal(id('p'), undefined);
  const posted = row('p2');
  assert.deepEqual([posted.category_detailed, posted.merchant_name, posted.note], [GROCERIES, 'Big shop', 'hi']);
});

test('"always do this" covers past and future transactions; a choice by hand wins; undo puts it all back', async () => {
  const { db, id, row, next, spent } = await setup([costco('a'), costco('b'), costco('c'), txn('coffee')]);
  correctTransaction(db, ENV, id('c'), { category: 'GENERAL_MERCHANDISE_ELECTRONICS' });
  const before = spent();

  const rule = { match_field: 'merchant', match_value: 'costco', category: GROCERIES };
  const preview = previewRule(db, ENV, rule);
  assert.deepEqual([preview.matched, preview.will_change, preview.kept_by_hand], [3, 2, 1]);
  assert.equal(preview.changes[0].after.category, 'Groceries');
  assert.deepEqual(spent(), before, 'a preview saves nothing');

  const saved = correctTransaction(db, ENV, id('a'), { category: GROCERIES, rule: { match_field: 'merchant', match_value: 'Costco' } });
  assert.equal(saved.changed_by_rules, 2);
  assert.equal(row('a').category_source, 'rule');
  assert.equal(row('b').category_detailed, GROCERIES);
  assert.equal(row('c').category_detailed, 'GENERAL_MERCHANDISE_ELECTRONICS');
  assert.equal(row('coffee').category_detailed, 'FOOD_AND_DRINK_COFFEE');

  await next({ added: [costco('new')] }, 'c1');
  assert.equal(row('new').category_detailed, GROCERIES);

  // One transaction can opt out of the rule.
  assert.equal(resetCategory(db, ENV, id('b')).transaction.category_primary, 'GENERAL_MERCHANDISE');
  assert.throws(() => undoChange(db, 999), /no longer/);
  undoChange(db, saved.change_id);
  assert.equal(listRules(db).length, 0);
  assert.equal(row('a').category_primary, 'GENERAL_MERCHANDISE');
  assert.equal(row('new').category_primary, 'GENERAL_MERCHANDISE');
  assert.equal(row('c').category_detailed, 'GENERAL_MERCHANDISE_ELECTRONICS');
  assert.throws(() => undoChange(db, saved.change_id), /already undone/);
});

test('undo refuses to skip over a newer change to the same thing', async () => {
  const { db, id, row } = await setup([costco('a'), costco('b')]);
  const first = correctTransaction(db, ENV, id('a'), { category: GROCERIES });
  const other = correctTransaction(db, ENV, id('b'), { note: 'x' });
  const second = correctTransaction(db, ENV, id('a'), { category: 'NOT_SPENDING' });
  assert.throws(() => undoChange(db, first.change_id), /newer change first/);
  undoChange(db, second.change_id);
  assert.equal(row('a').category_detailed, GROCERIES);
  undoChange(db, first.change_id);
  assert.equal(row('a').category_source, 'bank');
  assert.equal(row('b').note, 'x');
  assert.equal(listChanges(db).filter((c) => !c.undone_at)[0].id, other.change_id);
});

test('rules: newest first, reorder, edit, one account only, same shop replaced, delete', async () => {
  const { db, id, row } = await setup([costco('a'), costco('b', { account_id: 'acc-card' })]);
  const card = db.prepare('SELECT account_id FROM transactions WHERE id = ?').pluck().get(id('b'));
  const broad = saveRule(db, { match_field: 'description', match_value: 'costco whse', category: 'TRAVEL_LODGING' }).rule;
  const narrow = saveRule(db, { match_field: 'merchant', match_value: 'Costco', account_id: card, category: GROCERIES, merchant_name: 'Weekly shop' }).rule;
  assert.equal(row('a').category_detailed, 'TRAVEL_LODGING');
  assert.equal(row('b').category_detailed, GROCERIES);
  assert.equal(row('b').merchant_name, 'Weekly shop');
  assert.equal(row('b').bank_merchant_name, 'Costco');

  orderRules(db, [broad.id, narrow.id]);
  assert.equal(row('b').category_detailed, 'TRAVEL_LODGING');
  assert.equal(row('b').merchant_name, 'Weekly shop', 'a lower rule still names it when the higher one does not');
  assert.throws(() => orderRules(db, [broad.id]), /Reload/);

  saveRule(db, { match_field: 'merchant', match_value: 'COSTCO ', account_id: card, category: 'ENTERTAINMENT_VIDEO_GAMES' });
  assert.equal(listRules(db).length, 2, 'the same shop and account is one rule');
  assert.equal(row('b').category_detailed, 'ENTERTAINMENT_VIDEO_GAMES');
  assert.throws(() => saveRule(db, { match_field: 'merchant', match_value: 'costco', account_id: card, category: GROCERIES }, { id: broad.id }), /Another rule/);
  saveRule(db, { match_field: 'description', match_value: 'nothing like it', category: GROCERIES }, { id: broad.id });
  assert.equal(row('a').category_primary, 'GENERAL_MERCHANDISE');
  deleteRule(db, narrow.id);
  assert.equal(row('b').merchant_name, 'Costco');
  assert.throws(() => deleteRule(db, narrow.id), /not found/);

  for (const bad of [
    { match_field: 'x', match_value: 'abc', category: GROCERIES },
    { match_field: 'description', match_value: 'ab', category: GROCERIES },
    { match_field: 'merchant', match_value: 'Costco' },
    { match_field: 'merchant', match_value: 'Costco', category: 'MADE_UP' },
  ]) assert.throws(() => saveRule(db, bad));
});

test('"Not spending" leaves totals alone, and a picked category beats guesses from the description', async () => {
  const { db, id, row } = await setup([
    costco('a'),
    txn('int', { account_id: 'acc-card', name: 'INTEREST CHARGE CAFE', merchant_name: null, amount: 9 }),
    txn('ret', { name: 'RETURN ITEM', merchant_name: null, amount: 5, personal_finance_category: { primary: 'BANK_FEES', detailed: 'BANK_FEES_OTHER_BANK_FEES' } }),
    txn('in', { amount: -40, name: 'From a friend', merchant_name: null, personal_finance_category: null }),
  ]);
  assert.equal(row('int').kind, 'interest');
  assert.equal(row('ret').kind, 'transfer');
  correctTransaction(db, ENV, id('int'), { category: 'FOOD_AND_DRINK_RESTAURANT' });
  correctTransaction(db, ENV, id('ret'), { category: 'BANK_FEES_OTHER_BANK_FEES' });
  correctTransaction(db, ENV, id('a'), { category: 'NOT_SPENDING' });
  correctTransaction(db, ENV, id('in'), { category: 'NOT_SPENDING' });
  assert.deepEqual(['int', 'ret', 'a', 'in'].map((t) => row(t).kind), ['spending', 'fee', 'excluded', 'excluded']);
  const { summary } = report(db, ENV, {});
  assert.deepEqual([summary.spending_cents, summary.income_cents, summary.interest_cents, summary.transfers_cents], [1400, 0, 0, 0]);
});

test('rules run on file imports, and undoing an import still works', () => {
  const db = openDatabase(':memory:');
  const accountId = addFileAccount(db, { name: 'Checking', kind: 'checking' });
  const content = 'Date,Description,Amount\n2026-10-01,SQ *CORNER SHOP 0042 AUSTIN,-25.50\n2026-10-02,OTHER PLACE,-5.00\n';
  const parsed = readFile({ filename: 'a.csv', content });
  const run = () => commitImport(db, { filename: 'a.csv', content, parsed, plan: planImport(db, { accountId, parsed }) });
  const first = run();
  const shop = () => report(db, ENV, { text: 'corner' }).transactions[0];
  const match = suggestMatch(shop());
  assert.deepEqual(match, { match_field: 'description', match_value: 'CORNER SHOP' });
  const done = correctTransaction(db, ENV, shop().id, { category: GROCERIES, merchant_name: 'Corner Shop', rule: match });
  assert.equal(shop().merchant_name, 'Corner Shop');
  const byHand = correctTransaction(db, ENV, report(db, ENV, { text: 'other' }).transactions[0].id, { note: 'old note' });

  assert.equal(undoImport(db, first.batch_id).removed, 2);
  assert.equal(run().added, 2);
  assert.equal(shop().category_detailed, GROCERIES, 'the rule applies again to the new import');
  // Ids can be reused after the delete; undo must not touch a different transaction.
  db.prepare(`UPDATE transactions SET created_at = '2030-01-01 00:00:00', note = 'mine'`).run();
  undoChange(db, byHand.change_id);
  assert.equal(shop().note, 'mine');
  undoChange(db, done.change_id);
  assert.equal(shop().category_primary, null);
});

test('suggested rules skip card-network words, store numbers and cities', () => {
  const words = (description) => suggestMatch({ description }).match_value;
  assert.equal(words('COSTCO WHSE #0123 SEATTLE WA'), 'COSTCO WHSE');
  assert.equal(words('AMAZON MKTPL*2K3XY'), 'AMAZON MKTPL');
  assert.equal(words('TST* BLUE  DOOR BISTRO 55'), 'BLUE DOOR BISTRO');
  assert.equal(words('DEBIT CARD PURCHASE 10/02 CITY FUEL 88'), 'CITY FUEL');
  assert.equal(words('7 11 99'), '7 11 99');
  assert.deepEqual(suggestMatch({ description: 'X', merchant_name: 'Costco' }), { match_field: 'merchant', match_value: 'Costco' });
});

test('the "to check" list groups uncertain transactions by shop, and shrinks as they are settled', async () => {
  const unsure = { primary: 'GENERAL_SERVICES', detailed: 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES', confidence_level: 'LOW' };
  const { db, id } = await setup([
    txn('u1', { merchant_name: 'Zed', amount: 10, personal_finance_category: unsure }),
    txn('u2', { merchant_name: 'Zed', amount: 20, personal_finance_category: unsure }),
    txn('u3', { merchant_name: null, name: 'MYSTERY 12', amount: 90, personal_finance_category: null }),
    txn('pend', { merchant_name: null, name: 'LATER', pending: true, personal_finance_category: null }),
    txn('sure', { personal_finance_category: { ...unsure, confidence_level: 'VERY_HIGH' } }),
  ]);
  const list = toCheck(db, ENV, { today: TODAY });
  assert.deepEqual(list.groups.map((g) => [g.label, g.count, g.money_out_cents, g.guess]), [
    ['MYSTERY', 1, 9000, null],
    ['Zed', 2, 3000, 'Other general services'],
  ]);
  assert.match(overview(db, ENV, { today: TODAY }).live_insights.map((i) => i.text).join('\n'), /3 transactions may be in the wrong category/);
  confirmCategories(db, ENV, list.groups[1].transaction_ids);
  correctTransaction(db, ENV, id('u3'), { category: GROCERIES });
  assert.equal(toCheck(db, ENV, { today: TODAY }).total_groups, 0);
});

test('transactions typed in by hand: cash account, rules, edit, delete, and none on a linked bank', async () => {
  const { db, id, spent } = await setup([costco('a')]);
  const linked = db.prepare('SELECT account_id FROM transactions WHERE id = ?').pluck().get(id('a'));
  const market = { date: '2026-10-09', amount: '12.50', description: 'Farmers market' };
  assert.throws(() => addTransaction(db, ENV, { ...market, account_id: linked }), /Linked banks/);
  for (const bad of [{ amount: '0' }, { amount: '-4' }, { date: '2026-02-31' }, { description: ' ' }]) {
    assert.throws(() => addTransaction(db, ENV, { ...market, ...bad }));
  }
  const worth = overview(db, ENV, { today: TODAY }).balance_sheet.net_worth_cents;
  const t = addTransaction(db, ENV, { ...market, category: GROCERIES });
  assert.deepEqual([t.account_name, t.amount_cents, t.source], ['Cash', -1250, 'manual']);
  assert.equal(addTransaction(db, ENV, market).account_id, t.account_id, 'one cash account');
  assert.equal(overview(db, ENV, { today: TODAY }).balance_sheet.net_worth_cents, worth);
  assert.equal(spent()[GROCERIES], 1250);
  assert.equal(updateTransaction(db, ENV, t.id, { amount: '20' }).amount_cents, -2000);
  assert.equal(updateTransaction(db, ENV, t.id, { direction: 'in' }).amount_cents, 2000);
  assert.throws(() => updateTransaction(db, ENV, id('a'), { amount: '1' }), /typed in/);
  assert.throws(() => deleteTransaction(db, ENV, id('a')), /typed in/);
  deleteTransaction(db, ENV, t.id);
  assert.equal(spent()[GROCERIES], undefined);
});

test('backups carry corrections, rules and every column of the tables they cover', async () => {
  const { db, id, row } = await setup([costco('a'), costco('b')]);
  correctTransaction(db, ENV, id('a'), { note: 'keep me', category: 'NOT_SPENDING' });
  saveRule(db, { match_field: 'merchant', match_value: 'Costco', category: GROCERIES });
  for (const name of ['transactions', 'category_rules', 'correction_history']) {
    const real = db.prepare(`SELECT name FROM pragma_table_info('${name}')`).pluck().all().sort();
    assert.deepEqual([...PORTABLE_TABLES.find((t) => t.name === name).columns].sort(), real, name);
  }
  const snapshot = JSON.parse(JSON.stringify(exportPortableSnapshot(db, { mode: 'sandbox' })));
  undoChange(db, listChanges(db)[0].id);
  undoChange(db, listChanges(db)[1].id);
  restorePortableSnapshot(db, snapshot, {});
  assert.equal(row('a').note, 'keep me');
  assert.equal(row('b').category_detailed, GROCERIES);
  assert.equal(listRules(db).length, 1);
});

test('the web routes work end to end and answer plain errors', async (t) => {
  const { db, id } = await setup([costco('a'), costco('b')]);
  const server = await new Promise((resolve) => {
    const s = createApp({ db, plaid: createFakePlaid() }).listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const call = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const detail = await call(`/api/transactions/${id('a')}`);
  assert.deepEqual(detail.body.suggested_match, { match_field: 'merchant', match_value: 'Costco' });
  const rule = { ...detail.body.suggested_match, category: GROCERIES };
  assert.equal((await call('/api/category-rules/preview', rule)).body.will_change, 2);
  const fixed = await call(`/api/transactions/${id('a')}/correct`, { category: GROCERIES, rule: detail.body.suggested_match });
  assert.equal(fixed.status, 200);
  const page = (await call('/api/corrections')).body;
  assert.equal(page.rules[0].transaction_count, 2);
  assert.equal((await call(`/api/corrections/${fixed.body.change_id}/undo`, {})).body.undone, true);
  assert.equal((await call('/api/transactions/9999/correct', { note: 'x' })).status, 404);
  assert.equal((await call(`/api/transactions/${id('a')}/correct`, { category: 'NOPE' })).status, 400);
  assert.ok((await call('/api/meta')).body.category_options.some((c) => c.category === 'NOT_SPENDING'));
});

test('cash is typed in the currency the household uses', () => {
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO accounts (name, type, kind, currency) VALUES ('Girokonto', 'depository', 'asset', 'EUR')").run();
  const t = addTransaction(db, ENV, { date: '2026-11-10', amount: '4', description: 'Market' });
  assert.equal(t.currency, 'EUR');
  assert.equal(overview(db, ENV, { today: TODAY }).currency, 'EUR');
});

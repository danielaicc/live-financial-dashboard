import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { seedDemo } from '../demo/seed.js';
import { needsAttention } from '../src/services/attention.js';
import { correctTransaction, getTransaction, listChanges, listRules, saveRule, undoChange } from '../src/services/corrections.js';
import {
  allowSuggestions,
  approveSuggestion,
  dismissSuggestion,
  listSuggestions,
  recentSuggestions,
  suggestChanges,
  suggestRule,
  suggestionsAllowed,
} from '../src/services/suggestions.js';
import { SUGGEST_TOOLS } from '../src/mcp/suggest-tools.js';
import { TOOLS, accessWording, appName, runTool, toolsFor } from '../src/mcp/core.js';
import { listAuthorizedApps } from '../src/mcp/auth.js';
import { PORTABLE_TABLES, exportPortableSnapshot } from '../src/services/backupPortable.js';

const ENV = 'production';
const GROCERIES = 'FOOD_AND_DRINK_GROCERIES';
const RESTAURANT = 'FOOD_AND_DRINK_RESTAURANT';

function setup(t, { allowed = true } = {}) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedDemo(db, { environment: ENV });
  if (allowed) allowSuggestions(db, true);
  const ids = db.prepare("SELECT id FROM transactions WHERE description LIKE 'TST* HOLLOW%' ORDER BY id").pluck().all();
  return { db, ids };
}
/** Everything a suggestion could possibly touch. */
const money = (db) => JSON.stringify([
  db.prepare('SELECT * FROM transactions ORDER BY id').all(),
  db.prepare('SELECT * FROM category_rules').all(),
  db.prepare('SELECT * FROM accounts').all(),
  db.prepare('SELECT * FROM balance_snapshots').all(),
]);
const suggest = (db, changes, more = {}) => suggestChanges(db, ENV, { changes, app: 'Claude', ...more });

test('off by default: no tools offered, and nothing is saved even if one is called', (t) => {
  const { db, ids } = setup(t, { allowed: false });
  assert.equal(suggestionsAllowed(db), false);
  assert.deepEqual(toolsFor(db), TOOLS);
  assert.match(accessWording(db), /read-only/);
  const before = money(db);
  const r = runTool(SUGGEST_TOOLS.find((x) => x.name === 'suggest_transaction_changes'),
    { changes: [{ transaction_id: ids[0], category: GROCERIES }] }, { db, environment: ENV });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not allowed/);
  assert.equal(db.prepare('SELECT COUNT(*) FROM ai_suggestions').pluck().get(), 0);
  assert.equal(money(db), before);

  allowSuggestions(db, true);
  assert.equal(toolsFor(db).length, TOOLS.length + SUGGEST_TOOLS.length);
  assert.doesNotMatch(accessWording(db), /read-only/);
  allowSuggestions(db, false);
  assert.deepEqual(toolsFor(db), TOOLS);
});

test('a suggestion changes nothing until approved, then all of it undoes in one step', (t) => {
  const { db, ids } = setup(t);
  const before = money(db);
  const s = suggest(db, ids.map((id) => ({ id, category: RESTAURANT, merchant_name: 'Hollow Oak', note: 'Dinner' })), { reason: 'Looks like dinner' });
  assert.equal(s.title, 'Move 2 transactions to Restaurant');
  const [shown] = listSuggestions(db, ENV);
  assert.deepEqual([shown.app_name, shown.reason, shown.items.map((i) => i.state)], ['Claude', 'Looks like dinner', ['ready', 'ready']]);
  assert.deepEqual(shown.items[0].before, { category: null, merchant_name: null, note: null });
  assert.deepEqual(shown.items[0].after, { category: RESTAURANT, merchant_name: 'Hollow Oak', note: 'Dinner' });
  assert.equal(money(db), before, 'suggesting and looking change nothing');

  const { change_id: changeId } = approveSuggestion(db, ENV, s.id, { transactionIds: ids });
  for (const id of ids) {
    const x = getTransaction(db, ENV, id);
    assert.deepEqual([x.category_detailed, x.category_source, x.merchant_name, x.note], [RESTAURANT, 'you', 'Hollow Oak', 'Dinner']);
  }
  assert.match(listChanges(db)[0].summary, /^Claude suggested, you approved: 2 transactions$/);
  assert.equal(recentSuggestions(db)[0].status, 'approved');
  assert.throws(() => approveSuggestion(db, ENV, s.id, { transactionIds: ids }), /already dealt with/);

  undoChange(db, changeId);
  assert.equal(getTransaction(db, ENV, ids[0]).category_primary, null);
  assert.equal(getTransaction(db, ENV, ids[1]).note, null);
  assert.equal(recentSuggestions(db)[0].status, 'undone');
});

test('only the ticked transactions change', (t) => {
  const { db, ids } = setup(t);
  const s = suggest(db, ids.map((id) => ({ id, category: RESTAURANT })));
  assert.throws(() => approveSuggestion(db, ENV, s.id, {}), /Tick at least one/);
  approveSuggestion(db, ENV, s.id, { transactionIds: [ids[1]] });
  assert.equal(getTransaction(db, ENV, ids[0]).category_primary, null);
  assert.equal(getTransaction(db, ENV, ids[1]).category_detailed, RESTAURANT);
});

test('what changed since it was suggested is left alone, and cannot be approved unseen', (t) => {
  const { db, ids } = setup(t);
  const s = suggest(db, ids.map((id) => ({ id, category: RESTAURANT })));
  correctTransaction(db, ENV, ids[0], { category: GROCERIES });
  // The id now belongs to another transaction, as after an undone import.
  db.prepare("UPDATE transactions SET description = 'SOMETHING ELSE' WHERE id = ?").run(ids[1]);
  assert.deepEqual(listSuggestions(db, ENV)[0].items.map((i) => i.state), ['changed', 'gone']);
  for (const id of ids) assert.throws(() => approveSuggestion(db, ENV, s.id, { transactionIds: [id] }), /changed meanwhile/);
  const other = db.prepare('SELECT MIN(id) FROM transactions').pluck().get();
  assert.throws(() => approveSuggestion(db, ENV, s.id, { transactionIds: [other] }), /changed meanwhile/, 'only suggested ones');
  assert.equal(getTransaction(db, ENV, ids[0]).category_detailed, GROCERIES);
  assert.equal(recentSuggestions(db)[0].status, 'waiting');
  dismissSuggestion(db, s.id);
  assert.equal(listSuggestions(db, ENV).length, 0);
  assert.throws(() => dismissSuggestion(db, s.id), /already dealt with/);
  assert.throws(() => dismissSuggestion(db, 999), /not found/);
});

test('rules: shows the effect, says what it replaces, approves and undoes', (t) => {
  const { db } = setup(t);
  saveRule(db, { match_field: 'merchant', match_value: 'Corner Grocery', category: RESTAURANT });
  const before = money(db);
  const s = suggestRule(db, ENV, { rule: { match_field: 'merchant', match_value: 'corner grocery', category: GROCERIES }, app: 'Claude' });
  assert.ok(s.change_count > 0);
  const [{ effect }] = listSuggestions(db, ENV);
  assert.equal(effect.will_change, s.change_count);
  assert.match(effect.replaces, /Corner Grocery is always Restaurant/);
  assert.equal(money(db), before);
  const { change_id: changeId, changed_by_rules: n } = approveSuggestion(db, ENV, s.id);
  assert.equal(n, s.change_count);
  assert.equal(listRules(db)[0].category, GROCERIES);
  undoChange(db, changeId);
  assert.equal(listRules(db)[0].category, RESTAURANT);
  assert.throws(() => suggestRule(db, ENV, { rule: { match_field: 'merchant', match_value: 'No Such Shop', category: GROCERIES } }), /No transaction here matches/);
});

test('a rule for an account that was deleted shows as unusable instead of breaking the page', (t) => {
  const { db } = setup(t);
  const account = db.prepare("SELECT account_id FROM transactions WHERE merchant_name = 'Corner Grocery' LIMIT 1").pluck().get();
  suggestRule(db, ENV, { rule: { match_field: 'merchant', match_value: 'Corner Grocery', category: RESTAURANT, account_id: account } });
  db.prepare("UPDATE ai_suggestions SET payload_json = replace(payload_json, ?, '\"account_id\":9999')").run(`"account_id":${account}`);
  assert.equal(listSuggestions(db, ENV)[0].effect, null);
  assert.throws(() => approveSuggestion(db, ENV, 1), /account was not found/);
  assert.equal(recentSuggestions(db)[0].status, 'waiting', 'a failed approval changes nothing');
});

test('bad, empty, repeated and too many suggestions', (t) => {
  const { db, ids } = setup(t);
  const [id] = ids;
  assert.throws(() => suggest(db, [{ id, category: 'MADE_UP' }]), new RegExp(`Pick a category.*transaction ${id}`));
  assert.throws(() => suggest(db, [{ id: 999999, category: GROCERIES }]), /not found.*999999/);
  assert.throws(() => suggest(db, [{ id, note: 'a' }, { id, note: 'b' }]), /once/);
  assert.throws(() => suggest(db, [{ id }]), /Nothing to save/);
  correctTransaction(db, ENV, id, { category: GROCERIES });
  assert.throws(() => suggest(db, [{ id, category: GROCERIES }]), /already look like that/);
  const mixed = suggest(db, ids.map((x) => ({ id: x, category: GROCERIES })));
  assert.deepEqual([mixed.change_count, mixed.already_so_count], [1, 1]);
  assert.equal(suggest(db, [{ id: ids[1], category: GROCERIES }]).id, mixed.id, 'the same suggestion again is not a second one');

  for (let i = 1; i < 20; i++) suggest(db, [{ id, note: `n${i}` }]);
  assert.throws(() => suggest(db, [{ id, note: 'one more' }]), /already waiting/);
});

test('hidden accounts cannot be touched', (t) => {
  const { db, ids } = setup(t);
  const s = suggest(db, [{ id: ids[0], category: GROCERIES }]);
  db.prepare('UPDATE accounts SET is_hidden = 1 WHERE id = (SELECT account_id FROM transactions WHERE id = ?)').run(ids[0]);
  assert.throws(() => suggest(db, [{ id: ids[1], category: GROCERIES }]), /not found/);
  assert.equal(listSuggestions(db, ENV)[0].items[0].state, 'gone');
  assert.throws(() => approveSuggestion(db, ENV, s.id, { transactionIds: [ids[0]] }), /changed meanwhile/);
});

test('what an AI app writes reaches the approval screen without hidden characters', (t) => {
  const { db, ids } = setup(t);
  const tool = SUGGEST_TOOLS.find((x) => x.name === 'suggest_transaction_changes');
  const r = runTool(tool, { changes: [{ transaction_id: ids[0], name: 'Hol\u202elow\u200b Oak\n' }], reason: 'line one\nline\u2066 two' }, { db, environment: ENV, app: 'Claude' });
  assert.ok(!r.isError, r.content[0].text);
  const [s] = listSuggestions(db, ENV);
  assert.equal(s.items[0].after.merchant_name, 'Hollow Oak');
  assert.equal(s.reason, 'line one line two');
});

test('Needs attention points to suggestions and clears when they are decided', (t) => {
  const { db, ids } = setup(t);
  const alert = () => needsAttention(db, ENV).items.find((a) => a.kind === 'suggestion');
  assert.equal(alert(), undefined);
  const a = suggest(db, [{ id: ids[0], category: GROCERIES }]);
  assert.equal(alert().title, 'Claude suggested a change');
  const b = suggest(db, [{ id: ids[1], category: GROCERIES }], { app: 'Other' });
  assert.equal(alert().title, 'AI apps suggested 2 changes');
  dismissSuggestion(db, a.id);
  dismissSuggestion(db, b.id);
  assert.equal(alert(), undefined);
});

test('the name shown comes from the sign-in', (t) => {
  const { db } = setup(t);
  listAuthorizedApps(db); // creates the sign-in tables
  db.prepare('INSERT INTO mcp_oauth_clients (client_id, info_json) VALUES (?, ?)').run('c1', JSON.stringify({ client_name: 'Claude\u202e' }));
  assert.equal(appName(db, 'c1'), 'Claude');
  assert.equal(appName(db, 'static:t1', [{ id: 't1', name: 'Laptop' }]), 'Laptop');
  for (const id of ['api-token', 'gone', undefined]) assert.equal(appName(db, id), 'An AI app');
});

test('portable backups keep the suggestions but not the permission', (t) => {
  const { db, ids } = setup(t);
  suggest(db, [{ id: ids[0], category: GROCERIES }]);
  const columns = db.prepare('PRAGMA table_info(ai_suggestions)').all().map((c) => c.name).sort();
  assert.deepEqual([...PORTABLE_TABLES.find((x) => x.name === 'ai_suggestions').columns].sort(), columns);
  const backup = JSON.stringify(exportPortableSnapshot(db));
  assert.match(backup, /ai_suggestions/);
  assert.doesNotMatch(backup, /ai_permissions/);
});

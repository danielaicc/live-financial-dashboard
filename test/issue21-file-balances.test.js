import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addFileAccount, setFileAccountBalance } from '../src/services/accounts.js';
import { listAccounts } from '../src/services/queries.js';
import { balanceHistoryDetailed } from '../src/services/dashboard.js';
import { overview } from '../src/services/reports.js';
import { readFile } from '../src/services/imports.js';
import { exportPortableSnapshot } from '../src/services/backupPortable.js';
import { createFakePlaid } from './fake-plaid.js';

// Made-up files.
const ofx = ({ card = false, balance, asOf = '20240510120000[-5:EST]', rows }) => `OFXHEADER:100
<OFX><${card ? 'CCSTMTRS' : 'STMTRS'}><ACCTID>000000001234
<BANKTRANLIST><DTSTART>20240501<DTEND>20240510
${rows.map(([d, a, n]) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${d}<TRNAMT>${a}<FITID>${d}${a}<NAME>${n}</STMTTRN>`).join('\n')}
</BANKTRANLIST>
<LEDGERBAL><BALAMT>${balance}<DTASOF>${asOf}</LEDGERBAL><AVAILBAL><BALAMT>9999.00<DTASOF>${asOf}</AVAILBAL>
</${card ? 'CCSTMTRS' : 'STMTRS'}></OFX>`;
const plainCsv = (rows) => `Date,Description,Amount\n${rows.map((r) => r.join(',')).join('\n')}\n`;

async function setup(t) {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.close(); db.close(); });
  const post = async (path, body = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const balance = (id) => {
    const a = listAccounts(db, 'production').find((x) => x.id === id);
    return [a.current_cents, a.balance_date];
  };
  const add = (kind, amount, today) => addFileAccount(db, { name: `My ${kind}`, kind, balance: amount }, { today });
  return { db, post, balance, add };
}

test('OFX: a bank account takes the balance and date in the file, and undo puts the old one back', async (t) => {
  const { db, post, balance, add } = await setup(t);
  const id = add('checking', '100', '2024-05-01');
  const file = { filename: 'a.ofx', accountId: id, content: ofx({ balance: '1240.18', rows: [['20240503', '-20.00', 'SHOP']] }) };

  const p = (await post('/api/import/preview', file)).body.balance;
  assert.deepEqual([p.source, p.amount_cents, p.as_of, p.previous_cents], ['file', 124018, '2024-05-10', 10000]);
  assert.deepEqual(balance(id), [10000, '2024-05-01'], 'a preview saves nothing');

  const done = (await post('/api/import/commit', file)).body;
  assert.deepEqual(balance(id), [124018, '2024-05-10']);
  const undone = (await post(`/api/imports/${done.batch_id}/undo`)).body;
  assert.deepEqual(undone, { removed: 1, balance_restored: true });
  assert.deepEqual(balance(id), [10000, '2024-05-01']);
  assert.equal(db.prepare('SELECT COUNT(*) FROM balance_snapshots').pluck().get(), 1);
});

test('OFX: a card stores what is owed, whichever sign the bank uses', async (t) => {
  const { post, balance, add } = await setup(t);
  for (const [stated, prior, expected] of [['-350.25', null, 35025], ['350.25', null, 35025], ['-350.25', '300', 35025], ['15.00', '10', -1500]]) {
    const id = add('credit_card', prior, '2024-05-01');
    // The last case: owing $10, then a $25 refund, leaves $15 in your favor.
    const rows = [['20240503', expected < 0 ? '25.00' : '-50.25', 'SHOP']];
    await post('/api/import/commit', { filename: 'c.qfx', accountId: id, content: ofx({ card: true, balance: stated, rows }) });
    assert.deepEqual(balance(id), [expected, '2024-05-10'], `${stated} after ${prior}`);
  }
});

test('OFX: a file with no activity still updates the balance; several accounts in one file do not', async (t) => {
  const { post, balance, add } = await setup(t);
  const id = add('savings', '5', '2024-05-01');
  const r = await post('/api/import/commit', { filename: 'a.ofx', accountId: id, content: ofx({ balance: '6.00', rows: [] }) });
  assert.equal(r.status, 200);
  assert.deepEqual(balance(id), [600, '2024-05-10']);
  const one = ofx({ balance: '6.00', rows: [['20240503', '1.00', 'X']] });
  assert.equal(readFile({ filename: 'a.ofx', content: one + one }).balance, null);
});

test('CSV without a balance: offers the worked-out one, saves it only when confirmed, and a correction wins', async (t) => {
  const { post, balance, add } = await setup(t);
  const rows = [['05/01/2024', 'SAME DAY', '-7.00'], ['05/03/2024', 'SHOP', '-20.00'], ['05/04/2024', 'PAY', '100.00']];
  const bank = add('checking', '1000', '2024-05-01');
  const card = add('credit_card', '1000', '2024-05-01');
  const bankFile = { filename: 'a.csv', accountId: bank, content: plainCsv(rows) };
  const cardFile = { filename: 'b.csv', accountId: card, content: plainCsv([['05/03/2024', 'SHOP', '-20.00'], ['05/04/2024', 'SHOP 2', '-5.00'], ['05/05/2024', 'SHOP 3', '-1.00']]) };

  const p = (await post('/api/import/preview', bankFile)).body.balance;
  assert.deepEqual([p.source, p.amount_cents, p.as_of], ['worked_out', 108000, '2024-05-04'], 'the day of the last balance is already in it');
  const c = (await post('/api/import/preview', cardFile)).body.balance;
  assert.deepEqual([c.source, c.amount_cents, c.owes], ['worked_out', 102600, true], 'spending raises what is owed');

  assert.equal((await post('/api/import/commit', { ...bankFile, balance: 'lots' })).status, 400);
  const first = (await post('/api/import/commit', bankFile)).body;
  assert.equal(first.added, 3, 'the refused import above saved nothing');
  assert.deepEqual(balance(bank), [100000, '2024-05-01'], 'nobody confirmed it');
  await post(`/api/imports/${first.batch_id}/undo`);

  await post('/api/import/commit', { ...bankFile, balance: '$1,075.50' });
  assert.deepEqual(balance(bank), [107550, '2024-05-04']);
  await post('/api/import/commit', { ...cardFile, balance: '' });
  assert.deepEqual(balance(card), [100000, '2024-05-01'], 'blank leaves the balance alone');
  const later = (await post('/api/import/preview', cardFile)).body;
  assert.deepEqual([later.new_count, later.balance.amount_cents], [0, 102600], 'and it can still be confirmed afterwards');

  // A later file adds only what is new, including rows on the day of the last imported balance.
  const next = plainCsv([...rows, ['05/04/2024', 'LATE', '-0.50'], ['05/06/2024', 'SHOP', '-5.00']]);
  const q = (await post('/api/import/preview', { filename: 'n.csv', accountId: bank, content: next })).body.balance;
  assert.deepEqual([q.amount_cents, q.as_of], [107000, '2024-05-06']);
});

test('CSV: asks when there is no starting balance, and an older file leaves the balance alone', async (t) => {
  const { post, balance, add } = await setup(t);
  const id = add('checking');
  const file = { filename: 'a.csv', accountId: id, content: plainCsv([['05/03/2024', 'SHOP', '-20.00']]) };
  assert.equal((await post('/api/import/preview', file)).body.balance.source, 'ask');
  await post('/api/import/commit', { ...file, balance: '50' });
  assert.deepEqual(balance(id), [5000, '2024-05-03']);
  const old = (await post('/api/import/preview', { ...file, content: plainCsv([['04/03/2024', 'OLD', '-20.00']]) })).body.balance;
  assert.deepEqual([old.source, old.is_latest], [null, false]);
});

const RUNNING = [['04/01/2024', 'A', 100, 1100], ['04/02/2024', 'B', -30, 1070], ['04/02/2024', 'C', -20, 1050], ['04/05/2024', 'D', -50, 1000]];
const runningCsv = (rows, sign = 1) => `Date,Description,Amount,Running Balance\n${rows.map(([d, n, a, b]) => `${d},${n},${a},${sign * b}`).join('\n')}\n`;

test('CSV running balance: read in either order, kept per day, and refused when it does not add up', () => {
  const read = (rows, sign) => readFile({ filename: 'a.csv', content: runningCsv(rows, sign) }).balance;
  const want = [['2024-04-01', 110000], ['2024-04-02', 105000], ['2024-04-05', 100000]];
  for (const rows of [RUNNING, [...RUNNING].reverse(), [RUNNING[3], RUNNING[1], RUNNING[2], RUNNING[0]]]) {
    const b = read(rows);
    assert.deepEqual(b.daily.map((d) => [d.date, d.amount_cents]), want);
    assert.equal(b.convention, 'signed');
  }
  const owed = [['04/01/2024', 'A', -10, 110], ['04/02/2024', 'B', -30, 140], ['04/03/2024', 'C', 100, 40]];
  assert.equal(read(owed).convention, 'owed');
  assert.equal(read(RUNNING.map(([d, n, a], i) => [d, n, a, i * 7])), null);
});

test('CSV running balance: daily history, typed balances kept, and undo in any order', async (t) => {
  const { db, post, balance, add } = await setup(t);
  const id = add('checking', '1234', '2024-04-02');
  const file = { filename: 'a.csv', accountId: id, content: runningCsv(RUNNING) };
  const a = (await post('/api/import/commit', file)).body;
  const days = () => db.prepare('SELECT as_of_date, current_cents FROM balance_snapshots WHERE account_id = ? ORDER BY 1').raw().all(id);
  assert.deepEqual(days(), [['2024-04-01', 110000], ['2024-04-02', 123400], ['2024-04-05', 100000]]);

  const more = [...RUNNING, ['04/05/2024', 'E', -10, 990], ['04/09/2024', 'F', -90, 900]];
  const b = (await post('/api/import/commit', { ...file, filename: 'b.csv', content: runningCsv(more) })).body;
  assert.deepEqual(balance(id), [90000, '2024-04-09']);
  await post(`/api/imports/${a.batch_id}/undo`);
  assert.deepEqual(balance(id), [90000, '2024-04-09'], 'undoing the older file keeps the newer balance');
  await post(`/api/imports/${b.batch_id}/undo`);
  assert.deepEqual(days(), [['2024-04-02', 123400]], 'and nothing from the undone file comes back');
});

test('a balance typed after an import survives undoing that import; linked accounts are left alone', async (t) => {
  const { db, post, balance, add } = await setup(t);
  const id = add('checking', '1', '2024-05-01');
  const file = { filename: 'a.ofx', accountId: id, content: ofx({ balance: '2.00', rows: [['20240503', '1.00', 'X']] }) };
  const done = (await post('/api/import/commit', file)).body;
  setFileAccountBalance(db, id, '3', { today: '2024-05-10' });
  await post(`/api/imports/${done.batch_id}/undo`);
  assert.deepEqual(balance(id), [300, '2024-05-10']);
  assert.ok(exportPortableSnapshot(db).tables.balance_entries.length >= 2, 'backups include the history');

  const conn = db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid','production','i','t')`).run().lastInsertRowid;
  const linked = db.prepare(`INSERT INTO accounts (connection_id, provider_account_id, name, type, kind) VALUES (?, 'x', 'Linked', 'depository', 'asset')`).run(conn).lastInsertRowid;
  const r = (await post('/api/import/commit', { ...file, accountId: linked, balance: '9' })).body;
  assert.equal(r.balance, null);
  assert.deepEqual(balance(linked), [null, null]);
});

test('history between two balances follows the transactions, for a card too', async (t) => {
  const { db, post, add } = await setup(t);
  const id = add('credit_card', '100', '2024-05-01');
  const content = ofx({ card: true, balance: '-160.00', rows: [['20240503', '-40.00', 'A'], ['20240506', '-20.00', 'B']] });
  await post('/api/import/commit', { filename: 'c.ofx', accountId: id, content });
  const points = new Map(balanceHistoryDetailed(db, 'production', { days: 'all', today: '2024-05-12' }).points.map((p) => [p.date, p.credit_cards_cents]));
  assert.deepEqual(['2024-05-02', '2024-05-03', '2024-05-05', '2024-05-06', '2024-05-12'].map((d) => points.get(d)), [10000, 14000, 14000, 16000, 16000]);
});

test('an old balance is flagged on the overview, but not one that rarely changes', async (t) => {
  const { db, add } = await setup(t);
  add('checking', '10', '2024-05-01');
  add('vehicle', '9000', '2024-01-01');
  const at = (today) => overview(db, 'production', { today });
  assert.equal(at('2024-06-01').accounts.some((a) => a.balance_is_old), false);
  const o = at('2024-06-02');
  assert.deepEqual(o.accounts.filter((a) => a.balance_is_old).map((a) => a.display_name), ['My checking']);
  assert.match(o.live_insights.map((i) => i.text).join(' '), /My checking has a balance more than a month old/);
});

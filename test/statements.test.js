/** PDF statements: made-up PDFs in real banks' layouts, read, checked and imported. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addFileAccount } from '../src/services/accounts.js';
import { readFile } from '../src/services/imports.js';
import { createPdfReader } from '../src/services/pdfReader.js';
import { listAccounts } from '../src/services/queries.js';
import { createWatchedFolder } from '../src/services/watchedFolder.js';
import { createFakePlaid } from './fake-plaid.js';
import { makePdf } from './make-pdf.js';
import * as samples from './sample-statements.js';

const pdfs = createPdfReader();
after(() => pdfs.close());
const textOf = async (name) => {
  const text = await pdfs.read(new Uint8Array(samples[name]()));
  assert.ok(text, `${name} gave no text`);
  return text;
};
const rowsOf = (parsed) => parsed.rows.map((r) => [r.date, r.amount_cents, r.description]);

test('reads each layout to the cent, with the right dates and directions', async () => {
  const expected = {
    chaseChecking: { bank: 'Chase', last4: '4321', card: false, rows: [
      ['2025-12-15', 300000, 'Northwind Foods Payroll PPD ID: 9111111111'],
      ['2026-01-05', 15000, 'Zelle Payment From Robin Example 1234567'],
      ['2025-12-18', -120000, 'Check 1041'],
      ['2026-01-02', -7500, 'Check 1043'],
      ['2025-12-20', -2643, 'Card Purchase 12/19 Corner Bakery Springfield IL Card 9876'],
      ['2025-12-31', -16000, 'ATM Withdrawal 12/31 100 Main St Springfield IL Card 9876'],
      ['2025-12-22', -12055, 'Prairie Power & Light Utility PPD ID: 2222222222'],
      ['2026-01-08', -70000, 'Orig CO Name:Blue Heron Lending Orig ID:3333333333 Desc Date:010826 CO Entry Descr:Loan Pmt Sec:PPD'],
      ['2026-01-13', -1200, 'Monthly Service Fee'],
    ] },
    chaseCard: { bank: 'Chase', last4: '7788', card: true, rows: [
      ['2026-01-03', 51220, 'Payment Thank You-Mobile'],
      ['2026-01-09', 2000, 'LANTERN BOOKS REFUND 555-0100 IL'],
      ['2025-12-17', -8406, 'GREENGROCER CO-OP SPRINGFIELD IL'],
      ['2025-12-29', -31800, 'SKYLARK AIRWAYS 0011223344 IL 022026 1 Q SPI DEN'],
      ['2026-01-11', -2500, 'PAPER & PINE STATIONERY'],
      ['2026-01-15', -1131, 'PURCHASE INTEREST CHARGE'],
    ] },
    bofaChecking: { bank: 'Bank of America', last4: '7890', card: false, rows: [
      ['2025-11-14', 221000, 'NORTHWIND FOODS DES:PAYROLL ID:XXXXX4455 INDN:EXAMPLE ROBIN'],
      ['2025-11-28', 15, 'Interest Earned'],
      ['2025-11-03', -4560, 'CHECKCARD 1102 CORNER BAKERY SPRINGFIELD IL'],
      ['2025-11-20', -30000, 'CAPITAL ONE DES:MOBILE PMT ID:XXXXX'],
      ['2025-11-05', -6000, 'Check 1201'],
      ['2025-11-19', -20000, 'Check 1203'],
    ] },
    bofaCard: { bank: 'Bank of America', last4: '2468', card: true, rows: [
      ['2026-01-10', 8900, 'PAYMENT - THANK YOU'],
      ['2025-12-23', -4175, 'CORNER BAKERY SPRINGFIELD IL'],
      ['2026-01-15', -2000, 'RIVERSIDE PARKING 555-0101 IL'],
    ] },
    wellsFargo: { bank: 'Wells Fargo', last4: '7893', card: false, rows: [
      ['2026-03-03', -5820, 'Purchase authorized on 03/02 Greengrocer CO-OP Springfield IL S123456789 Card 9876'],
      ['2026-03-03', -1500, 'Recurring Payment authorized on 03/01 Streamly'],
      ['2026-03-13', 150000, 'Northwind Foods Payroll 260313 Robin Example'],
      ['2026-03-20', -90000, 'Check 204'],
      ['2026-03-20', -5800, 'Zelle to Sam Example on 03/20 Ref #Rp0Abc'],
    ] },
    capitalOneCard: { bank: 'Capital One', last4: '4455', card: true, rows: [
      ['2025-12-30', 20000, 'CAPITAL ONE MOBILE PYMT'],
      ['2025-12-12', -4120, 'TRATTORIA SOLE ROMA'],
      ['2026-01-02', -2000, 'RIVERSIDE PARKING'],
      ['2026-01-09', -429, 'INTEREST CHARGED'],
    ] },
    ukCurrent: { bank: null, last4: '8765', card: false, rows: [
      ['2025-11-03', -3000, 'DD RIVER WATER PLC'],
      ['2025-11-03', -450, 'CARD CORNER SHOP'],
      ['2025-11-05', 10000, 'FP FROM S EXAMPLE'],
      ['2025-11-28', 180000, 'NORTHWIND FOODS SALARY'],
      ['2025-11-28', -90000, 'SO RENT'],
    ] },
  };
  for (const [name, want] of Object.entries(expected)) {
    const parsed = readFile({ filename: 'statement.pdf', content: await textOf(name) });
    assert.deepEqual(rowsOf(parsed), want.rows, name);
    assert.deepEqual([parsed.bank, parsed.account_hint, parsed.is_card], [want.bank, want.last4, want.card], name);
    assert.equal(parsed.statement.off_by_cents, 0, name);
    assert.equal(parsed.statement.ready, true, name);
  }
});

test('a PDF with two accounts is read as two, each with its own balances', async () => {
  const content = await textOf('creditUnion');
  const [savings, checking] = [0, 1].map((part) => readFile({ filename: 's.pdf', content }, { part }));
  assert.deepEqual([savings, checking].map((p) => [p.account_hint, p.statement.parts, p.statement.ready, p.balance.amount_cents]),
    [['0001', 2, true, 175014], ['0002', 2, true, 49865]]);
  assert.deepEqual(rowsOf(savings), [['2025-10-15', 25000, 'Transfer From Share 0002'], ['2025-10-31', 14, 'Dividend 0.10%']]);
  assert.deepEqual(rowsOf(checking), [['2025-10-15', -25000, 'Transfer To Share 0001'], ['2025-10-17', -7135, 'POS GREENGROCER CO-OP SPRINGFIELD']]);
});

test('one wrong digit anywhere stops a statement from being ready', async () => {
  const content = await textOf('bofaChecking');
  const wrong = content.replace('"-45.60"', '"-46.60"');
  assert.notEqual(wrong, content);
  const { statement } = readFile({ filename: 's.pdf', content: wrong });
  assert.deepEqual([statement.adds_up, statement.ready, statement.off_by_cents], [false, false, 100]);
});

test('PDFs that are not statements, scans and nonsense give plain answers', async () => {
  assert.equal(await pdfs.read(new Uint8Array(samples.scanned())), null);
  assert.equal(await pdfs.read(new Uint8Array(Buffer.from('%PDF-1.7 broken'))), null);
  assert.ok(await pdfs.read(new Uint8Array(samples.chaseCard())), 'the reader still works afterwards');
  for (const content of ['%STATEMENT-TEXT 1\n', '%STATEMENT-TEXT 1\n{}', '%STATEMENT-TEXT 1\n[[["a",1]],5,null]']) {
    try {
      assert.equal(readFile({ content }).rows.length, 0);
    } catch (err) {
      assert.match(err.message, /could not be read/);
    }
  }
  const slow = createPdfReader({ timeoutMs: 0 });
  assert.equal(await slow.read(new Uint8Array(samples.chaseCard())), null, 'a PDF that takes too long is given up on');
  slow.close();
});

async function setup(t) {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.close(); db.close(); });
  const post = async (url, body = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    db, post,
    add: (kind) => addFileAccount(db, { name: `My ${kind}`, kind }),
    balance: (id) => { const a = listAccounts(db, 'production').find((x) => x.id === id); return [a.current_cents, a.balance_date]; },
    count: () => db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(),
  };
}

test('importing saves the rows and the closing balance; again adds nothing; undo takes it all back', async (t) => {
  const { post, add, balance, count } = await setup(t);
  const accountId = add('credit_card');
  const file = { filename: 's.pdf', accountId, content: await textOf('capitalOneCard') };
  const seen = (await post('/api/import/preview', file)).body;
  assert.deepEqual([seen.format, seen.new_count, seen.statement.ready, seen.sample.length], ['pdf_statement', 4, true, 4]);
  assert.equal(seen.sample[3].category_detailed, 'BANK_FEES_INTEREST_CHARGE');
  const done = (await post('/api/import/commit', file)).body;
  assert.equal(done.added, 4);
  assert.deepEqual(balance(accountId), [16549, '2026-01-09'], 'what is owed');
  assert.equal((await post('/api/import/preview', file)).body.already_imported, 4);
  await post(`/api/imports/${done.batch_id}/undo`);
  assert.deepEqual([count(), balance(accountId)[0]], [0, null]);
});

test('a statement that does not add up is refused until it is corrected or checked', async (t) => {
  const { post, add, count, balance } = await setup(t);
  const accountId = add('checking');
  const file = { filename: 's.pdf', accountId, content: await textOf('missingRow') };
  const seen = (await post('/api/import/preview', file)).body;
  assert.deepEqual([seen.statement.ready, seen.statement.off_by_cents, seen.new_count], [false, -4000, 2]);
  const refused = await post('/api/import/commit', file);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /does not add up/);
  assert.equal(count(), 0);

  const rows = seen.statement.rows.map((r) => ({ ...r, amount: (r.amount_cents / 100).toFixed(2) }));
  const fixed = { part: 0, rows: [...rows, { date: '2026-05-20', description: 'Library fine', amount: '-40' }] };
  assert.equal((await post('/api/import/preview', { ...file, statement: fixed })).body.statement.ready, true);
  for (const bad of [{ date: '2026-02-31', description: 'x', amount: '1' }, { date: '2026-05-01', description: ' ', amount: '1' }, { date: '2026-05-01', description: 'x', amount: 'ten' }]) {
    assert.equal((await post('/api/import/commit', { ...file, statement: { rows: [bad] } })).status, 400);
  }
  assert.equal((await post('/api/import/commit', { ...file, statement: fixed })).body.added, 3);
  assert.deepEqual(balance(accountId), [41000, '2026-05-31']);

  const other = add('savings');
  assert.equal((await post('/api/import/commit', { ...file, accountId: other, statement: { checked: true } })).body.added, 2);
});

test('a card statement headed for a bank account has to be confirmed', async (t) => {
  const { post, add } = await setup(t);
  const file = { filename: 's.pdf', accountId: add('checking'), content: await textOf('chaseCard') };
  const { statement } = (await post('/api/import/preview', file)).body;
  assert.deepEqual([statement.adds_up, statement.wrong_kind, statement.ready], [true, true, false]);
  assert.equal((await post('/api/import/commit', file)).status, 400);
});

test('the same months from a CSV and a PDF are not counted twice, in either order', async (t) => {
  const { post, add, count } = await setup(t);
  // The bank's CSV has other wording, and posts one row a day later.
  const csv = 'Date,Description,Amount\n11/03/2025,CORNER BAKERY,-45.60\n11/05/2025,CHECK #1201,-60.00\n11/14/2025,PAYROLL,2210.00\n'
    + '11/20/2025,CAPITAL ONE,-300.00\n11/20/2025,CHECK #1203,-200.00\n11/28/2025,INTEREST,0.15\n12/02/2025,CORNER BAKERY,-45.60\n';
  const files = { pdf: { filename: 's.pdf', content: await textOf('bofaChecking') }, csv: { filename: 'a.csv', content: csv } };
  for (const [first, second] of [['pdf', 'csv'], ['csv', 'pdf']]) {
    const accountId = add('checking');
    const before = count();
    await post('/api/import/commit', { ...files[first], accountId });
    await post('/api/import/commit', { ...files[second], accountId });
    assert.equal(count() - before, 7, `${first} then ${second}`);
  }
});

test('the watched folder offers PDF statements and leaves other PDFs alone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-pdf-'));
  const db = openDatabase(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const old = new Date(Date.now() - 60_000);
  const save = (name, bytes) => { fs.writeFileSync(path.join(dir, name), bytes); fs.utimesSync(path.join(dir, name), old, old); };
  save('statement.pdf', samples.wellsFargo());
  save('invoice.pdf', samples.invoice());
  save('scan.pdf', samples.scanned());
  save('recipe.pdf', makePdf([[[40, 40, 'Tomato soup for four']]]));
  const watched = createWatchedFolder({ read: () => dir, save: () => {} });
  const view = await watched.view(db);
  assert.equal(view.error, null);
  assert.deepEqual(view.files.map((f) => [f.filename, f.bank, f.rows, f.first_date]), [['statement.pdf', 'Wells Fargo', 5, '2026-03-03']]);
  assert.equal(view.others, 3);
  const opened = await watched.open(db, view.files[0].id);
  assert.equal(readFile(opened).statement.ready, true);
});

test('the PDF reader in the repository is exactly the published one', () => {
  const dir = new URL('../public/vendor/pdfjs/', import.meta.url);
  const { sha256 } = JSON.parse(fs.readFileSync(new URL('version.json', dir), 'utf8'));
  for (const [file, sum] of Object.entries(sha256)) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(new URL(file, dir))).digest('hex'), sum, file);
  }
});

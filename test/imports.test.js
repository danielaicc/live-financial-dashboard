import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { syncConnection } from '../src/services/sync.js';
import { addPlaidConnection } from '../src/services/connections.js';
import { createApp } from '../src/app.js';
import { report } from '../src/services/reports.js';
import { parseAmount, parseCsv, parseDate, readFile } from '../src/services/imports.js';
import { createFakePlaid, txn } from './fake-plaid.js';

// Made-up rows in each bank's real export layout.
const CHASE_CARD = `Transaction Date,Post Date,Description,Category,Type,Amount,Memo
01/15/2024,01/16/2024,AMAZON MKTPL*AB12C,Shopping,Sale,-25.99,
01/15/2024,01/16/2024,STARBUCKS 123,Food & Drink,Sale,-4.50,
01/15/2024,01/16/2024,STARBUCKS 123,Food & Drink,Sale,-4.50,
01/20/2024,01/20/2024,Payment Thank You-Mobile,,Payment,500.00,
02/08/2024,02/08/2024,PURCHASE INTEREST CHARGE,Fees & Adjustments,Fee,-310.25,
02/09/2024,02/09/2024,"RETURN, ""BIG"" STORE",Shopping,Return,15.00,
`;
const CITI = `Status,Date,Description,Debit,Credit,Member Name
Cleared,03/09/2024,INTEREST CHARGED TO STANDARD PURCH,180.10,,ALEX
Cleared,03/12/2024,ONLINE PAYMENT THANK YOU,,-400.00,ALEX
Cleared,03/14/2024,"CORNER GROCERY #123",56.20,,ALEX
Pending,03/15/2024,PENDING THING,9.99,,ALEX
`;
const CHASE_BANK = `Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #
CREDIT,04/01/2024,ACME PAYROLL PPD ID: 1234,3000.00,ACH_CREDIT,5000.00,,
DEBIT,04/02/2024,Online Transfer to SAV ...8615,-200.00,ACCT_XFER,4800.00,,
DEBIT,04/03/2024,CHASE CREDIT CRD AUTOPAY PPD ID: 999,-500.00,ACH_DEBIT,4300.00,,
`;
const OFX = `OFXHEADER:100
DATA:OFXSGML
<OFX><SIGNONMSGSRSV1><SONRS><FI><ORG>Citi</ORG></FI></SONRS></SIGNONMSGSRSV1>
<CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CCACCTFROM><ACCTID>4111111111113333</CCACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240505120000<TRNAMT>-12.34<FITID>abc1<NAME>CORNER DELI &amp; CO</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20240506120000<TRNAMT>-12.34<FITID>abc2<NAME>CORNER DELI &amp; CO</STMTTRN>
</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;

async function setup() {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  // Plaid's history on the card starts 2024-11-05; Amazon is categorized there.
  plaid.pages.set(null, {
    added: [
      txn('p1', { account_id: 'acc-card', date: '2024-11-05', amount: 77, name: 'AMAZON MKTPL*ZZ99', merchant_name: 'Amazon', personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES' } }),
      txn('p2', { account_id: 'acc-card', date: '2024-12-01', amount: 20, name: 'NETFLIX' }),
    ],
    nextCursor: 'c1',
    hasMore: false,
  });
  const id = await addPlaidConnection(db, plaid, 'public-x');
  await syncConnection(db, plaid, id);
  const ids = Object.fromEntries(db.prepare('SELECT provider_account_id, id FROM accounts').all().map((r) => [r.provider_account_id, r.id]));
  const app = createApp({ db, plaid });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { db, server, post, card: ids['acc-card'], checking: ids['acc-checking'] };
}

test('reading dates, amounts and quoted CSV fields', () => {
  assert.equal(parseDate('01/05/2024'), '2024-01-05');
  assert.equal(parseDate('1/5/24'), '2024-01-05');
  assert.equal(parseDate('20240105120000[-5:EST]'), '2024-01-05');
  assert.equal(parseDate('02/30/2024'), null);
  assert.equal(parseAmount('$1,234.56'), 123456);
  assert.equal(parseAmount('(12.00)'), -1200);
  assert.equal(parseAmount('-0.5'), -50);
  assert.equal(parseAmount('abc'), undefined);
  assert.deepEqual(parseCsv('a,"b ""c"", d"\n1,2'), [['a', 'b "c", d'], ['1', '2']]);
});

test('recognizes Chase card, Chase checking, Citi and QFX/OFX files', () => {
  const chase = readFile({ filename: 'Chase3333_Activity20241117.CSV', content: CHASE_CARD });
  assert.equal(chase.format, 'chase_card_csv');
  assert.equal(chase.rows[0].amount_cents, -2599, 'purchases are money out');
  assert.equal(chase.rows.at(-1).description, 'RETURN, "BIG" STORE');
  const citi = readFile({ filename: 'export.csv', content: CITI });
  assert.equal(citi.format, 'citi_csv');
  assert.deepEqual(citi.rows.map((r) => r.amount_cents), [-18010, 40000, -5620], 'credits are money in; pending rows wait');
  assert.equal(readFile({ filename: 'x.csv', content: CHASE_BANK }).format, 'chase_bank_csv');
  const ofx = readFile({ filename: 'card.qfx', content: OFX });
  assert.equal(ofx.account_hint, '3333');
  assert.equal(ofx.rows[0].description, 'CORNER DELI & CO');
  assert.throws(() => readFile({ filename: 's.pdf', content: '%PDF-1.7 ...' }), /PDF/);
  assert.throws(() => readFile({ filename: 'x.csv', content: 'hello,world\n1,2' }), /bank CSV/);
});

test('import: matched to the card, categorized, idempotent, and undoable', async () => {
  const { db, server, post, card } = await setup();
  try {
    const file = { filename: 'Chase3333_Activity20241117.CSV', content: CHASE_CARD };
    const preview = await post('/api/import/preview', file);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.account_id, card, 'matched by the last 4 digits in the file name');
    assert.equal(preview.body.new_count, 6, 'both identical Starbucks rows are kept');

    const done = await post('/api/import/commit', file);
    assert.equal(done.body.added, 6);
    const again = await post('/api/import/commit', file);
    assert.equal(again.body.added, 0, 'importing the same file again adds nothing');
    assert.equal(again.body.already_imported, 6);

    const rows = db.prepare(`SELECT description, category_primary, category_detailed FROM transactions WHERE source = 'import'`).all();
    const cat = (d) => rows.find((r) => r.description.startsWith(d));
    assert.equal(cat('AMAZON').category_detailed, 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE', "from Chase's own Shopping category");
    assert.equal(cat('STARBUCKS').category_primary, 'FOOD_AND_DRINK', "from Chase's own category");
    assert.equal(cat('Payment Thank You').category_detailed, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
    assert.equal(cat('PURCHASE INTEREST').category_detailed, 'BANK_FEES_INTEREST_CHARGE');

    // Imported rows count like synced ones.
    const r = report(db, 'production', { from: '2024-01-01', to: '2024-02-29' });
    assert.equal(r.summary.interest_cents, 31025);
    assert.equal(r.summary.income_cents, 0, 'a card payment and a refund are not income');
    assert.equal(r.summary.spending_cents, 2599 + 450 + 450 + 31025 - 1500);

    const { body: { imports } } = { body: await (await fetch(`http://127.0.0.1:${server.address().port}/api/imports`)).json() };
    assert.equal(imports[0].still_present, 0, 'the second batch added nothing');
    const undo = await post(`/api/imports/${imports[1].id}/undo`, {});
    assert.equal(undo.body.removed, 6);
    assert.equal(db.prepare(`SELECT COUNT(*) FROM transactions WHERE source = 'import'`).pluck().get(), 0);
  } finally {
    server.close();
  }
});

test('import: rows the bank already synced are skipped, including near where its history starts', async () => {
  const { db, server, post, card } = await setup();
  try {
    const overlap = `Transaction Date,Post Date,Description,Category,Type,Amount,Memo
11/01/2024,11/02/2024,OLD THING,Shopping,Sale,-10.00,
11/03/2024,11/04/2024,AMAZON MKTPL*ZZ99,Shopping,Sale,-77.00,
11/04/2024,11/04/2024,NEW SMALL THING,Shopping,Sale,-3.00,
11/20/2024,11/20/2024,SOMETHING PLAID HAS,Shopping,Sale,-20.00,
`;
    const p = await post('/api/import/commit', { filename: 'activity.csv', content: overlap, accountId: card });
    // Nov 1 is before Plaid's history: added. Nov 3 matches Plaid's Nov 5 Amazon by amount: skipped.
    // Nov 4 near the boundary with no match: added. Nov 20 is inside Plaid's history: skipped.
    assert.equal(p.body.added, 2);
    assert.equal(p.body.already_synced, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) FROM transactions WHERE amount_cents = -7700`).pluck().get(), 1);
  } finally {
    server.close();
  }
});

test('import: overlapping files and OFX ids never duplicate; a bad account choice is refused', async () => {
  const { db, server, post, card } = await setup();
  try {
    const a = await post('/api/import/commit', { filename: 'card.qfx', content: OFX });
    assert.equal(a.body.account_id, card, 'matched by the account number inside the QFX');
    assert.equal(a.body.added, 2);
    assert.equal((await post('/api/import/commit', { filename: 'card.qfx', content: OFX })).body.added, 0);

    const jan = CHASE_CARD.split('\n').slice(0, 4).join('\n');
    const janFeb = CHASE_CARD;
    await post('/api/import/commit', { filename: 'jan.csv', content: jan, accountId: card });
    const second = await post('/api/import/commit', { filename: 'janfeb.csv', content: janFeb, accountId: card });
    assert.equal(second.body.added, 3, 'only the rows not in the first file');
    assert.equal(db.prepare(`SELECT COUNT(*) FROM transactions WHERE description LIKE 'STARBUCKS%'`).pluck().get(), 2);

    assert.equal((await post('/api/import/preview', { filename: 'x.csv', content: CITI, accountId: 999 })).status, 400);
    const unsure = await post('/api/import/preview', { filename: 'x.csv', content: 'Date,Description,Amount\n05/01/2023,THING,-5\n' });
    assert.equal(unsure.body.account_id, null, 'asks which account when it cannot tell');
  } finally {
    server.close();
  }
});

test('Issue #32: bank category wins over learned category; learned category needs a strong match and only fills missing categories', async () => {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  plaid.pages.set(null, {
    added: [
      txn('p1', {
        account_id: 'acc-card',
        date: '2024-11-05',
        amount: 77,
        name: 'AMAZON MKTPL*ZZ99',
        merchant_name: 'Amazon',
        personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES' },
      }),
      txn('p2', {
        account_id: 'acc-card',
        date: '2024-11-06',
        amount: 42,
        name: 'CORNER GROCERY #101',
        merchant_name: 'Corner Grocery',
        personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' },
      }),
      txn('p3', {
        account_id: 'acc-card',
        date: '2024-11-07',
        amount: 16,
        name: 'NETFLIX',
        merchant_name: 'Netflix',
        personal_finance_category: { primary: 'ENTERTAINMENT', detailed: 'ENTERTAINMENT_TV_AND_MOVIES' },
      }),
    ],
    nextCursor: 'c1',
    hasMore: false,
  });
  const connId = await addPlaidConnection(db, plaid, 'public-x');
  await syncConnection(db, plaid, connId);
  const card = db.prepare(`SELECT id FROM accounts WHERE provider_account_id = 'acc-card'`).pluck().get();

  const app = createApp({ db, plaid });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (reqPath, body) => {
    const res = await fetch(base + reqPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    const csv = [
      'Transaction Date,Post Date,Description,Category,Type,Amount,Memo',
      // 1. Bank category present ("Gasoline"): must win over learned "Corner Grocery".
      '06/01/2024,06/02/2024,CORNER GAS #12,Gasoline,Sale,-45.00,',
      // 2. Bank category absent + strong multi-word match ("AMAZON MKTPL" & "CORNER GROCERY"): learned applies.
      '06/02/2024,06/03/2024,AMAZON MKTPL*AB12C,,Sale,-19.99,',
      '06/03/2024,06/04/2024,CORNER GROCERY #45,,Sale,-31.50,',
      // 3. Bank category absent + exact single-word merchant ("NETFLIX"): learned applies.
      '06/04/2024,06/05/2024,NETFLIX,,Sale,-15.99,',
      // 4. Bank category absent + only a shared first word ("CORNER"): must NOT match Corner Grocery.
      '06/05/2024,06/06/2024,CORNER GAS #99,,Sale,-38.00,',
    ].join('\n') + '\n';

    const preview = await post('/api/import/preview', { filename: 'Chase3333_Activity.csv', content: csv, accountId: card });
    assert.equal(preview.status, 200);
    const byDescPreview = Object.fromEntries(preview.body.sample.map((r) => [r.description, r]));
    assert.equal(byDescPreview['CORNER GAS #12'].category_primary, 'TRANSPORTATION');
    assert.equal(byDescPreview['CORNER GAS #12'].category_detailed, 'TRANSPORTATION_GAS');

    const first = await post('/api/import/commit', { filename: 'Chase3333_Activity.csv', content: csv, accountId: card });
    assert.equal(first.status, 200);
    assert.equal(first.body.added, 5);

    const rows = db
      .prepare(`SELECT description, category_primary, category_detailed FROM transactions WHERE source = 'import'`)
      .all();
    const byDesc = Object.fromEntries(rows.map((r) => [r.description, r]));

    assert.equal(byDesc['CORNER GAS #12'].category_primary, 'TRANSPORTATION');
    assert.equal(byDesc['CORNER GAS #12'].category_detailed, 'TRANSPORTATION_GAS');
    assert.equal(byDesc['AMAZON MKTPL*AB12C'].category_primary, 'GENERAL_MERCHANDISE');
    assert.equal(byDesc['AMAZON MKTPL*AB12C'].category_detailed, 'GENERAL_MERCHANDISE_ONLINE_MARKETPLACES');
    assert.equal(byDesc['CORNER GROCERY #45'].category_primary, 'FOOD_AND_DRINK');
    assert.equal(byDesc['CORNER GROCERY #45'].category_detailed, 'FOOD_AND_DRINK_GROCERIES');
    assert.equal(byDesc['NETFLIX'].category_primary, 'ENTERTAINMENT');
    assert.equal(byDesc['NETFLIX'].category_detailed, 'ENTERTAINMENT_TV_AND_MOVIES');
    assert.equal(byDesc['CORNER GAS #99'].category_primary, null, 'a shared first word alone must not guess a category');

    // 5. Re-importing the exact same file still finds every duplicate.
    const second = await post('/api/import/commit', { filename: 'Chase3333_Activity.csv', content: csv, accountId: card });
    assert.equal(second.status, 200);
    assert.equal(second.body.added, 0);
    assert.equal(second.body.already_imported, 5);
  } finally {
    server.close();
  }
});

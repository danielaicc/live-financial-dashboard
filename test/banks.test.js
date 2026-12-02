import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createWebLogin } from '../src/webAuth.js';
import { createDisabledPlaidClient } from '../src/plaid/client.js';
import { categorize, guessAccount, readFile } from '../src/services/imports.js';
import { report } from '../src/services/reports.js';

// Made-up rows in each bank's real export layout.
const FILES = {
  bofa_bank_csv: `Description,,Summary Amt.
Beginning balance as of 01/01/2024,,"1,000.00"
Total credits,,"3,000.00"
Total debits,,"-245.10"
Ending balance as of 01/31/2024,,"3,754.90"

Date,Description,Amount,Running Bal.
01/01/2024,Beginning balance as of 01/01/2024,,"1,000.00"
01/03/2024,"ACME CORP DES:PAYROLL ID:123","3,000.00","4,000.00"
01/05/2024,"CHECKCARD 0104 CORNER GROCERY","-45.10","3,954.90"
01/09/2024,"CAPITAL ONE DES:MOBILE PMT ID:9","-200.00","3,754.90"
`,
  bofa_card_csv: `Posted Date,Reference Number,Payee,Address,Amount
01/12/2024,24492154011000012345678,"CORNER GROCERY","SPRINGFIELD  IL ",-23.45
01/20/2024,74046584020000098765432,"PAYMENT - THANK YOU","",150.00
`,
  wells_fargo_csv: `"01/04/2024","-12.99","*","","PURCHASE AUTHORIZED ON 01/03 STREAMING CO"
"01/05/2024","2500.00","*","","ACME CORP PAYROLL"
"01/08/2024","-80.00","*","1021","CHECK # 1021"
`,
  capital_one_card_csv: `Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit
2024-01-10,2024-01-11,4321,CORNER BISTRO,Dining,31.20,
2024-01-15,2024-01-15,4321,CAPITAL ONE MOBILE PYMT,Payment/Credit,,250.00
`,
  capital_one_bank_csv: `Account Number,Transaction Description,Transaction Date,Transaction Type,Transaction Amount,Balance
8765,Deposit from ACME CORP PAYROLL,01/12/24,Credit,1200.00,2200.00
8765,Debit Card Purchase - CORNER GROCERY,01/13/24,Debit,60.25,2139.75
`,
  amex_csv: `Date,Description,Card Member,Account #,Amount,Extended Details,Appears On Your Statement As,Address,City/State,Zip Code,Country,Reference,Category
01/06/2024,CORNER GROCERY,ALEX RIVERA,-51009,82.14,"x",CORNER GROCERY,"1 MAIN ST","SPRINGFIELD
IL",62701,UNITED STATES,'320240060123456789',Merchandise & Supplies-Groceries
01/18/2024,ONLINE PAYMENT - THANK YOU,ALEX RIVERA,-51009,-300.00,"x",ONLINE PAYMENT - THANK YOU,,,,,'320240180123456789',
`,
  discover_card_csv: `Trans. Date,Post Date,Description,Amount,Category
01/07/2024,01/08/2024,"CORNER GAS #12",40.00,"Gasoline"
01/19/2024,01/19/2024,"INTERNET PAYMENT - THANK YOU",-120.00,"Payments and Credits"
01/25/2024,01/25/2024,"INTEREST CHARGE ON PURCHASES",9.31,"Interest"
`,
  apple_card_csv: `Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By
01/09/2024,01/10/2024,"CORNER CAFE 1 MAIN ST","Corner Cafe","Restaurants","Purchase","6.75","Alex Rivera"
01/21/2024,01/21/2024,"ACH DEPOSIT INTERNET TRANSFER","Ach Deposit","Payment","Payment","-90.00","Alex Rivera"
`,
  us_bank_csv: `"Date","Transaction","Name","Memo","Amount"
"2024-01-11","DEBIT","CORNER HARDWARE","Download from usbank.com.","-18.40"
"2024-01-12","CREDIT","ACME CORP PAYROLL","Download from usbank.com.","900.00"
`,
};

const EXPECTED = {
  bofa_bank_csv: { bank: 'Bank of America', is_card: false, amounts: [300000, -4510, -20000] },
  bofa_card_csv: { bank: 'Bank of America', is_card: true, amounts: [-2345, 15000] },
  wells_fargo_csv: { bank: 'Wells Fargo', is_card: null, amounts: [-1299, 250000, -8000] },
  capital_one_card_csv: { bank: 'Capital One', is_card: true, amounts: [-3120, 25000], hint: '4321' },
  capital_one_bank_csv: { bank: 'Capital One', is_card: false, amounts: [120000, -6025], hint: '8765' },
  amex_csv: { bank: 'American Express', is_card: true, amounts: [-8214, 30000], hint: '1009' },
  discover_card_csv: { bank: 'Discover', is_card: true, amounts: [-4000, 12000, -931] },
  apple_card_csv: { bank: 'Apple Card', is_card: true, amounts: [-675, 9000] },
  us_bank_csv: { bank: 'U.S. Bank', is_card: null, amounts: [-1840, 90000] },
};

for (const [format, content] of Object.entries(FILES)) {
  test(`reads ${format}: recognized, money in is positive, nothing skipped`, () => {
    const parsed = readFile({ filename: 'download.csv', content });
    const want = EXPECTED[format];
    assert.equal(parsed.format, format);
    assert.equal(parsed.bank, want.bank);
    assert.equal(parsed.is_card, want.is_card);
    assert.deepEqual(parsed.rows.map((r) => r.amount_cents), want.amounts);
    assert.deepEqual(parsed.skipped_lines, []);
    assert.equal(parsed.account_hint ?? null, want.hint ?? null);
    assert.ok(parsed.rows.every((r) => /^2024-01-\d\d$/.test(r.date) && r.description));
  });
}

test('unknown banks: debit/credit columns, a Debit/Credit word, and positive-purchase card files', () => {
  const twoCols = readFile({ filename: 'x.csv', content: 'Date,Payee,Withdrawals,Deposits\n2024-02-01,RENT,1200.00,\n2024-02-02,REFUND,,15.00\n' });
  assert.equal(twoCols.format, 'generic_csv');
  assert.deepEqual(twoCols.rows.map((r) => r.amount_cents), [-120000, 1500]);
  const word = readFile({ filename: 'x.csv', content: 'Date,Description,Type,Amount\n2024-02-01,RENT,Debit,1200.00\n2024-02-02,PAY,Credit,2000.00\n' });
  assert.deepEqual(word.rows.map((r) => r.amount_cents), [-120000, 200000]);
  const card = 'Date,Description,Amount\n2024-02-01,SHOP A,10.00\n2024-02-02,SHOP B,20.00\n2024-02-03,PAYMENT,-30.00\n';
  assert.deepEqual(readFile({ filename: 'x.csv', content: card }, { isCard: true }).rows.map((r) => r.amount_cents), [-1000, -2000, 3000]);
  assert.deepEqual(readFile({ filename: 'x.csv', content: card }, { isCard: false }).rows.map((r) => r.amount_cents), [1000, 2000, -3000]);
});

test("the banks' own categories and card payments are understood", () => {
  const cat = (format, i, isCard) => categorize(readFile({ filename: 'x.csv', content: FILES[format] }).rows[i], { isCard, learned: new Map() });
  assert.equal(cat('capital_one_card_csv', 0, true).detailed, 'FOOD_AND_DRINK_RESTAURANT');
  assert.equal(cat('capital_one_card_csv', 1, true).detailed, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  assert.equal(cat('amex_csv', 0, true).detailed, 'FOOD_AND_DRINK_GROCERIES');
  assert.equal(cat('amex_csv', 1, true).detailed, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  assert.equal(cat('discover_card_csv', 0, true).detailed, 'TRANSPORTATION_GAS');
  assert.equal(cat('discover_card_csv', 2, true).detailed, 'BANK_FEES_INTEREST_CHARGE');
  assert.equal(cat('apple_card_csv', 0, true).detailed, 'FOOD_AND_DRINK_RESTAURANT');
  assert.equal(cat('bofa_card_csv', 1, true).detailed, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  assert.equal(cat('bofa_bank_csv', 0, false).detailed, 'INCOME_WAGES');
  assert.equal(cat('bofa_bank_csv', 2, false).detailed, 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'paying a card from checking is not spending');
  assert.equal(cat('bofa_bank_csv', 1, false).primary, null, 'an ordinary purchase is left for you to see as uncategorized');
});

test('a file is matched to the right bank, not one with a similar name', () => {
  const accounts = [
    { id: 1, institution: 'Bank of America', name: 'Cash Rewards', type: 'credit', mask: '1111' },
    { id: 2, institution: 'American Express', name: 'Gold Card', type: 'credit', mask: '1009' },
    { id: 3, institution: 'U.S. Bank', name: 'Checking', type: 'depository', mask: '2222' },
  ];
  const guess = (format) => guessAccount(accounts, { filename: 'download.csv', parsed: readFile({ filename: 'download.csv', content: FILES[format] }) });
  assert.equal(guess('bofa_card_csv').account_id, 1);
  assert.equal(guess('amex_csv').account_id, 2);
  assert.equal(guess('us_bank_csv').account_id, 3);
  assert.equal(guess('discover_card_csv').account_id, null, 'no Discover account: ask');
});

async function startFilesOnly(opts = {}) {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createDisabledPlaidClient(), ...opts(db) });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, headers = {}) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  return { db, server, base, post };
}

test('no Plaid at all: add your own account, import a bank file into it, see it in reports', async () => {
  const { db, server, base, post } = await startFilesOnly(() => ({}));
  try {
    assert.equal((await post('/api/accounts', { name: '', kind: 'credit_card' })).status, 400);
    assert.equal((await post('/api/accounts', { name: 'Venture', kind: 'spaceship' })).status, 400);
    const made = await post('/api/accounts', { name: 'Venture', institution: 'Capital One', kind: 'credit_card', mask: '4321', balance: '512.30' });
    assert.equal(made.status, 201);
    const card = made.body.accounts.find((a) => a.id === made.body.id);
    assert.equal(card.institution, 'Capital One');
    assert.equal(card.is_card, true);
    assert.equal(card.balance_cents, 51230);
    assert.equal(card.connection_id, null);

    const file = { filename: 'transactions.csv', content: FILES.capital_one_card_csv };
    const preview = await post('/api/import/preview', file);
    assert.equal(preview.body.account_id, card.id, 'matched by the card number in the file');
    assert.equal(preview.body.new_count, 2);
    assert.equal((await post('/api/import/commit', file)).body.added, 2);
    assert.equal((await post('/api/import/commit', file)).body.added, 0);

    const r = report(db, 'production', { from: '2024-01-01', to: '2024-01-31' });
    assert.equal(r.summary.spending_cents, 3120);
    assert.equal(r.summary.income_cents, 0);

    assert.equal((await post(`/api/accounts/${card.id}/balance`, { balance: '480' })).body.accounts[0].balance_cents, 48000);
    const gone = await post(`/api/accounts/${card.id}/delete`);
    assert.deepEqual(gone.body, { deleted: true, transactions: 2 });
    assert.equal(db.prepare('SELECT COUNT(*) FROM transactions').pluck().get(), 0);
    assert.equal((await (await fetch(`${base}/api/meta`)).json()).accounts.length, 0);
  } finally {
    server.close();
  }
});

test('accounts that came from a bank connection cannot be deleted or re-balanced by hand', async () => {
  const { db, server, post } = await startFilesOnly(() => ({}));
  try {
    const conn = db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token) VALUES ('plaid', 'production', 'i', 'x')`).run().lastInsertRowid;
    const id = db.prepare(`INSERT INTO accounts (connection_id, provider_account_id, name, type, kind) VALUES (?, 'a', 'Checking', 'depository', 'asset')`).run(conn).lastInsertRowid;
    assert.equal((await post(`/api/accounts/${id}/delete`)).status, 404);
    assert.equal((await post(`/api/accounts/${id}/balance`, { balance: '1' })).status, 404);
  } finally {
    server.close();
  }
});

test('reachable from other devices (Docker, home network): every page needs the password, and plain http sign-in works', async () => {
  const PASSWORD = 'abcde-fghjk-mnpqr-stuvw-xyz23';
  const { server, base, post } = await startFilesOnly((db) => ({ webLogin: createWebLogin({ db, password: PASSWORD, always: true }) }));
  try {
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    assert.equal((await fetch(base, { redirect: 'manual' })).status, 302);
    assert.equal((await post('/login', { password: 'nope' })).status, 401);
    const ok = await post('/login', { password: PASSWORD });
    const cookie = ok.headers.get('set-cookie');
    assert.ok(!/Secure/.test(cookie), 'a Secure cookie would be dropped on plain http');
    assert.equal((await fetch(`${base}/api/status`, { headers: { Cookie: cookie.split(';')[0] } })).status, 200);
    const viaProxy = await post('/login', { password: PASSWORD }, { 'X-Forwarded-Proto': 'https' });
    assert.match(viaProxy.headers.get('set-cookie'), /Secure/);
  } finally {
    server.close();
  }
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import {
  ManualEntryError,
  addManualEntry,
  addRepayment,
  deleteManualEntry,
  deleteRepayment,
  listManualEntries,
  manualEntriesSummary,
  toCents,
  updateManualEntry,
} from '../src/services/manualEntries.js';

const loanInput = { type: 'loan', date: '2026-08-15', amount: '12,500.00', counterparty: 'Alex Rivera', description: 'Car repair', category: 'transportation' };

test('toCents accepts dollars in common formats and rejects bad amounts', () => {
  assert.equal(toCents({ amount: '$5,000' }), 500000);
  assert.equal(toCents({ amount: 1234.56 }), 123456);
  assert.equal(toCents({ amountCents: 99 }), 99);
  for (const bad of [{ amount: '0' }, { amount: '-5' }, { amount: 'abc' }, {}]) {
    assert.throws(() => toCents(bad), ManualEntryError);
  }
});

test('loans track repayments; gifts are never owed', () => {
  const db = openDatabase(':memory:');
  const loan = addManualEntry(db, loanInput);
  assert.equal(loan.amount_cents, 1250000);
  assert.equal(loan.category, 'TRANSPORTATION');
  assert.equal(loan.outstanding_cents, 1250000);

  addManualEntry(db, { type: 'gift', date: '2026-09-01', amount: 300, counterparty: 'alex rivera', description: 'Groceries' });
  addManualEntry(db, { type: 'gift', date: '2026-10-01', amount: 50, counterparty: 'Grandma', description: 'Birthday' });

  const afterPay = addRepayment(db, loan.id, { date: '2026-10-01', amount: 2500 });
  assert.equal(afterPay.repaid_cents, 250000);
  assert.equal(afterPay.outstanding_cents, 1000000);
  assert.equal(afterPay.repayments.length, 1);

  assert.throws(() => addRepayment(db, loan.id, { date: '2026-10-02', amount: 20000 }), /still owed/);
  const gift = listManualEntries(db, { type: 'gift' })[0];
  assert.throws(() => addRepayment(db, gift.id, { date: '2026-10-02', amount: 1 }), /gifts are not repaid/);

  const s = manualEntriesSummary(db);
  assert.equal(s.entryCount, 3);
  assert.equal(s.loansOutstandingCents, 1000000);
  assert.equal(s.giftsTotalCents, 35000);
  const person = s.byCounterparty.find((p) => p.counterparty.toLowerCase() === 'alex rivera');
  assert.equal(person.outstandingCents, 1000000);
  assert.equal(person.giftsCents, 30000, 'counterparty grouping ignores case');
  assert.equal(s.byCategory[0].category, 'TRANSPORTATION');

  assert.equal(listManualEntries(db, { openOnly: true }).length, 1);
  assert.equal(listManualEntries(db, { counterparty: 'GRANDMA' }).length, 1);
  assert.equal(listManualEntries(db, { from: '2026-09-01', to: '2026-09-30' }).length, 1);

  assert.throws(() => updateManualEntry(db, loan.id, { type: 'gift' }), /repayments/);
  deleteRepayment(db, afterPay.repayments[0].id);
  assert.equal(updateManualEntry(db, loan.id, { type: 'gift' }).outstanding_cents, 0);

  assert.equal(deleteManualEntry(db, loan.id), true);
  assert.equal(manualEntriesSummary(db).entryCount, 2);
});

test('validation gives plain-English errors', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => addManualEntry(db, { ...loanInput, type: 'grant' }), /loan.*gift/);
  assert.throws(() => addManualEntry(db, { ...loanInput, date: '08/15/2026' }), /date/);
  assert.throws(() => addManualEntry(db, { ...loanInput, counterparty: '  ' }), /counterparty/);
  assert.throws(() => addManualEntry(db, { ...loanInput, description: '' }), /description/);
});

let ctx;
before(async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'sandbox' }) });
  await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const post = (path, body) =>
        fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
      ctx = { server, base, post };
      resolve();
    });
  });
});
after(() => ctx.server.close());

test('API: add, repay, list, delete', async () => {
  const { base, post } = ctx;
  const created = await post('/api/manual-entries', loanInput);
  assert.equal(created.status, 201);
  const { entry } = await created.json();

  const bad = await post('/api/manual-entries', { ...loanInput, amount: '-1' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /Amount/);

  const paid = await post(`/api/manual-entries/${entry.id}/repayments`, { date: '2026-11-01', amount: '500' });
  assert.equal(paid.status, 201);
  assert.equal((await paid.json()).entry.outstanding_cents, 1200000);

  assert.equal((await post('/api/manual-entries/9999/repayments', { date: '2026-11-01', amount: 1 })).status, 404);

  const list = await (await fetch(`${base}/api/manual-entries?type=loan`)).json();
  assert.equal(list.entries.length, 1);
  assert.equal(list.summary.loansOutstandingCents, 1200000);

  const one = await (await fetch(`${base}/api/manual-entries/${entry.id}`)).json();
  assert.equal(one.entry.repayments.length, 1);

  assert.equal((await post(`/api/manual-entries/${entry.id}/delete`)).status, 200);
  assert.equal((await fetch(`${base}/api/manual-entries/${entry.id}`)).status, 404);
});

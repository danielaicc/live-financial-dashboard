import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { syncConnection } from '../src/services/sync.js';
import { addPlaidConnection } from '../src/services/connections.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp/server.js';
import { stripLabels } from '../src/mcp/untrusted.js';
import { displayName, resolveAccountIds, saveGroup, setNickname } from '../src/services/accountSettings.js';
import { INTEREST_CATEGORY, interestReport, overview, report, reportCsv } from '../src/services/reports.js';
import { createFakePlaid, plaidError, txn } from './fake-plaid.js';

const TODAY = '2026-11-20';
const fees = (detailed, extra = {}) => ({ personal_finance_category: { primary: 'BANK_FEES', detailed }, merchant_name: null, ...extra });

/** Checking + one card, with spending, income, interest, a fee, a bounced payment and transfers. */
async function seeded() {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid({ env: 'production' });
  plaid.pages.set(null, {
    added: [
      txn('pay', { date: '2026-11-01', amount: -3000, name: 'PAYROLL', merchant_name: null, personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }),
      txn('food', { date: '2026-11-03', account_id: 'acc-card', amount: 80, name: 'Dinner', merchant_name: 'Bistro', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' } }),
      txn('int-nov', { date: '2026-11-08', account_id: 'acc-card', amount: 12.5, name: 'PURCHASE INTEREST CHARGE', ...fees('BANK_FEES_INTEREST_CHARGE') }),
      txn('int-oct', { date: '2026-10-08', account_id: 'acc-card', amount: 10, name: 'PURCHASE INTEREST CHARGE', ...fees('BANK_FEES_INTEREST_CHARGE') }),
      // Interest with no category: found by its description.
      txn('int-sep', { date: '2026-09-08', account_id: 'acc-card', amount: 9, name: 'INTEREST CHARGED TO STANDARD PURCH', merchant_name: null, personal_finance_category: null }),
      txn('annual', { date: '2026-11-02', account_id: 'acc-card', amount: 95, name: 'ANNUAL MEMBERSHIP FEE', ...fees('BANK_FEES_OTHER_BANK_FEES') }),
      // A bounced ACH that came back to checking: not a fee, not income.
      txn('returned', { date: '2026-11-04', amount: -500, name: 'Returned Insufficient Funds - ACH Txn', ...fees('BANK_FEES_INSUFFICIENT_FUNDS') }),
      // A card payment that bounced: not spending.
      txn('ret-card', { date: '2026-11-05', account_id: 'acc-card', amount: 300, name: 'Returned Payment', merchant_name: null, personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_OTHER_PAYMENT' } }),
      txn('cardpay', { date: '2026-11-10', amount: 300, name: 'CARD PAYMENT', merchant_name: null, personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }),
      txn('coffee', { date: '2026-11-12', amount: 6.25, name: 'Formula =1+1 shop', merchant_name: '=HYPERLINK("x")' }),
    ],
    nextCursor: 'c1',
    hasMore: false,
  });
  const connectionId = await addPlaidConnection(db, plaid, 'public-x');
  const first = await syncConnection(db, plaid, connectionId, { now: new Date('2026-11-20T12:00:00') });
  const ids = Object.fromEntries(db.prepare('SELECT provider_account_id, id FROM accounts').all().map((r) => [r.provider_account_id, r.id]));
  return { db, plaid, connectionId, first, checking: ids['acc-checking'], card: ids['acc-card'] };
}

test('card details (APR, statement, due date) are saved during sync', async () => {
  const { db, first, card } = await seeded();
  assert.equal(first.liabilities.status, 'ok');
  const d = db.prepare('SELECT * FROM credit_card_details WHERE account_id = ?').get(card);
  assert.equal(d.purchase_apr, 24.99);
  assert.equal(d.minimum_payment_cents, 3500);
  assert.equal(d.last_statement_balance_cents, 39550);
  assert.equal(d.next_payment_due_date, '2026-11-25');
  assert.equal(d.statement_interest_cents, 825);
  assert.equal(JSON.parse(d.aprs_json).length, 2);
});

test('banks without permission for card details: marked, not retried, retried after the OK', async () => {
  const { db, plaid, connectionId } = await seeded();
  db.prepare('UPDATE connections SET liabilities_status = NULL').run();
  plaid.errors.getLiabilities = [plaidError('ADDITIONAL_CONSENT_REQUIRED')];
  const r1 = await syncConnection(db, plaid, connectionId);
  assert.equal(r1.ok, true, 'the regular sync still works');
  assert.equal(r1.liabilities.status, 'consent_required');

  const before = plaid.calls.filter((c) => c[0] === 'getLiabilities').length;
  const r2 = await syncConnection(db, plaid, connectionId);
  assert.equal(r2.liabilities.skipped, true);
  assert.equal(plaid.calls.filter((c) => c[0] === 'getLiabilities').length, before, 'no repeated calls while waiting for the OK');

  const r3 = await syncConnection(db, plaid, connectionId, { forceLiabilities: true });
  assert.equal(r3.liabilities.status, 'ok');
});

test('interest, fees, bounced payments and transfers are classified correctly', async () => {
  const { db } = await seeded();
  const r = report(db, 'production', { from: '2026-11-01', to: '2026-11-30' });
  assert.equal(r.summary.income_cents, 300000, 'a returned payment is not income');
  assert.equal(r.summary.interest_cents, 1250);
  assert.equal(r.summary.fees_cents, 9500, 'annual fee counts; the bounced payment does not');
  // Spending: dinner 80 + interest 12.50 + fee 95 + coffee 6.25. Not the card payment or bounced payment.
  assert.equal(r.summary.spending_cents, 19375);
  const interestRow = r.by_category.find((c) => c.category === INTEREST_CATEGORY);
  assert.equal(interestRow.spending_cents, 1250);
  assert.equal(interestRow.label, 'Card interest');

  const onlyInterest = report(db, 'production', { type: 'interest' });
  assert.equal(onlyInterest.summary.transaction_count, 3, 'uncategorized interest is found by description');
  const byCategory = report(db, 'production', { category: INTEREST_CATEGORY });
  assert.equal(byCategory.summary.interest_cents, 3150);
  assert.equal(report(db, 'production', { type: 'transfers', from: '2026-11-01' }).summary.transaction_count, 3);
  assert.ok(!r.top_merchants.some((m) => /INTEREST/.test(m.merchant)), 'interest is not a merchant');
});

test('reports filter by account, text, amount and date, and page through results', async () => {
  const { db, card, checking } = await seeded();
  const cardOnly = report(db, 'production', { accountIds: [card], from: '2026-11-01' });
  assert.ok(cardOnly.transactions.every((t) => t.account_id === card));
  assert.equal(report(db, 'production', { text: 'bistro' }).summary.transaction_count, 1);
  assert.equal(report(db, 'production', { minAmountCents: 9000, type: 'spending' }).summary.transaction_count, 1);
  const page = report(db, 'production', { limit: 2, offset: 2, sort: 'date_asc' });
  assert.equal(page.transactions.length, 2);
  assert.equal(page.page.total, 10);
  assert.deepEqual(report(db, 'production', { accountIds: [] }).summary.transaction_count, 0, 'an empty group matches nothing');
  assert.throws(() => report(db, 'production', { from: 'yesterday' }), RangeError);
  assert.equal(report(db, 'production', { accountIds: [checking], type: 'income' }).summary.income_cents, 300000);
});

test('CSV export neutralizes spreadsheet formulas', async () => {
  const { db } = await seeded();
  const csv = reportCsv(db, 'production', { text: 'Formula' });
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /-6\.25/, 'negative amounts stay numbers');
  assert.equal(csv.split('\n')[0], 'Date,Account,Description,Merchant,Category,Detailed category,Kind,Amount,Pending,Note');
});

test('interest report: per card, per month, pace and APR', async () => {
  const { db, card } = await seeded();
  const r = interestReport(db, 'production', { from: '2026-09-01', to: '2026-11-20', today: TODAY });
  assert.equal(r.totals.interest_cents, 3150);
  assert.equal(r.totals.fees_cents, 9500);
  const c = r.by_card.find((x) => x.account_id === card);
  assert.equal(c.purchase_apr, 24.99);
  assert.deepEqual(c.series.map((x) => x.interest_cents), [900, 1000, 1250]);
  // Pace uses complete months only (Sep and Oct): (900 + 1000) / 2 * 12.
  assert.equal(r.totals.pace_per_year_cents, 11400);
  assert.equal(r.charges.length, 4);
});

test('nicknames, groups and the overview for a selection', async () => {
  const { db, card, checking } = await seeded();
  assert.equal(displayName({ name: 'CREDIT CARD', institution_name: 'Chase', mask: '0024' }), 'Chase Credit Card ••0024');
  assert.equal(displayName({ name: 'IRA', mask: '0000' }), 'IRA ••0000');
  setNickname(db, card, '  Travel card ');
  const g = saveGroup(db, { name: 'Daily', accountIds: [card, checking] });
  assert.deepEqual(resolveAccountIds(db, { group: 'daily' }).sort(), [card, checking].sort());
  assert.throws(() => saveGroup(db, { name: 'DAILY', accountIds: [] }), /already a group/);
  assert.throws(() => resolveAccountIds(db, { group: 'nope' }), /No group/);

  const o = overview(db, 'production', { accountIds: [card], today: TODAY });
  assert.equal(o.cards.length, 1);
  assert.equal(o.cards[0].display_name, 'Travel card');
  assert.equal(o.cards[0].card_details.purchase_apr, 24.99);
  assert.equal(o.cards[0].groups[0].name, 'Daily');
  assert.equal(o.this_month.interest_cents, 1250);
  assert.equal(o.months.length, 12);
  assert.equal(o.upcoming_payments[0].due_date, '2026-11-25');
  assert.ok(o.insights.some((i) => /payment due in 5 days/.test(i.text)));
  assert.equal(g.account_ids.length, 2);
});

test('web API: overview, report, CSV, nicknames, groups and the interest-rate permission', async () => {
  const { db, plaid, card, connectionId } = await seeded();
  const { createLinkSessionRoutes, createLinkSessionsService } = await import('../src/services/linkSessions.js');
  const linkSessions = createLinkSessionsService({ db, plaid, environment: plaid.env, autoPoll: false, error: () => {} });
  const app = createApp({
    db,
    plaid,
    routes: [createLinkSessionRoutes({ linkSessions })],
    capabilities: { linkSessions: true },
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post(`/api/accounts/${card}/nickname`, { nickname: 'Travel card' })).status, 200);
    const created = await post('/api/groups', { name: 'Cards I use', accountIds: [card] });
    assert.equal(created.status, 201);
    const { group } = await created.json();

    const ov = await (await fetch(`${base}/api/overview?group=${group.id}&month=2026-11`)).json();
    assert.equal(ov.cards[0].display_name, 'Travel card');
    const rep = await (await fetch(`${base}/api/report?scope=cards&type=interest&from=2026-01-01`)).json();
    assert.equal(rep.summary.transaction_count, 3);
    assert.equal(rep.transactions[0].account_name, 'Travel card');
    assert.equal((await fetch(`${base}/api/report?min=abc`)).status, 400);
    assert.equal((await fetch(`${base}/api/report?from=nope`)).status, 400);

    const csv = await fetch(`${base}/api/report.csv?from=2026-11-01&to=2026-11-30`);
    assert.match(csv.headers.get('content-disposition'), /transactions-2026-11-01-to-2026-11-30\.csv/);
    const meta = await (await fetch(`${base}/api/meta`)).json();
    assert.equal(meta.groups[0].name, 'Cards I use');
    assert.ok(meta.categories.some((c) => c.category === INTEREST_CATEGORY));

    // Asking for card-detail permission uses update mode, never a new connection.
    const aprRes = await post('/api/link/sessions', { connectionId, addProducts: ['liabilities', 'auth'] });
    assert.equal(aprRes.status, 200);
    const [, opts] = plaid.calls.filter((c) => c[0] === 'createLinkToken').at(-1);
    assert.deepEqual(opts.addProducts, ['liabilities'], 'only liabilities may be added');
    assert.ok(opts.accessToken);

    assert.equal((await post(`/api/groups/${group.id}/delete`, {})).status, 200);
    assert.equal((await post('/api/groups', { name: '' })).status, 400);
  } finally {
    linkSessions.retire();
    server.close();
  }
});

test('AI connector: card details, interest and reports by nickname or group', async () => {
  const { db, card } = await seeded();
  setNickname(db, card, 'Travel card');
  saveGroup(db, { name: 'Travel cards', accountIds: [card] });
  const server = await createMcpServer({ db, environment: 'production', manual: null, today: TODAY });
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args = {}) => stripLabels((await client.callTool({ name, arguments: args })).structuredContent);

  const cards = await call('card_details', { account: 'travel card' });
  assert.equal(cards.cards.length, 1);
  assert.equal(cards.cards[0].purchase_apr_percent, 24.99);
  assert.equal(cards.cards[0].minimum_payment, 35, 'money comes back in dollars');

  const interest = await call('interest_report', { group: 'Travel cards', from: '2026-01-01', to: TODAY });
  assert.equal(interest.totals.interest, 31.5);

  const rep = await call('report', { account: 'Travel card', type: 'fees', limit: 5 });
  assert.equal(rep.summary.fees, 95);
  const groups = await call('list_groups');
  assert.deepEqual(groups.groups[0].accounts, ['Travel card']);
  const accounts = await call('list_accounts');
  assert.ok(accounts.accounts.some((x) => x.name === 'Travel card' && x.nickname === 'Travel card'));
  await client.close();
});

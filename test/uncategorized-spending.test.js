import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { addFileAccount } from '../src/services/accounts.js';
import { overview, report, reportCsv } from '../src/services/reports.js';
import { cashFlowByMonth, searchTransactions, spendingByCategory } from '../src/services/dashboard.js';
import { createFakePlaid } from './fake-plaid.js';

const NO_CATEGORY_CSV = `Date,Description,Amount
2026-12-01,LANDLORD RENT,-950.00
2026-12-02,CORNER SHOP,-25.50
2026-12-03,TOWN HARDWARE,-44.50
2026-12-04,LOCAL BAKERY RETURN,-10.00
2026-12-05,PAYCHECK DEPOSIT,1500.00
`;

test('Issue #31: imported CSV with no category column counts money out as spending everywhere and matches AI tools', async () => {
  const db = openDatabase(':memory:');
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Add a manual file account and import a plain CSV with no category column.
    const accRes = await fetch(`${base}/api/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Main Checking', kind: 'checking', institution: 'Local Bank' }),
    });
    assert.equal(accRes.status, 201);
    const { id: accountId } = await accRes.json();

    const impRes = await fetch(`${base}/api/import/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'checking.csv', content: NO_CATEGORY_CSV, accountId }),
    });
    assert.equal(impRes.status, 200);
    const imp = await impRes.json();
    assert.equal(imp.added, 5);

    // Confirm imported rows actually have NULL category_primary (reproducing Issue #31).
    const nullCatCount = db
      .prepare('SELECT COUNT(*) FROM transactions WHERE category_primary IS NULL')
      .pluck()
      .get();
    assert.equal(nullCatCount, 5);

    // 2. Overview tiles, categories, and top merchants all reflect $1,030 spent and $1,500 income.
    const ov = overview(db, 'production', { month: '2026-12', today: '2026-12-10' });
    assert.equal(ov.this_month.spending_cents, 103_000);
    assert.equal(ov.this_month.income_cents, 150_000);
    assert.equal(ov.this_month.net_cents, 47_000);
    assert.deepEqual(
      ov.categories.map((c) => ({ category: c.category, label: c.label, spending_cents: c.spending_cents })),
      [{ category: 'UNCATEGORIZED', label: 'Uncategorized', spending_cents: 103_000 }]
    );
    assert.equal(ov.top_merchants[0].merchant, 'LANDLORD RENT');
    assert.equal(ov.top_merchants[0].spending_cents, 95_000);
    assert.equal(ov.top_merchants.length, 4, 'all 4 uncategorized spending rows including one mentioning RETURN appear');

    // 3. Reports with Show = Spending lists all 4 spending rows and $1,030 total.
    const repSpending = report(db, 'production', { type: 'spending', from: '2026-12-01', to: '2026-12-31' });
    assert.equal(repSpending.summary.spending_cents, 103_000);
    assert.equal(repSpending.transactions.length, 4);
    assert.ok(repSpending.transactions.every((t) => t.kind === 'spending'));
    assert.equal(repSpending.by_category[0].category, 'UNCATEGORIZED');
    assert.equal(repSpending.by_category[0].spending_cents, 103_000);

    // Filtering Reports by category=UNCATEGORIZED returns the uncategorized rows.
    const repUncat = report(db, 'production', { category: 'UNCATEGORIZED', type: 'spending', from: '2026-12-01', to: '2026-12-31' });
    assert.equal(repUncat.transactions.length, 4);
    assert.equal(repUncat.summary.spending_cents, 103_000);

    // 4. CSV download for Show = Spending includes LANDLORD RENT under Uncategorized.
    const csv = reportCsv(db, 'production', { type: 'spending', from: '2026-12-01', to: '2026-12-31' });
    assert.match(csv, /2026-12-01,Main Checking,LANDLORD RENT,,Uncategorized,,spending,-950\.00/);
    assert.match(csv, /LOCAL BAKERY RETURN/);
    assert.doesNotMatch(csv, /PAYCHECK DEPOSIT/);

    // 5. AI tools (src/services/dashboard.js) agree with web reports on spending, income, and categories.
    const cf = cashFlowByMonth(db, 'production', { months: 1, endMonth: '2026-12' });
    assert.equal(cf[0].spending_cents, ov.this_month.spending_cents);
    assert.equal(cf[0].income_cents, ov.this_month.income_cents);

    const cats = spendingByCategory(db, 'production', { from: '2026-12-01', to: '2026-12-31' });
    assert.equal(cats.length, 1);
    assert.equal(cats[0].category, 'UNCATEGORIZED');
    assert.equal(cats[0].label, 'Uncategorized');
    assert.equal(cats[0].spending_cents, ov.this_month.spending_cents);

    const aiUncat = searchTransactions(db, 'production', { category: 'UNCATEGORIZED', from: '2026-12-01', to: '2026-12-31' });
    assert.equal(aiUncat.transactions.length, 5);
  } finally {
    server.close();
  }
});

test('Issue #31: all four (category x sign) combinations classify consistently across reports and AI tools', () => {
  const db = openDatabase(':memory:');
  const accountId = addFileAccount(db, { name: 'Checking', kind: 'checking', institution: 'Test Bank' });

  const insert = db.prepare(
    `INSERT INTO transactions (account_id, date, amount_cents, description, category_primary, source)
     VALUES (?, ?, ?, ?, ?, 'import')`
  );
  // 1. No category, money out -> spending (+950.00)
  insert.run(accountId, '2026-12-01', -95_000, 'LANDLORD RENT', null);
  // 2. No category, money in -> income (+1500.00)
  insert.run(accountId, '2026-12-02', 150_000, 'FREELANCE PAYMENT', null);
  // 3. Spending category, money out -> spending (+40.00)
  insert.run(accountId, '2026-12-03', -4_000, 'CORNER CAFE', 'FOOD_AND_DRINK');
  // 4. Spending category, money in (refund) -> reduces spending (-15.00), NOT income
  insert.run(accountId, '2026-12-04', 1_500, 'CORNER CAFE REFUND', 'FOOD_AND_DRINK');
  // 5. INCOME category, money in -> income (+2000.00)
  insert.run(accountId, '2026-12-05', 200_000, 'ACME PAYROLL', 'INCOME');
  // 6. INCOME category, money out (reversal/clawback) -> reduces income (-50.00), NOT spending
  insert.run(accountId, '2026-12-06', -5_000, 'PAYROLL ADJUSTMENT', 'INCOME');

  const expectedSpending = 95_000 + 4_000 - 1_500; // 97_500 ($975.00)
  const expectedIncome = 150_000 + 200_000 - 5_000; // 345_000 ($3,450.00)

  const rep = report(db, 'production', { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(rep.summary.spending_cents, expectedSpending);
  assert.equal(rep.summary.income_cents, expectedIncome);
  assert.deepEqual(
    rep.by_category.map((c) => [c.category, c.spending_cents]),
    [
      ['UNCATEGORIZED', 95_000],
      ['FOOD_AND_DRINK', 2_500],
    ]
  );

  const byKind = Object.fromEntries(rep.transactions.map((t) => [t.description, t.kind]));
  assert.equal(byKind['LANDLORD RENT'], 'spending');
  assert.equal(byKind['FREELANCE PAYMENT'], 'income');
  assert.equal(byKind['CORNER CAFE'], 'spending');
  assert.equal(byKind['CORNER CAFE REFUND'], 'spending');
  assert.equal(byKind['ACME PAYROLL'], 'income');
  assert.equal(byKind['PAYROLL ADJUSTMENT'], 'income');

  // AI tools agree on both monthly cash flow and category breakdown.
  const cf = cashFlowByMonth(db, 'production', { months: 1, endMonth: '2026-12' });
  assert.equal(cf[0].spending_cents, expectedSpending);
  assert.equal(cf[0].income_cents, expectedIncome);

  const cats = spendingByCategory(db, 'production', { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(
    cats.map((c) => [c.category, c.spending_cents]),
    [
      ['UNCATEGORIZED', 95_000],
      ['FOOD_AND_DRINK', 2_500],
    ]
  );
});

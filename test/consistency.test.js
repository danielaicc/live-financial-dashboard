import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMcpServer, SERVER_VERSION } from '../src/mcp/server.js';
import { toDollars } from '../src/mcp/format.js';
import { stripLabels } from '../src/mcp/untrusted.js';
import { INTEREST_CATEGORY, overview, report } from '../src/services/reports.js';
import * as manualEntries from '../src/services/manualEntries.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';

const TODAY_ISO = '2026-11-28';
const TODAY_DATE = new Date(`${TODAY_ISO}T12:00:00Z`);
const MONTH = '2026-11';
const PREV_MONTH = '2026-10';

const centsToDollars = (c) => (c == null ? null : Math.round(c) / 100);

function buildSampleDb() {
  const db = openDatabase(':memory:');
  seedDemo(db, { today: TODAY_DATE, environment: 'production' });

  const checking = db.prepare(`SELECT id FROM accounts WHERE mask = '4821'`).get().id;
  const cashback = db.prepare(`SELECT id FROM accounts WHERE mask = '5560'`).get().id;
  const insert = db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary, category_detailed, pending)
     VALUES (?, 'plaid', ?, ?, ?, ?, ?, ?, ?, 0)`
  );

  // Edge cases that historically diverged between reports.js and dashboard.js:
  // 1. Description-detected card interest with no category (must land in CARD_INTEREST, not UNCATEGORIZED).
  insert.run(cashback, 'edge-uncat-interest', '2026-11-18', -1450, 'INTEREST CHARGED TO STANDARD PURCH', null, null, null);
  // 2. Non-interest bank fee in the same month as card interest (must stay in BANK_FEES, separate from CARD_INTEREST).
  insert.run(cashback, 'edge-annual-fee', '2026-11-14', -9500, 'ANNUAL MEMBERSHIP FEE', null, 'BANK_FEES', 'BANK_FEES_OTHER_BANK_FEES');
  // 3. Bounced ACH labeled BANK_FEES (must be treated as transfer, not fee or income).
  insert.run(checking, 'edge-bounced-ach', '2026-11-16', 50000, 'Returned Insufficient Funds - ACH Txn', null, 'BANK_FEES', 'BANK_FEES_INSUFFICIENT_FUNDS');
  // 4. Bounced card payment on a liability account (must be treated as transfer, not spending).
  insert.run(cashback, 'edge-bounced-card', '2026-11-17', -30000, 'Returned Payment', null, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_OTHER_PAYMENT');
  // 5. Uncategorized CSV-style spending and income.
  insert.run(checking, 'edge-uncat-spend', '2026-11-19', -4250, 'LOCAL HARDWARE STORE', null, null, null);
  insert.run(checking, 'edge-uncat-income', '2026-11-20', 12500, 'FREELANCE BONUS', null, null, null);
  // 6. Net-negative category refund in November so category share denominator is exercised.
  insert.run(cashback, 'edge-travel-refund', '2026-11-21', 15000, 'SKYWAY AIRLINES REFUND', 'Skyway Airlines', 'TRAVEL', 'TRAVEL_FLIGHTS');

  return db;
}

async function connectMcp(db) {
  const server = await createMcpServer({ db, environment: 'production', manual: manualEntries, today: TODAY_ISO });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'consistency-test', version: '1' });
  await client.connect(b);
  return client;
}

const callTool = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, `${name} returned error: ${JSON.stringify(res.content)}`);
  return stripLabels(res.structuredContent);
};

test('Issue #26: web app and every AI tool return identical numbers on sample data + edge cases', async () => {
  const db = buildSampleDb();
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }), manual: manualEntries });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcp = await connectMcp(db);

  try {
    const webOverview = await (await fetch(`${base}/api/overview?month=${MONTH}`)).json();
    const webReportNov = await (await fetch(`${base}/api/report?from=2026-11-01&to=2026-11-30&limit=500`)).json();
    const webReportNovDetailed = await (await fetch(`${base}/api/report?from=2026-11-01&to=2026-11-30&detailed=1&limit=1`)).json();
    const webReportOct = await (await fetch(`${base}/api/report?from=2026-10-01&to=2026-10-31&limit=1`)).json();
    const webMeta = await (await fetch(`${base}/api/meta`)).json();

    // Also verify service-level overview matches HTTP overview for deterministic `today`.
    const svcOverview = overview(db, 'production', { month: MONTH, manual: manualEntries, today: TODAY_ISO });
    assert.deepEqual(webOverview.balance_sheet, svcOverview.balance_sheet);
    assert.deepEqual(webOverview.this_month.spending_cents, svcOverview.this_month.spending_cents);

    const aiDash = await callTool(mcp, 'show_dashboard', { month: MONTH });
    const aiFlow = await callTool(mcp, 'cash_flow', { months: 6, end_month: MONTH });
    const aiCatsNov = await callTool(mcp, 'spending_by_category', { month: MONTH, compare_previous: true });
    const aiCatsNovDetailed = await callTool(mcp, 'spending_by_category', { month: MONTH, detailed: true });
    const aiReportNov = await callTool(mcp, 'report', { from: '2026-11-01', to: '2026-11-30', limit: 500 });
    const aiAccounts = await callTool(mcp, 'list_accounts');

    // 1. Balance sheet matches field-for-field to the exact cent.
    assert.deepEqual(aiDash.balance_sheet, toDollars(webOverview.balance_sheet));

    // 2. Current month and previous month cash flow match across web overview, web report, show_dashboard, cash_flow, and MCP report.
    assert.equal(aiDash.this_month.income, centsToDollars(webOverview.this_month.income_cents));
    assert.equal(aiDash.this_month.spending, centsToDollars(webOverview.this_month.spending_cents));
    assert.equal(aiDash.this_month.net, centsToDollars(webOverview.this_month.net_cents));
    assert.equal(aiDash.this_month.last_month_spending, centsToDollars(webOverview.this_month.last_month.spending_cents));
    assert.equal(aiReportNov.summary.income, centsToDollars(webReportNov.summary.income_cents));
    assert.equal(aiReportNov.summary.spending, centsToDollars(webReportNov.summary.spending_cents));
    assert.equal(aiReportNov.summary.net, centsToDollars(webReportNov.summary.net_cents));
    assert.equal(aiReportNov.summary.interest, centsToDollars(webReportNov.summary.interest_cents));
    assert.equal(aiReportNov.summary.fees, centsToDollars(webReportNov.summary.fees_cents));
    assert.equal(aiCatsNov.total_spending, centsToDollars(webReportNov.summary.spending_cents));
    assert.equal(aiCatsNov.previous.total_spending, centsToDollars(webReportOct.summary.spending_cents));

    // 3. 6-month cash flow series matches web overview's last 6 months for every month.
    const webLast6 = webOverview.months.slice(-6).map((m) => ({
      month: m.month,
      income: centsToDollars(m.income_cents),
      spending: centsToDollars(m.spending_cents),
      net: centsToDollars(m.net_cents),
    }));
    const aiLast6 = aiFlow.months.map(({ month, income, spending, net }) => ({ month, income, spending, net }));
    const dashLast6 = aiDash.cash_flow.map(({ month, income, spending, net }) => ({ month, income, spending, net }));
    assert.deepEqual(aiLast6, webLast6);
    assert.deepEqual(dashLast6, webLast6);

    // 4. Category breakdowns (primary + detailed + previous month) match across web report, spending_by_category, MCP report, and show_dashboard.
    assert.deepEqual(aiCatsNov.categories, toDollars(webReportNov.by_category));
    assert.deepEqual(aiReportNov.by_category, toDollars(webReportNov.by_category));
    assert.deepEqual(aiCatsNovDetailed.categories, toDollars(webReportNovDetailed.by_category));
    assert.deepEqual(aiCatsNov.previous.categories, toDollars(webReportOct.by_category));

    // Card interest and bank fees must be separated cleanly in BOTH web and AI tools.
    const interestCat = aiCatsNov.categories.find((c) => c.category === INTEREST_CATEGORY);
    const feeCat = aiCatsNov.categories.find((c) => c.category === 'BANK_FEES');
    assert.ok(interestCat, 'CARD_INTEREST appears in spending_by_category');
    assert.equal(interestCat.label, 'Card interest');
    assert.equal(interestCat.transaction_count, 2, 'includes both Plaid-tagged and description-detected card interest');
    assert.equal(interestCat.spending, centsToDollars(webReportNov.summary.interest_cents));
    assert.ok(feeCat, 'BANK_FEES remains separate from CARD_INTEREST');
    assert.equal(feeCat.spending, 95);

    const webTop8 = webOverview.categories.slice(0, 8).map((c) => ({
      category: c.category,
      label: c.label,
      spending: centsToDollars(c.spending_cents),
      share: c.share,
      last_month: centsToDollars(c.last_month_cents),
    }));
    assert.deepEqual(aiDash.top_categories, webTop8);

    // 5. Category transaction searches agree with web /api/report for CARD_INTEREST, BANK_FEES, and UNCATEGORIZED.
    for (const cat of [INTEREST_CATEGORY, 'BANK_FEES', 'UNCATEGORIZED']) {
      const webCat = await (await fetch(`${base}/api/report?category=${cat}&from=2026-06-01&to=2026-11-30&limit=500`)).json();
      const aiSearch = await callTool(mcp, 'search_transactions', { category: cat, from: '2026-06-01', to: '2026-11-30', limit: 500 });
      assert.equal(aiSearch.match_count, webCat.summary.transaction_count, `${cat} match_count`);
      assert.equal(aiSearch.money_in, centsToDollars(webCat.summary.money_in_cents), `${cat} money_in`);
      assert.equal(aiSearch.money_out, centsToDollars(webCat.summary.money_out_cents), `${cat} money_out`);
      assert.deepEqual(
        aiSearch.transactions.map((t) => t.id),
        webCat.transactions.map((t) => t.id),
        `${cat} transaction ids`
      );
    }

    // 6. Account list agrees on ids, display names, groups, and balances.
    const webAcctMap = new Map(webMeta.accounts.map((a) => [a.id, a]));
    assert.equal(aiAccounts.accounts.length, webMeta.accounts.length);
    for (const a of aiAccounts.accounts) {
      const w = webAcctMap.get(a.id);
      assert.ok(w, `account ${a.id} present in web /api/meta`);
      assert.equal(a.name, w.display_name);
      assert.equal(a.group, w.group);
      assert.equal(a.balance, centsToDollars(w.balance_cents));
    }

    // 7. Past month consistency (direct service check).
    const aiDashOct = await callTool(mcp, 'show_dashboard', { month: PREV_MONTH });
    const svcReportOct = report(db, 'production', { from: '2026-10-01', to: '2026-10-31', limit: 1 });
    assert.equal(aiDashOct.this_month.income, centsToDollars(svcReportOct.summary.income_cents));
    assert.equal(aiDashOct.this_month.spending, centsToDollars(svcReportOct.summary.spending_cents));
    assert.equal(aiDashOct.this_month.net, centsToDollars(svcReportOct.summary.net_cents));
  } finally {
    await mcp.close();
    server.close();
  }
});

test('Issue #26: MCP server version comes from package.json, not hardcoded 1.0.0', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.equal(SERVER_VERSION, pkg.version);
  assert.notEqual(SERVER_VERSION, '1.0.0', 'package.json is past 1.0.0 so hardcoded 1.0.0 would drift');

  const db = openDatabase(':memory:');
  const mcp = await connectMcp(db);
  try {
    assert.equal(mcp.getServerVersion()?.version, pkg.version);
  } finally {
    await mcp.close();
  }
});

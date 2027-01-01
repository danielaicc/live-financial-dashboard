import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openDatabase } from '../src/db/index.js';
import { syncConnection } from '../src/services/sync.js';
import { addPlaidConnection } from '../src/services/connections.js';
import { createMcpServer } from '../src/mcp/server.js';
import { createMcpHttpApp } from '../src/mcp/http.js';
import { dashboardHtml, DASHBOARD_UI_URI, RESOURCE_MIME_TYPE } from '../src/mcp/ui.js';
import { toDollars } from '../src/mcp/format.js';
import { balanceSheet, monthRange, shiftMonth } from '../src/services/dashboard.js';
import { createFakePlaid, txn } from './fake-plaid.js';

const TODAY = '2026-11-20';

/** A database with one linked bank: checking + credit card, two months of activity. */
async function seededDb() {
  const db = openDatabase(':memory:');
  const plaid = createFakePlaid();
  plaid.pages.set(null, {
    added: [
      // November
      txn('n-pay', { date: '2026-11-01', amount: -3000, name: 'ACME PAYROLL', merchant_name: null, personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }),
      txn('n-rent', { date: '2026-11-02', amount: 1500, name: 'Rent', merchant_name: 'Landlord', personal_finance_category: { primary: 'RENT_AND_UTILITIES', detailed: 'RENT_AND_UTILITIES_RENT' } }),
      txn('n-coffee', { date: '2026-11-05', amount: 6.25 }),
      txn('n-food', { date: '2026-11-06', account_id: 'acc-card', amount: 80, name: 'Dinner', merchant_name: 'Bistro 100%', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' } }),
      txn('n-refund', { date: '2026-11-07', account_id: 'acc-card', amount: -20, name: 'Dinner refund', merchant_name: 'Bistro 100%', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_RESTAURANT' } }),
      // Card payment: leaves checking, arrives on the card. Not spending.
      txn('n-cardpay-out', { date: '2026-11-10', amount: 300, name: 'CHASE CARD PAYMENT', merchant_name: null, personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }),
      txn('n-cardpay-in', { date: '2026-11-10', account_id: 'acc-card', amount: -300, name: 'PAYMENT THANK YOU', merchant_name: null, personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }),
      txn('n-transfer', { date: '2026-11-11', amount: 500, name: 'Transfer to savings', merchant_name: null, personal_finance_category: { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_SAVINGS' } }),
      txn('n-uber', { date: '2026-11-12', account_id: 'acc-card', amount: 23.4, name: 'UBER TRIP', merchant_name: 'Uber', pending: true, personal_finance_category: { primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_TAXIS_AND_RIDE_SHARES' } }),
      // October
      txn('o-pay', { date: '2026-10-01', amount: -3000, name: 'ACME PAYROLL', merchant_name: null, personal_finance_category: { primary: 'INCOME', detailed: 'INCOME_WAGES' } }),
      txn('o-rent', { date: '2026-10-02', amount: 1500, name: 'Rent', merchant_name: 'Landlord', personal_finance_category: { primary: 'RENT_AND_UTILITIES', detailed: 'RENT_AND_UTILITIES_RENT' } }),
      txn('o-food', { date: '2026-10-08', account_id: 'acc-card', amount: 200, name: 'Groceries', merchant_name: 'Market', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' } }),
    ],
    nextCursor: 'c1',
    hasMore: false,
  });
  const id = await addPlaidConnection(db, plaid, 'public-x');
  // An older balance, then today's.
  await syncConnection(db, plaid, id, { now: new Date('2026-11-01T12:00:00') });
  plaid.accounts[0].balances.current = 1100.25;
  await syncConnection(db, plaid, id, { now: new Date('2026-11-20T12:00:00') });
  db.prepare(`UPDATE balance_snapshots SET current_cents = 90000 WHERE as_of_date = '2026-11-01' AND current_cents = 110025`).run();
  return db;
}

/** Stand-in for the manual entries module (src/services/manualEntries.js). */
function fakeManual(db) {
  db.exec('CREATE TABLE IF NOT EXISTS manual_entries (id INTEGER PRIMARY KEY)');
  const entries = [
    { id: 1, type: 'loan', date: '2026-09-01', amount_cents: 1000000, repaid_cents: 250000, outstanding_cents: 750000, counterparty: 'Alex', category: 'TRANSPORTATION' },
    { id: 2, type: 'gift', date: '2026-09-01', amount_cents: 200000, repaid_cents: 0, outstanding_cents: 0, counterparty: 'Sam', category: 'TRANSPORTATION' },
  ];
  return {
    listManualEntries: (_db, { type } = {}) => entries.filter((e) => !type || e.type === type),
    manualEntriesSummary: () => ({
      entryCount: 2,
      giftsTotalCents: 200000,
      loansTotalCents: 1000000,
      loansRepaidCents: 250000,
      loansOutstandingCents: 750000,
      byCounterparty: [
        { counterparty: 'Alex', giftsCents: 0, loansCents: 1000000, repaidCents: 250000, outstandingCents: 750000 },
        { counterparty: 'Sam', giftsCents: 200000, loansCents: 0, repaidCents: 0, outstandingCents: 0 },
      ],
      byCategory: [],
    }),
  };
}

async function connect(db, opts = {}) {
  const server = await createMcpServer({ db, environment: 'sandbox', today: TODAY, manual: null, ...opts });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  return client;
}

const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  assert.ok(!r.isError, `${name} failed: ${JSON.stringify(r.content)}`);
  return r;
};

test('date helpers', () => {
  assert.deepEqual(monthRange('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  assert.equal(shiftMonth('2026-11', 2), '2027-01');
  assert.throws(() => monthRange('2026-13'));
});

test('toDollars converts cents keys, including camelCase', () => {
  assert.deepEqual(toDollars({ a_cents: 1234, b: [{ outstandingCents: 5 }], c_cents: null, name: 'x' }), {
    a: 12.34,
    b: [{ outstanding: 0.05 }],
    c: null,
    name: 'x',
  });
});

test('balance sheet: cash, cards and money owed to people', () => {
  const s = balanceSheet(
    [
      { kind: 'asset', type: 'depository', current_cents: 100000 },
      { kind: 'asset', type: 'investment', current_cents: 50000 },
      { kind: 'liability', type: 'credit', current_cents: 20000 },
      { kind: 'liability', type: 'loan', current_cents: 10000 },
    ],
    5000
  );
  assert.equal(s.total_assets_cents, 150000);
  assert.equal(s.total_debt_cents, 35000);
  assert.equal(s.net_worth_cents, 115000);
});

test('lists tools, all read-only, and the dashboard links its visual UI', async () => {
  const client = await connect(openDatabase(':memory:'));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'balance_history',
    'budget',
    'card_details',
    'card_payoff_plan',
    'cash_flow',
    'credit_profile',
    'data_status',
    'goals_and_cushion',
    'interest_report',
    'investments',
    'list_accounts',
    'list_groups',
    'list_manual_entries',
    'list_properties',
    'loan_payoff',
    'net_worth_breakdown',
    'ok_until_payday',
    'report',
    'search_transactions',
    'show_dashboard',
    'spending_by_category',
    'upcoming_payments',
    'weekly_briefing',
  ]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} must be read-only`);
  const dash = tools.find((t) => t.name === 'show_dashboard');
  assert.equal(dash._meta.ui.resourceUri, DASHBOARD_UI_URI);

  const { contents } = await client.readResource({ uri: DASHBOARD_UI_URI });
  assert.equal(contents[0].mimeType, RESOURCE_MIME_TYPE);
  assert.ok(contents[0].text.includes('globalThis.McpApps='), 'MCP Apps library is inlined');
  assert.ok(!/<script[^>]+src=/i.test(contents[0].text), 'no external scripts');
});

test('dashboard on an empty database explains what is missing', async () => {
  const client = await connect(openDatabase(':memory:'));
  const r = await call(client, 'show_dashboard');
  const d = r.structuredContent;
  assert.equal(d.balance_sheet.net_worth, 0);
  assert.ok(d.notices.some((n) => n.message.includes('No accounts linked')));
  assert.equal(d.manual_entries.installed, false);
});

test('dashboard: net worth, this month vs last, categories without transfers or card payments', async () => {
  const db = await seededDb();
  const client = await connect(db, { manual: fakeManual(db) });
  const r = await call(client, 'show_dashboard');
  const d = r.structuredContent;

  assert.equal(d.month, '2026-11');
  // Checking 1100.25, card owes 410.10, personal loan 7500 outstanding (gift doesn't count).
  assert.equal(d.balance_sheet.cash, 1100.25);
  assert.equal(d.balance_sheet.credit_cards, 410.1);
  assert.equal(d.balance_sheet.owed_to_people, 7500);
  assert.equal(d.balance_sheet.net_worth, 1100.25 - 410.1 - 7500);

  // Nov spending: rent 1500 + coffee 6.25 + dinner 80 - refund 20 + uber 23.40. No transfers/card payments.
  assert.equal(d.this_month.income, 3000);
  assert.equal(d.this_month.spending, 1589.65);
  assert.equal(d.this_month.last_month_spending, 1700);
  assert.equal(d.top_categories[0].category, 'RENT_AND_UTILITIES');
  const food = d.top_categories.find((c) => c.category === 'FOOD_AND_DRINK');
  assert.equal(food.spending, 66.25);
  assert.equal(food.last_month, 200);
  assert.ok(!d.top_categories.some((c) => c.category.startsWith('TRANSFER') || c.category === 'LOAN_PAYMENTS'));

  assert.equal(d.cash_flow.length, 6);
  assert.equal(d.manual_entries.loans_outstanding, 7500);
  assert.deepEqual(d.manual_entries.by_person.map((p) => p.counterparty), ['«Alex»', '«Sam»']);
  assert.ok(r.content[0].text.includes('Net worth'));
  assert.ok(!JSON.stringify(r).includes('access-'), 'no access tokens in output');

  // Another month
  const oct = (await call(client, 'show_dashboard', { month: '2026-10' })).structuredContent;
  assert.equal(oct.this_month.spending, 1700);
});

test('question tools: categories drill-down, search, cash flow, history, status, manual entries', async () => {
  const db = await seededDb();
  const client = await connect(db, { manual: fakeManual(db) });

  const cats = (await call(client, 'spending_by_category', { month: '2026-11', detailed: true, compare_previous: true })).structuredContent;
  assert.equal(cats.categories.find((c) => c.category === 'FOOD_AND_DRINK_RESTAURANT').spending, 60);
  assert.equal(cats.previous.period, '2026-10');
  assert.equal(cats.previous.total_spending, 1700);

  const uber = (await call(client, 'search_transactions', { text: 'uber' })).structuredContent;
  assert.equal(uber.match_count, 1);
  assert.equal(uber.transactions[0].amount, -23.4);
  const noPending = (await call(client, 'search_transactions', { text: 'uber', include_pending: false })).structuredContent;
  assert.equal(noPending.match_count, 0);
  // "%" in the search text is literal, not a wildcard.
  const pct = (await call(client, 'search_transactions', { text: '100%' })).structuredContent;
  assert.equal(pct.match_count, 2);
  const big = (await call(client, 'search_transactions', { direction: 'out', min_amount: 1000 })).structuredContent;
  assert.equal(big.match_count, 2);
  assert.equal(big.money_out, 3000);

  const flow = (await call(client, 'cash_flow', { months: 2 })).structuredContent;
  assert.deepEqual(flow.months.map((m) => [m.month, m.income, m.spending]), [
    ['2026-10', 3000, 1700],
    ['2026-11', 3000, 1589.65],
  ]);

  const hist = (await call(client, 'balance_history', { days: 30 })).structuredContent;
  const nov1 = hist.points.find((p) => p.date === '2026-11-01');
  const nov15 = hist.points.find((p) => p.date === '2026-11-15');
  assert.equal(nov1.cash, 900);
  assert.equal(nov15.cash, 900, 'days without a snapshot carry the last balance forward');
  assert.equal(hist.points.at(-1).cash, 1100.25);

  const status = (await call(client, 'data_status')).structuredContent;
  assert.equal(status.connections.length, 1);
  assert.equal(status.connections[0].needs_attention, false);
  assert.equal(status.transactions.transaction_count, 12);

  const manual = (await call(client, 'list_manual_entries', { type: 'loan' })).structuredContent;
  assert.equal(manual.entries.length, 1);
  assert.equal(manual.summary.loansOutstanding, 7500);

  const accounts = (await call(client, 'list_accounts')).structuredContent.accounts;
  assert.deepEqual(accounts.map((a) => a.group).sort(), ['cash', 'credit_cards']);
});

test('without manual entries installed, the tool says so', async () => {
  const client = await connect(openDatabase(':memory:'));
  const r = (await call(client, 'list_manual_entries')).structuredContent;
  assert.equal(r.installed, false);
});

test('bad input is rejected with a clear error', async () => {
  const client = await connect(openDatabase(':memory:'));
  const r = await client.callTool({ name: 'show_dashboard', arguments: { month: 'November' } });
  assert.equal(r.isError, true);
});

test('dashboard HTML is self-contained', () => {
  const html = dashboardHtml();
  assert.ok(html.length < 2_000_000);
  assert.ok(!html.includes('/*__MCP_APPS_BUNDLE__*/'));
});

// ---------------------------------------------------------------------------
// Over HTTP, with sign-in

const PASSPHRASE = 'correct-horse-battery-staple';
const API_TOKEN = 'x'.repeat(40);

async function startHttp(db) {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const { app, mcpUrl } = createMcpHttpApp({
    db,
    environment: 'sandbox',
    ownerPassphrase: PASSPHRASE,
    apiToken: API_TOKEN,
    port,
    manual: null,
  });
  server.on('request', app);
  return { server, base: `http://localhost:${port}`, mcpUrl };
}

const form = (data) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
  redirect: 'manual',
});

async function mcpClient(mcpUrl, token) {
  const client = new Client({ name: 'http-test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  );
  return client;
}

test('HTTP: no sign-in, no data', async () => {
  const { server, mcpUrl } = await startHttp(openDatabase(':memory:'));
  try {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /resource_metadata=.*oauth-protected-resource/);

    const bad = await fetch(mcpUrl, { method: 'POST', headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 401);
  } finally {
    server.close();
  }
});

test('HTTP: full OAuth sign-in with passphrase, then tools work; refresh rotates', async () => {
  const db = await seededDb();
  const { server, base, mcpUrl } = await startHttp(db);
  try {
    const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.ok(meta.registration_endpoint && meta.authorization_endpoint && meta.token_endpoint);
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(prm.resource, mcpUrl.href);

    const reg = await (
      await fetch(meta.registration_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['http://localhost:9999/cb'], token_endpoint_auth_method: 'none' }),
      })
    ).json();
    assert.ok(reg.client_id);

    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authUrl = new URL(meta.authorization_endpoint);
    authUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: reg.client_id,
      redirect_uri: 'http://localhost:9999/cb',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'st8',
    });
    const page = await fetch(authUrl, { redirect: 'manual' });
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    const html = await page.text();
    assert.ok(html.includes('Claude'));
    const requestId = html.match(/name="request_id" value="([^"]+)"/)[1];

    const wrong = await fetch(`${base}/authorize/approve`, form({ request_id: requestId, passphrase: 'guess', decision: 'allow' }));
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${base}/authorize/approve`, form({ request_id: requestId, passphrase: PASSPHRASE, decision: 'allow' }));
    assert.equal(ok.status, 302);
    const back = new URL(ok.headers.get('location'));
    assert.equal(back.origin + back.pathname, 'http://localhost:9999/cb');
    assert.equal(back.searchParams.get('state'), 'st8');
    const code = back.searchParams.get('code');

    // The request id can't be reused.
    const again = await fetch(`${base}/authorize/approve`, form({ request_id: requestId, passphrase: PASSPHRASE, decision: 'allow' }));
    assert.equal(again.status, 400);

    const badVerifier = await fetch(meta.token_endpoint, form({ grant_type: 'authorization_code', code, code_verifier: 'x'.repeat(43), client_id: reg.client_id, redirect_uri: 'http://localhost:9999/cb' }));
    assert.equal(badVerifier.status, 400);

    const tokRes = await fetch(meta.token_endpoint, form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: 'http://localhost:9999/cb' }));
    assert.equal(tokRes.status, 200);
    const tokens = await tokRes.json();
    assert.ok(tokens.access_token && tokens.refresh_token);

    // Codes work once.
    const reuse = await fetch(meta.token_endpoint, form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id }));
    assert.equal(reuse.status, 400);

    // Only hashes are stored.
    const stored = JSON.stringify(db.prepare('SELECT * FROM mcp_oauth_tokens').all());
    assert.ok(!stored.includes(tokens.access_token));

    const client = await mcpClient(mcpUrl, tokens.access_token);
    const r = await client.callTool({ name: 'show_dashboard', arguments: {} });
    assert.equal(r.structuredContent.balance_sheet.cash, 1100.25);
    await client.close();

    const ref = await (await fetch(meta.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: reg.client_id }))).json();
    assert.ok(ref.access_token && ref.refresh_token && ref.refresh_token !== tokens.refresh_token);
    const oldRefresh = await fetch(meta.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: reg.client_id }));
    assert.equal(oldRefresh.status, 400);
  } finally {
    server.close();
  }
});

test('HTTP: deny sends the app back with access_denied', async () => {
  const { server, base } = await startHttp(openDatabase(':memory:'));
  try {
    const reg = await (
      await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://localhost:9999/cb'], token_endpoint_auth_method: 'none' }),
      })
    ).json();
    const url = `${base}/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' })}`;
    const html = await (await fetch(url)).text();
    const requestId = html.match(/name="request_id" value="([^"]+)"/)[1];
    const res = await fetch(`${base}/authorize/approve`, form({ request_id: requestId, decision: 'deny' }));
    assert.equal(res.status, 302);
    assert.equal(new URL(res.headers.get('location')).searchParams.get('error'), 'access_denied');
  } finally {
    server.close();
  }
});

test('HTTP: the fixed API token works for header-based apps', async () => {
  const { server, mcpUrl } = await startHttp(openDatabase(':memory:'));
  try {
    const client = await mcpClient(mcpUrl, API_TOKEN);
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 8);
    await client.close();
  } finally {
    server.close();
  }
});

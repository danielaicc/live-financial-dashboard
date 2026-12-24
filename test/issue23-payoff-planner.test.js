import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp/server.js';
import { cardPayoffPlan, simulatePayoff } from '../src/services/payoff.js';
import { addFileAccount } from '../src/services/accounts.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function connectMcp(db, environment = 'production', today = '2026-11-15') {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = await createMcpServer({ db, environment, today });
  await server.connect(serverTransport);
  const client = new Client({ name: 'issue23-test', version: '0.0.1' });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function addCard(db, { name, institution, balanceDollars, apr = null, minDollars = null }) {
  const id = addFileAccount(db, { name, institution, kind: 'credit_card', balance: balanceDollars });
  if (apr != null || minDollars != null) {
    db.prepare(
      `INSERT INTO credit_card_details (account_id, purchase_apr, aprs_json, minimum_payment_cents, updated_at)
       VALUES (?, ?, '[]', ?, datetime('now'))`
    ).run(id, apr, minDollars == null ? null : Math.round(minDollars * 100));
  }
  return id;
}

test('Issue #23 unit: 2-card and 3-card payoff schedules match hand-worked examples to the cent', () => {
  // Hand-worked 2-card example:
  // Card A: $500 @ 24% APR (2%/mo), $100 min
  // Card B: $300 @ 12% APR (1%/mo), $100 min
  // Budget: $400/mo, startMonth: 2026-11
  const twoCards = [
    { id: 1, display_name: 'Card A', balance_cents: 50000, apr_percent: 24, minimum_payment_cents: 10000 },
    { id: 2, display_name: 'Card B', balance_cents: 30000, apr_percent: 12, minimum_payment_cents: 10000 },
  ];

  const av2 = simulatePayoff(twoCards, { strategy: 'avalanche', monthlyBudgetCents: 40000, startMonth: '2026-11' });
  assert.equal(av2.cannot_pay_off, false);
  assert.equal(av2.months, 3);
  assert.equal(av2.debt_free_month, '2027-02');
  assert.equal(av2.total_interest_cents, 1942);
  assert.equal(av2.total_paid_cents, 81942);
  assert.deepEqual(
    av2.cards.map((c) => ({ id: c.id, months: c.months_to_payoff, payoff: c.payoff_month, interest: c.total_interest_cents })),
    [
      { id: 1, months: 2, payoff: '2027-01', interest: 1420 },
      { id: 2, months: 3, payoff: '2027-02', interest: 522 },
    ]
  );

  const sb2 = simulatePayoff(twoCards, { strategy: 'snowball', monthlyBudgetCents: 40000, startMonth: '2026-11' });
  assert.equal(sb2.cannot_pay_off, false);
  assert.equal(sb2.months, 3);
  assert.equal(sb2.debt_free_month, '2027-02');
  assert.equal(sb2.total_interest_cents, 2165);
  assert.equal(sb2.total_paid_cents, 82165);
  assert.deepEqual(
    sb2.cards.map((c) => ({ id: c.id, months: c.months_to_payoff, payoff: c.payoff_month, interest: c.total_interest_cents })),
    [
      { id: 1, months: 3, payoff: '2027-02', interest: 1862 },
      { id: 2, months: 2, payoff: '2027-01', interest: 303 },
    ]
  );
  assert.equal(sb2.total_interest_cents - av2.total_interest_cents, 223, 'Avalanche saves $2.23 over Snowball');

  // Hand-worked 3-card example (with freed-minimum rollover in month 4):
  // Card 1: $200 @ 12%, $50 min; Card 2: $600 @ 24%, $100 min; Card 3: $400 @ 18%, $50 min
  // Budget: $300/mo, startMonth: 2026-11
  const threeCards = [
    { id: 10, display_name: 'Card 1', balance_cents: 20000, apr_percent: 12, minimum_payment_cents: 5000 },
    { id: 20, display_name: 'Card 2', balance_cents: 60000, apr_percent: 24, minimum_payment_cents: 10000 },
    { id: 30, display_name: 'Card 3', balance_cents: 40000, apr_percent: 18, minimum_payment_cents: 5000 },
  ];
  const av3 = simulatePayoff(threeCards, { strategy: 'avalanche', monthlyBudgetCents: 30000, startMonth: '2026-11' });
  assert.equal(av3.months, 5);
  assert.equal(av3.debt_free_month, '2027-04');
  assert.equal(av3.total_interest_cents, 5097);
  assert.equal(av3.total_paid_cents, 125097);
  assert.deepEqual(
    av3.cards.map((c) => ({ id: c.id, months: c.months_to_payoff, payoff: c.payoff_month, interest: c.total_interest_cents })),
    [
      { id: 10, months: 5, payoff: '2027-04', interest: 516 },
      { id: 20, months: 4, payoff: '2027-03', interest: 2513 },
      { id: 30, months: 5, payoff: '2027-04', interest: 2068 },
    ]
  );
});

test('Issue #23 unit/API/MCP: explains below-minimums, blocks missing APRs without wrong numbers, and matches web & MCP identically', async () => {
  const db = openDatabase(':memory:');
  const cardA = addCard(db, { name: 'High APR Card', institution: 'Chase', balanceDollars: 500, apr: 24, minDollars: 100 });
  const cardB = addCard(db, { name: 'Store Card', institution: 'Citi', balanceDollars: 300, apr: null, minDollars: 100 });

  const app = createApp({ db, plaid: { enabled: false, env: 'production' } });
  const { server, base } = await startServer(app);
  let mcp = null;

  try {
    mcp = await connectMcp(db, 'production', '2026-11-15');

    // 1. Missing APR is refused cleanly with no fake schedule
    const missing = cardPayoffPlan(db, 'production', { monthlyBudget: 400, startMonth: '2026-11' });
    assert.equal(missing.status, 'missing_apr');
    assert.equal(missing.plans, null, 'Never outputs a schedule while an APR is missing');
    assert.deepEqual(missing.missing_apr_card_ids, [cardB]);
    assert.equal(missing.cards.find((c) => c.id === cardA).apr_source, 'bank');
    assert.equal(missing.cards.find((c) => c.id === cardB).apr_source, 'missing');

    // 2. Below combined minimums ($200) is explained and refused without silently raising it
    const below = cardPayoffPlan(db, 'production', {
      monthlyBudget: 150,
      aprOverrides: { [cardB]: 12 },
      startMonth: '2026-11',
    });
    assert.equal(below.status, 'below_minimums');
    assert.equal(below.plans, null);
    assert.equal(below.minimums_total_cents, 20000);
    assert.equal(below.shortfall_cents, 5000);
    assert.match(below.message, /below the combined minimums/i);

    // 3. With typed APR override + valid budget, HTTP API and MCP return identical figures
    const httpRes = await fetch(`${base}/api/cards/payoff-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        monthlyBudget: 400,
        extraDelta: 50,
        aprOverrides: { [String(cardB)]: 12 },
        startMonth: '2026-11',
      }),
    });
    assert.equal(httpRes.status, 200);
    const httpPlan = await httpRes.json();

    const mcpTool = await mcp.client.callTool({
      name: 'card_payoff_plan',
      arguments: {
        monthly_budget: 400,
        extra_delta: 50,
        apr_overrides: { [String(cardB)]: 12 },
        start_month: '2026-11',
      },
    });
    assert.ok(!mcpTool.isError);
    const mcpPlan = mcpTool.structuredContent;

    assert.equal(httpPlan.status, 'ready');
    assert.equal(mcpPlan.status, 'ready');
    assert.equal(httpPlan.cards.find((c) => c.id === cardA).apr_source, 'bank');
    assert.equal(httpPlan.cards.find((c) => c.id === cardB).apr_source, 'typed');
    assert.equal(httpPlan.plans.avalanche.months, mcpPlan.plans.avalanche.months);
    assert.equal(httpPlan.plans.avalanche.debt_free_month, mcpPlan.plans.avalanche.debt_free_month);
    assert.equal(httpPlan.plans.avalanche.total_interest_cents, Math.round(mcpPlan.plans.avalanche.total_interest * 100));
    assert.equal(httpPlan.plans.snowball.total_interest_cents, Math.round(mcpPlan.plans.snowball.total_interest * 100));
    assert.equal(httpPlan.plans.minimums_only.total_interest_cents, Math.round(mcpPlan.plans.minimums_only.total_interest * 100));
    assert.equal(
      httpPlan.plans.avalanche.with_extra.total_interest_cents,
      Math.round(mcpPlan.plans.avalanche.with_extra.total_interest * 100)
    );
    assert.match(httpPlan.disclaimer, /not financial advice/i);
    assert.match(mcpPlan.disclaimer, /not financial advice/i);
  } finally {
    await mcp?.close();
    server.close();
    db.close();
  }
});

test('Issue #23 browser: Payoff plan panel handles missing APR, below-minimums warning, and live +$50 calculation', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  addCard(db, { name: 'Sapphire', institution: 'Chase', balanceDollars: 2400, apr: 24.99, minDollars: 75 });
  const missingId = addCard(db, { name: 'Retail Card', institution: 'Store Bank', balanceDollars: 900, apr: null, minDollars: 35 });

  const app = createApp({ db, plaid: { enabled: false, env: 'production' } });
  const { server, base } = await startServer(app);
  let cdp = null;

  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${base}/#/cards` });

    // Initial state: panel visible, missing APR message shown, results hidden (no wrong numbers!)
    await cdp.waitFor(`document.getElementById('cd-payoff-section')?.hidden === false && document.getElementById('pf-status')?.hidden === false`);
    const initial = await cdp.evalJs(`({
      status: document.getElementById('pf-status').textContent,
      resultsHidden: document.getElementById('pf-results').hidden,
      aprInputPresent: !!document.querySelector('[data-payoff-apr="${missingId}"]'),
    })`);
    assert.match(initial.status, /Enter an interest rate/i);
    assert.equal(initial.resultsHidden, true);
    assert.equal(initial.aprInputPresent, true);

    // Enter typed APR and a too-low monthly payment ($50 < $110 combined minimums)
    await cdp.evalJs(`(() => {
      const apr = document.querySelector('[data-payoff-apr="${missingId}"]');
      apr.value = '18.5';
      apr.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('pf-budget').value = '50';
      document.getElementById('pf-calc-btn').click();
    })()`);
    await cdp.waitFor(`document.getElementById('pf-status').textContent.includes('below the combined minimums')`);
    assert.equal(await cdp.evalJs(`document.getElementById('pf-results').hidden`), true, 'Results stay hidden when below minimums');

    // Enter valid payment ($350) -> Avalanche, Snowball, Minimums cards and table appear with From bank & Typed badges
    await cdp.evalJs(`(() => {
      document.getElementById('pf-budget').value = '350';
      document.getElementById('pf-calc-btn').click();
    })()`);
    await cdp.waitFor(`!document.getElementById('pf-results').hidden && document.querySelectorAll('#pf-summary .payoff-card').length === 3`);
    const rendered = await cdp.evalJs(`({
      summaryText: document.getElementById('pf-summary').textContent,
      tableText: document.getElementById('pf-cards').textContent,
      disclaimer: document.getElementById('pf-disclaimer').textContent,
    })`);
    assert.ok(rendered.summaryText.includes('Highest interest first'), 'Shows Avalanche card');
    assert.ok(rendered.summaryText.includes('Smallest balance first'), 'Shows Snowball card');
    assert.ok(rendered.summaryText.includes('Minimums only'), 'Shows Minimums card');
    assert.ok(rendered.summaryText.includes('+$50.00/mo'), 'Shows +$50/mo comparison');
    assert.ok(rendered.tableText.includes('From bank'), 'Labels bank APR source');
    assert.ok(rendered.tableText.includes('Typed'), 'Labels typed APR source');
    assert.match(rendered.disclaimer, /not financial advice/i);
  } finally {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  }
});

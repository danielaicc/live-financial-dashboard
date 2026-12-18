import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createRuntime } from '../src/runtime.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp/server.js';
import { toDollars } from '../src/mcp/format.js';
import { balanceSheet, accountGroup } from '../src/services/classification.js';
import { addFileAccount } from '../src/services/accounts.js';
import { addManualEntry } from '../src/services/manualEntries.js';
import * as manualEntries from '../src/services/manualEntries.js';
import { balanceHistoryDetailed } from '../src/services/dashboard.js';
import {
  addPropertyValuation,
  computeBestEstimate,
  createProperty,
  deleteProperty,
  deletePropertyValuation,
  getProperty,
  listProperties,
  netWorthBreakdown,
  updateProperty,
} from '../src/services/properties.js';
import { createRentCastClient } from '../src/properties/rentcast.js';
import { createFakePropertyProvider } from '../src/properties/fake.js';
import { seedDemo } from '../demo/seed.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function mkTmpDir(prefix = 'pfd-prop-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('balanceSheet includes real_estate and all buckets without double-counting mortgage', () => {
  const accounts = [
    { kind: 'asset', type: 'depository', current_cents: 1000000 },   // $10,000 cash
    { kind: 'asset', type: 'investment', current_cents: 5000000 },   // $50,000 investments
    { kind: 'asset', type: 'real_estate', current_cents: 45000000 }, // $450,000 home
    { kind: 'asset', type: 'other', current_cents: 2500000 },        // $25,000 vehicle
    { kind: 'liability', type: 'credit', current_cents: 300000 },    // $3,000 cards
    { kind: 'liability', type: 'loan', current_cents: 30000000 },    // $300,000 mortgage
  ];
  assert.equal(accountGroup(accounts[2]), 'real_estate');
  const s = balanceSheet(accounts, 500000); // $5,000 owed to people
  assert.equal(s.cash_cents, 1000000);
  assert.equal(s.investments_cents, 5000000);
  assert.equal(s.real_estate_cents, 45000000);
  assert.equal(s.other_assets_cents, 2500000);
  assert.equal(s.credit_cards_cents, 300000);
  assert.equal(s.loans_cents, 30000000);
  assert.equal(s.owed_to_people_cents, 500000);
  assert.equal(s.total_assets_cents, 53500000);
  assert.equal(s.total_debt_cents, 30800000);
  assert.equal(s.net_worth_cents, 22700000);
});

test('computeBestEstimate: blended_median, primary_avm, manual_override, and 180-day stale fallback', () => {
  const today = '2026-12-01';
  const vals = [
    { id: 1, source: 'rentcast', value_cents: 48000000, low_cents: 46000000, high_cents: 50000000, as_of_date: '2026-11-15' },
    { id: 2, source: 'zillow', value_cents: 49200000, low_cents: 47000000, high_cents: 51500000, as_of_date: '2026-11-10' },
    { id: 3, source: 'appraisal', value_cents: 48600000, low_cents: null, high_cents: null, as_of_date: '2026-10-01' },
    // Older valuation for same source should be ignored in favor of newer one
    { id: 4, source: 'zillow', value_cents: 40000000, low_cents: 38000000, high_cents: 42000000, as_of_date: '2025-01-01' },
    // Stale source (>180 days old) should be excluded while fresh sources exist
    { id: 5, source: 'tax_assessment', value_cents: 35000000, low_cents: null, high_cents: null, as_of_date: '2025-06-01' },
  ];

  const medianOdd = computeBestEstimate({ estimate_strategy: 'blended_median' }, vals, { today });
  assert.equal(medianOdd.strategy_used, 'blended_median');
  assert.equal(medianOdd.value_cents, 48600000);
  assert.equal(medianOdd.low_cents, 46000000);
  assert.equal(medianOdd.high_cents, 51500000);
  assert.equal(medianOdd.is_stale, false);
  assert.deepEqual(medianOdd.sources_used.sort(), ['appraisal', 'rentcast', 'zillow']);

  // Even count median averages middle two and rounds to nearest cent.
  const medianEven = computeBestEstimate(
    { estimate_strategy: 'blended_median' },
    vals.filter((v) => v.source === 'rentcast' || v.source === 'zillow'),
    { today }
  );
  assert.equal(medianEven.value_cents, 48600000);

  const primaryAvm = computeBestEstimate({ estimate_strategy: 'primary_avm' }, vals, { today });
  assert.equal(primaryAvm.strategy_used, 'primary_avm');
  assert.equal(primaryAvm.value_cents, 48000000);
  assert.deepEqual(primaryAvm.sources_used, ['rentcast']);

  // primary_avm falls back to blended_median when no rentcast row exists.
  const primaryFallback = computeBestEstimate(
    { estimate_strategy: 'primary_avm' },
    vals.filter((v) => v.source !== 'rentcast'),
    { today }
  );
  assert.equal(primaryFallback.strategy_used, 'blended_median');
  assert.equal(primaryFallback.value_cents, 48900000);

  const manual = computeBestEstimate(
    { estimate_strategy: 'manual_override', manual_override_cents: 50500000, updated_at: '2026-11-30 12:00:00' },
    vals,
    { today }
  );
  assert.equal(manual.strategy_used, 'manual_override');
  assert.equal(manual.value_cents, 50500000);
  assert.equal(manual.is_stale, false);

  // When all valuations are >180 days old, fall back to latest overall and flag stale.
  const staleOnly = computeBestEstimate(
    { estimate_strategy: 'blended_median' },
    [{ id: 9, source: 'tax_assessment', value_cents: 35000000, as_of_date: '2025-06-01' }],
    { today }
  );
  assert.equal(staleOnly.value_cents, 35000000);
  assert.equal(staleOnly.is_stale, true);
});

test('property CRUD mirrors balance_snapshots, links mortgage equity, and builds safe lookup URLs', () => {
  const db = openDatabase(':memory:');
  const today = '2026-12-01';
  const mortgageId = addFileAccount(db, {
    name: 'Primary Mortgage',
    kind: 'loan',
    institution: 'Demo Credit Union',
    balance: '310000',
  }, { today });

  const prop = createProperty(db, {
    name: 'Maple Home',
    address_line1: '742 Maple Ridge Dr',
    city: 'Austin',
    state: 'TX',
    postal_code: '78704',
    beds: 3,
    baths: 2.5,
    sqft: 2140,
    linked_mortgage_account_id: mortgageId,
    initial_value: '460000',
    initial_source: 'zillow',
  }, { environment: 'production', today });

  assert.equal(prop.best_estimate.value_cents, 46000000);
  assert.equal(prop.linked_mortgage.balance_cents, 31000000);
  assert.equal(prop.home_equity_cents, 15000000);
  assert.match(prop.lookup_links.zillow, /^https:\/\/www\.zillow\.com\//);
  assert.match(prop.lookup_links.redfin, /^https:\/\/www\.redfin\.com\//);
  assert.match(prop.lookup_links.realtor, /^https:\/\/www\.realtor\.com\//);

  const nw1 = netWorthBreakdown(db, 'production', { manual: manualEntries, today });
  assert.equal(nw1.real_estate_cents, 46000000);
  assert.equal(nw1.loans_cents, 31000000);
  assert.equal(nw1.net_worth_cents, 15000000); // zero double-counting!

  const added = addPropertyValuation(db, prop.id, {
    source: 'appraisal',
    value: '480000',
    as_of_date: today,
  }, { environment: 'production', today });
  assert.equal(added.property.best_estimate.value_cents, 47000000);
  assert.equal(added.property.home_equity_cents, 16000000);

  const updated = updateProperty(db, prop.id, {
    estimate_strategy: 'manual_override',
    manual_override: '490000',
  }, { environment: 'production', today });
  assert.equal(updated.best_estimate.value_cents, 49000000);
  assert.equal(netWorthBreakdown(db, 'production', { today }).net_worth_cents, 18000000);

  const afterDelVal = deletePropertyValuation(db, prop.id, added.valuation_id, { environment: 'production', today });
  assert.equal(afterDelVal.valuations.length, 1);

  assert.equal(deleteProperty(db, prop.id), true);
  assert.equal(getProperty(db, 'production', prop.id), null);
  assert.equal(listProperties(db, 'production').length, 0);
});

test('balanceHistoryDetailed explains new-account step changes and matches current net worth', () => {
  const db = openDatabase(':memory:');
  const chk = addFileAccount(db, { name: 'Checking', kind: 'checking', balance: '5000' }, { today: '2026-10-01' });
  const inv = addFileAccount(db, { name: 'Brokerage', kind: 'investment', balance: '12000' }, { today: '2026-11-01' });
  const card = addFileAccount(db, { name: 'Travel Card', kind: 'credit_card', balance: '1500' }, { today: '2026-10-01' });
  addManualEntry(db, { type: 'loan', date: '2026-10-15', amount: '1000', counterparty: 'Pat', description: 'Loan' });
  db.prepare(`INSERT INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, '2026-12-01', 620000)`).run(chk);
  db.prepare(`INSERT INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, '2026-12-01', 120000)`).run(card);
  db.prepare(`INSERT INTO balance_snapshots (account_id, as_of_date, current_cents) VALUES (?, '2026-12-01', 1350000)`).run(inv);

  const hist = balanceHistoryDetailed(db, 'production', { days: 'all', manual: manualEntries, today: '2026-12-01' });
  assert.equal(hist.starts_on, '2026-10-01');
  assert.equal(hist.events.length, 1);
  assert.equal(hist.events[0].date, '2026-11-01');
  assert.equal(hist.events[0].name, 'Brokerage');
  assert.equal(hist.events[0].delta_cents, 1200000);
  // Last point MUST equal current net worth: 6200 + 13500 - 1200 - 1000 = 17500
  assert.equal(hist.current_net_worth_cents, 1750000);
  assert.equal(hist.points.at(-1).net_worth_cents, hist.current_net_worth_cents);
});

test('RentCast monthly call cap returns 429 before calling provider and never echoes apiKey', async () => {
  const dir = mkTmpDir();
  const fakeProvider = createFakePropertyProvider();
  const secretKey = 'rc-test-secret-never-echo-999';
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    propertyProvider: fakeProvider,
  });

  try {
    const addrs = await runtime.start();
    const base = `http://127.0.0.1:${addrs.main.port}`;
    const post = (p, body) =>
      fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Unconfigured refresh returns 409.
    const propRes = await (await post('/api/properties', {
      address_line1: '500 Quota Way',
      city: 'Austin',
      state: 'TX',
      postal_code: '78704',
    })).json();
    const propId = propRes.property.id;
    const unconf = await post(`/api/properties/${propId}/refresh`, {});
    assert.equal(unconf.status, 409);

    // Save key + set cap to 1.
    const saveRes = await post('/api/setup/rentcast/key', { apiKey: secretKey });
    assert.equal(saveRes.status, 200);
    const saveText = await saveRes.text();
    assert.ok(!saveText.includes(secretKey), 'apiKey must never be echoed');

    const capRes = await post('/api/setup/rentcast/settings', { monthlyCap: 1 });
    assert.equal(capRes.status, 200);

    // First refresh succeeds and invokes provider once.
    const r1 = await post(`/api/properties/${propId}/refresh`, {});
    assert.equal(r1.status, 200);
    assert.equal(fakeProvider.calls.length, 1);
    const r1Body = await r1.json();
    assert.equal(r1Body.rentcast.callsUsedThisMonth, 1);
    assert.equal(r1Body.rentcast.callsRemaining, 0);
    assert.ok(r1Body.property.best_estimate.value_cents > 0);
    assert.ok(r1Body.property.valuations[0].comps.length >= 1);

    // Second refresh is blocked with 429 BEFORE calling provider!
    const r2 = await post(`/api/properties/${propId}/refresh`, {});
    assert.equal(r2.status, 429);
    const r2Body = await r2.json();
    assert.equal(r2Body.code, 'MONTHLY_QUOTA_REACHED');
    assert.equal(fakeProvider.calls.length, 1, 'provider must not be called past monthly cap');
  } finally {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('RentCast client scrubs apiKey from upstream error messages', async () => {
  const key = 'SUPER_SECRET_RC_KEY_12345';
  const client = createRentCastClient({
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      json: async () => ({ message: `Upstream error for key ${key}` }),
    }),
  });
  await assert.rejects(
    () => client.lookupValuation({ apiKey: key, address: '123 Main St, Austin, TX 78704' }),
    (err) => {
      assert.ok(!err.message.includes(key));
      assert.ok(err.message.includes('[redacted]'));
      return true;
    }
  );
});

test('MCP list_properties, net_worth_breakdown, and balance_history match HTTP endpoints', async () => {
  const db = openDatabase(':memory:');
  const todayIso = '2026-12-01';
  seedDemo(db, { today: new Date(`${todayIso}T12:00:00Z`), environment: 'production' });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcpServer = await createMcpServer({ db, environment: 'production', manual: manualEntries, today: todayIso });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(a);
  const client = new Client({ name: 'prop-test', version: '1' });
  await client.connect(b);

  try {
    const webProps = await (await fetch(`${base}/api/properties`)).json();
    const webOverview = await (await fetch(`${base}/api/overview`)).json();
    const aiProps = (await client.callTool({ name: 'list_properties', arguments: {} })).structuredContent;
    const aiNw = (await client.callTool({ name: 'net_worth_breakdown', arguments: {} })).structuredContent;

    assert.equal(aiProps.properties.length, webProps.properties.length);
    assert.equal(aiProps.properties[0].address, webProps.properties[0].formatted_address);
    assert.equal(aiProps.properties[0].home_equity, toDollars(webProps.properties[0]).home_equity);
    assert.equal(aiNw.real_estate, toDollars(webOverview.balance_sheet).real_estate);
    assert.equal(aiNw.net_worth, toDollars(webOverview.balance_sheet).net_worth);
  } finally {
    await client.close();
    server.close();
  }
});

test('Browser UI: balance labels, Net Worth chart ranges & drill-down, Loans label, and Assets view on desktop and phone', async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  seedDemo(db, { today: new Date(), environment: 'production' });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production' }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(() => cdp.close());

  const nav = async (url) => {
    await cdp.send('Page.navigate', { url });
    await cdp.waitFor('document.readyState === "complete"');
  };

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await nav(`${base}/#/overview`);
  await cdp.waitFor('document.querySelector("#ov-balance .sheet-legend")?.textContent?.includes("Real estate")');

  const legendText = await cdp.evalJs('document.querySelector("#ov-balance .sheet-legend").textContent');
  for (const label of ['Cash', 'Investments', 'Real estate', 'Cards', 'Loans', 'Owed to people']) {
    assert.ok(legendText.includes(label), `balance bar legend should include "${label}" (got: ${legendText})`);
  }
  assert.ok(!legendText.includes('Cash & savings'), 'old misleading label must be gone');
  assert.ok(!legendText.includes('Card balances'), 'old misleading label must be gone');

  // Net worth chart renders and switches ranges cleanly.
  await cdp.waitFor('document.querySelector("#ov-networth svg.line-svg") !== null');
  const meta90 = await cdp.evalJs('document.querySelector("#nw-meta").textContent');
  assert.ok(meta90.includes('History starts'), 'chart must show history start date');

  await cdp.evalJs('document.querySelector("#nw-ranges button[data-days=\'all\']").click()');
  await cdp.waitFor('document.querySelector("#nw-ranges button[data-days=\'all\']").classList.contains("active")');
  await cdp.waitFor('document.querySelector("#ov-networth svg.line-svg") !== null');

  // Loans label accurately describes formula.
  await nav(`${base}/#/loans`);
  await cdp.waitFor('document.querySelector(".view[data-view=\'loans\']")?.textContent?.includes("Cash minus cards, loans & owed to people")');

  // Assets view shows seeded home, linked mortgage, and equity.
  await nav(`${base}/#/assets`);
  await cdp.waitFor('document.querySelector("#as-list")?.textContent?.includes("742 Maple Ridge Dr")');
  const assetsText = await cdp.evalJs('document.querySelector("#as-list").textContent');
  assert.ok(assetsText.includes('Home equity'));

  // Phone viewport check (390px) — no horizontal overflow.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await nav(`${base}/#/overview`);
  await cdp.waitFor('document.querySelector("#ov-networth svg.line-svg") !== null');
  const overflow = await cdp.evalJs('document.documentElement.scrollWidth > window.innerWidth + 1');
  assert.equal(overflow, false, 'overview should not overflow horizontally on 390px phone');
});

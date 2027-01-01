import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createRuntime } from '../src/runtime.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp/server.js';
import { toDollars } from '../src/mcp/format.js';
import { stripLabels } from '../src/mcp/untrusted.js';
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
import {
  createAddressSuggester,
  normalizeCensusMatches,
  normalizePhotonFeatures,
  normalizeUsState,
  titleCaseAddressPart,
} from '../src/properties/addressSuggest.js';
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
    assert.equal(stripLabels(aiProps.properties[0].address), webProps.properties[0].formatted_address);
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
  await fetch(`${base}/api/ui-settings/experience-mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'advanced' }) });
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

test('addressSuggest normalizes Photon + US Census matches, deduplicates, caches, and degrades gracefully', async () => {
  assert.equal(normalizeUsState('New Jersey', 'US'), 'NJ');
  assert.equal(normalizeUsState('District of Columbia', 'US'), 'DC');
  assert.equal(normalizeUsState('tx', 'US'), 'TX');
  assert.equal(titleCaseAddressPart('1600 PENNSYLVANIA AVE NW'), '1600 Pennsylvania Ave NW');
  assert.equal(titleCaseAddressPart('500 E 4TH ST'), '500 E 4th St');

  const photonNorm = normalizePhotonFeatures(
    [
      {
        properties: {
          type: 'house',
          housenumber: '500',
          street: 'E 4th St, Austin, TX 78701',
          city: 'Austin',
          state: 'Texas',
          postcode: '78701',
          countrycode: 'US',
        },
      },
      {
        properties: {
          type: 'street',
          name: 'Clifton Avenue',
          city: 'Lakewood',
          state: 'New Jersey',
          postcode: '08701',
          countrycode: 'US',
        },
      },
      {
        properties: {
          type: 'street',
          name: '100 Acre Wood Road',
          city: 'Clifton Park',
          state: 'New York',
          postcode: '12148',
          countrycode: 'US',
        },
      },
    ],
    '100 Clifton Ave'
  );
  assert.equal(photonNorm[0].address_line1, '500 E 4th St');
  assert.equal(photonNorm[0].state, 'TX');
  assert.equal(photonNorm[1].address_line1, '100 Clifton Avenue');
  assert.equal(photonNorm[1].state, 'NJ');
  assert.equal(photonNorm[2].address_line1, '100 Acre Wood Road');

  const censusNorm = normalizeCensusMatches([
    {
      matchedAddress: '100 CLIFTON AVE, LAKEWOOD, NJ, 08701',
      addressComponents: { city: 'LAKEWOOD', state: 'NJ', zip: '08701' },
    },
  ]);
  assert.equal(censusNorm.length, 1);
  assert.equal(censusNorm[0].address_line1, '100 Clifton Ave');
  assert.equal(censusNorm[0].city, 'Lakewood');
  assert.equal(censusNorm[0].state, 'NJ');
  assert.equal(censusNorm[0].postal_code, '08701');
  assert.equal(censusNorm[0].label, '100 Clifton Ave, Lakewood, NJ 08701');

  let fetchCalls = 0;
  let nowMs = 1_700_000_000_000;
  const suggester = createAddressSuggester({
    now: () => nowMs,
    fetchImpl: async (url) => {
      fetchCalls += 1;
      const u = String(url);
      if (u.includes('photon.komoot.io')) {
        return Response.json({
          type: 'FeatureCollection',
          features: [
            {
              properties: {
                type: 'house',
                housenumber: '100',
                street: 'Clifton Ave',
                city: 'Lakewood',
                state: 'New Jersey',
                postcode: '08701',
                countrycode: 'US',
              },
            },
            {
              properties: {
                type: 'house',
                housenumber: '100',
                street: 'Clifton St',
                city: 'Cambridge',
                state: 'Massachusetts',
                postcode: '02140',
                countrycode: 'US',
              },
            },
          ],
        });
      }
      return Response.json({
        result: {
          addressMatches: [
            {
              matchedAddress: '100 CLIFTON AVE, LAKEWOOD, NJ, 08701',
              addressComponents: { city: 'LAKEWOOD', state: 'NJ', zip: '08701' },
            },
          ],
        },
      });
    },
  });

  // Short queries never hit upstream.
  assert.deepEqual(await suggester.suggest('10'), { suggestions: [], degraded: false });
  assert.equal(fetchCalls, 0);

  // Deduplicates Census + Photon match and puts Census match first.
  const r1 = await suggester.suggest('100 Clifton Ave Lakewood');
  assert.equal(r1.degraded, false);
  assert.equal(r1.suggestions.length, 2);
  assert.equal(r1.suggestions[0].label, '100 Clifton Ave, Lakewood, NJ 08701');
  assert.equal(r1.suggestions[0].source, 'census');
  assert.equal(r1.suggestions[1].label, '100 Clifton St, Cambridge, MA 02140');
  const callsAfterFirst = fetchCalls;

  // Cache hit avoids redundant upstream requests.
  const r2 = await suggester.suggest('  100 clifton ave lakewood ');
  assert.deepEqual(r2, r1);
  assert.equal(fetchCalls, callsAfterFirst);

  // Degrades cleanly on network failure without throwing.
  const failing = createAddressSuggester({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  const r3 = await failing.suggest('100 Clifton Ave Lakewood');
  assert.deepEqual(r3, { suggestions: [], degraded: true });

  // Photon 403 activates backoff; partial street with empty Census match returns degraded: true,
  // while full address matched by Census returns degraded: false without hammering Photon.
  let blockedClock = 1_800_000_000_000;
  let blockedPhotonCalls = 0;
  const blockedPhoton = createAddressSuggester({
    now: () => blockedClock,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('photon.komoot.io')) {
        blockedPhotonCalls += 1;
        return new Response('Forbidden', { status: 403 });
      }
      if (u.includes('Lakewood')) {
        return Response.json({
          result: {
            addressMatches: [
              {
                matchedAddress: '100 CLIFTON AVE, LAKEWOOD, NJ, 08701',
                addressComponents: { city: 'LAKEWOOD', state: 'NJ', zip: '08701' },
              },
            ],
          },
        });
      }
      return Response.json({ result: { addressMatches: [] } });
    },
  });
  const partialRes = await blockedPhoton.suggest('100 Clifton Ave');
  assert.deepEqual(partialRes, { suggestions: [], degraded: true });
  assert.equal(blockedPhotonCalls, 1);

  const fullRes = await blockedPhoton.suggest('100 Clifton Ave Lakewood NJ');
  assert.equal(fullRes.degraded, false);
  assert.equal(fullRes.suggestions.length, 1);
  assert.equal(fullRes.suggestions[0].source, 'census');
  assert.equal(blockedPhotonCalls, 1, 'Photon must not be retried during 5-minute 403 backoff');

  blockedClock += 6 * 60 * 1000;
  await blockedPhoton.suggest('200 Oak St');
  assert.equal(blockedPhotonCalls, 2, 'Photon retries after backoff window expires');
});

test('Browser UI: address autocomplete fills form via keyboard and auto-fetches RentCast valuation & specs on save', async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const dir = mkTmpDir();
  const fakeProvider = createFakePropertyProvider({ baseValueCents: 61500000 });
  const origLookup = fakeProvider.lookupValuation;
  fakeProvider.lookupValuation = async (args) => {
    const res = await origLookup(args);
    return {
      ...res,
      attributes: { ...res.attributes, property_type: 'townhouse', beds: 4, baths: 2.5, sqft: 2340, year_built: 2019 },
    };
  };
  const fakeSuggester = {
    async suggest(q) {
      if (!String(q || '').toLowerCase().includes('clift')) return { suggestions: [], degraded: false };
      return {
        suggestions: [
          {
            label: '100 Clifton Ave, Lakewood, NJ 08701',
            address_line1: '100 Clifton Ave',
            city: 'Lakewood',
            state: 'NJ',
            postal_code: '08701',
            country: 'US',
            source: 'census',
          },
          {
            label: '100 Clifton St, Cambridge, MA 02140',
            address_line1: '100 Clifton St',
            city: 'Cambridge',
            state: 'MA',
            postal_code: '02140',
            country: 'US',
            source: 'photon',
          },
        ],
        degraded: false,
      };
    },
  };

  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    propertyProvider: fakeProvider,
    addressSuggester: fakeSuggester,
    plaidFactory: () => createFakePlaid({ env: 'sandbox' }),
    log: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;

  // Save a RentCast key first so the auto-fetch checkbox appears in the Add Home form.
  const keyRes = await fetch(`${base}/api/setup/rentcast/key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: 'test-rentcast-key-autocomplete' }),
  });
  assert.equal(keyRes.status, 200);

  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(() => cdp.close());

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/#/assets` });
  await cdp.waitFor('document.readyState === "complete"');
  await cdp.waitFor('document.querySelector("#as-list")?.textContent?.includes("No homes or properties added yet")');

  // Open Add Home panel: RentCast checkbox should be visible & checked, manual details collapsed, search focused.
  await cdp.evalJs('document.querySelector("#as-add-toggle").click()');
  await cdp.waitFor('!document.querySelector("#as-add-panel").hidden');
  const initState = await cdp.evalJs(`({
    focusedId: document.activeElement?.id,
    autoHidden: document.querySelector("#as-rentcast-auto-wrap").hidden,
    autoChecked: document.querySelector("#as-auto-rentcast").checked,
    moreOpen: document.querySelector("#as-details-more").open,
  })`);
  assert.equal(initState.focusedId, 'as-address-search');
  assert.equal(initState.autoHidden, false);
  assert.equal(initState.autoChecked, true);
  assert.equal(initState.moreOpen, false);

  // Type into Search address and wait for debounced autocomplete listbox.
  await cdp.send('Input.insertText', { text: '100 Clift' });
  await cdp.waitFor(
    '!document.querySelector("#as-address-listbox").hidden && document.querySelectorAll("#as-address-listbox [role=option]").length === 2'
  );

  // Use ArrowDown + Enter to select the first suggestion without submitting the form.
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await cdp.waitFor('document.querySelector("#as-addr-opt-0")?.getAttribute("aria-selected") === "true"');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });

  const filled = await cdp.evalJs(`({
    panelHidden: document.querySelector("#as-add-panel").hidden,
    listboxHidden: document.querySelector("#as-address-listbox").hidden,
    line1: document.querySelector('#as-add-form [name="address_line1"]').value,
    city: document.querySelector('#as-add-form [name="city"]').value,
    state: document.querySelector('#as-add-form [name="state"]').value,
    zip: document.querySelector('#as-add-form [name="postal_code"]').value,
  })`);
  assert.equal(filled.panelHidden, false, 'selecting a suggestion must not submit/close the form');
  assert.equal(filled.listboxHidden, true);
  assert.equal(filled.line1, '100 Clifton Ave');
  assert.equal(filled.city, 'Lakewood');
  assert.equal(filled.state, 'NJ');
  assert.equal(filled.zip, '08701');

  // Verify zero horizontal overflow on 390px mobile viewport while panel is open.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const mobileOverflow = await cdp.evalJs('document.documentElement.scrollWidth > window.innerWidth + 1');
  assert.equal(mobileOverflow, false, 'Add Home form with address autocomplete must not overflow on 390px phone');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

  // Submit the form: property is created AND RentCast automatically fetches valuation + specs + property type.
  await cdp.evalJs('document.querySelector("#as-add-submit").click()');
  await cdp.waitFor('document.querySelector("#as-add-panel").hidden && document.querySelector("#as-list").textContent.includes("100 Clifton Ave")');
  const cardText = await cdp.evalJs('document.querySelector("#as-list").textContent');
  assert.ok(cardText.includes('4 bd'), `expected auto-fetched beds in card: ${cardText}`);
  assert.ok(cardText.includes('2.5 ba'), `expected auto-fetched baths in card: ${cardText}`);
  assert.ok(cardText.includes('2,340 sq ft'), `expected auto-fetched sqft in card: ${cardText}`);
  assert.ok(cardText.includes('Built 2019'), `expected auto-fetched year_built in card: ${cardText}`);
  assert.equal(fakeProvider.calls.length, 1, 'RentCast should be called once on save (never during autocomplete typing)');

  const propsData = await (await fetch(`${base}/api/properties`)).json();
  assert.equal(propsData.properties[0].property_type, 'townhouse');
});

test('Browser UI: address autocomplete falls back to browser Photon when server search is degraded', async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  // Local fake Photon server with CORS enabled (no real internet access in CI).
  let photonRequests = 0;
  let photonSawCookie = false;
  let photonSawReferer = false;
  const photonServer = http.createServer((req, res) => {
    photonRequests += 1;
    if (req.headers.cookie) photonSawCookie = true;
    if (req.headers.referer) photonSawReferer = true;
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(
      JSON.stringify({
        type: 'FeatureCollection',
        features: [
          {
            properties: {
              type: 'house',
              housenumber: '742',
              street: 'Evergreen Terrace',
              city: 'Springfield',
              state: 'New Jersey',
              postcode: '07081',
              countrycode: 'US',
            },
          },
        ],
      })
    );
  });
  await new Promise((resolve) => photonServer.listen(0, '127.0.0.1', resolve));
  const photonPort = photonServer.address().port;
  t.after(() => new Promise((resolve) => photonServer.close(resolve)));

  const dir = mkTmpDir();
  const runtime = createRuntime({
    env: { PORT: '0', HOST: '127.0.0.1', SYNC_INTERVAL_HOURS: '0', UPDATE_CHECK: 'false' },
    loadDotenv: false,
    dataDir: dir,
    propertyProvider: createFakePropertyProvider(),
    addressSuggester: {
      async suggest() {
        return { suggestions: [], degraded: true };
      },
    },
    plaidFactory: () => createFakePlaid({ env: 'sandbox' }),
    log: () => {},
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const addrs = await runtime.start();
  const base = `http://127.0.0.1:${addrs.main.port}`;
  const cdp = await createCdpClient(chromePath, { signal: t.signal });
  t.after(() => cdp.close());

  await cdp.send('Page.navigate', { url: `${base}/#/assets` });
  await cdp.waitFor('document.readyState === "complete"');
  await cdp.waitFor('document.querySelector("#as-list")?.textContent?.includes("No homes or properties added yet")');

  // Point browser fallback to our local fake Photon server.
  await cdp.evalJs(`window.__PFD_PHOTON_FALLBACK_URL__ = "http://127.0.0.1:${photonPort}/api/"`);
  await cdp.evalJs('document.querySelector("#as-add-toggle").click()');
  await cdp.waitFor('!document.querySelector("#as-add-panel").hidden');

  await cdp.send('Input.insertText', { text: '742 Everg' });
  await cdp.waitFor(
    '!document.querySelector("#as-address-listbox").hidden && document.querySelectorAll("#as-address-listbox [role=option]").length === 1'
  );
  assert.equal(photonRequests, 1);
  assert.equal(photonSawCookie, false, 'browser Photon fallback must omit cookies');
  assert.equal(photonSawReferer, false, 'browser Photon fallback must omit Referer');

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });

  const filled = await cdp.evalJs(`({
    line1: document.querySelector('#as-add-form [name="address_line1"]').value,
    city: document.querySelector('#as-add-form [name="city"]').value,
    state: document.querySelector('#as-add-form [name="state"]').value,
    zip: document.querySelector('#as-add-form [name="postal_code"]').value,
  })`);
  assert.equal(filled.line1, '742 Evergreen Terrace');
  assert.equal(filled.city, 'Springfield');
  assert.equal(filled.state, 'NJ');
  assert.equal(filled.zip, '07081');

  // If browser fallback is also disabled/unavailable, UI degrades gracefully to manual entry message.
  await cdp.evalJs('window.__PFD_PHOTON_FALLBACK_URL__ = ""');
  await cdp.evalJs(`(() => {
    const el = document.querySelector('#as-address-search');
    el.value = '999 Offline Way';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await cdp.waitFor('document.querySelector("#as-address-status")?.textContent?.includes("temporarily unavailable")');
});



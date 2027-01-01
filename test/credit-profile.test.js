import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMcpServer } from '../src/mcp/server.js';
import { toDollars } from '../src/mcp/format.js';
import { stripLabels } from '../src/mcp/untrusted.js';
import { overview } from '../src/services/reports.js';
import { seedDemo } from '../demo/seed.js';
import { adaptDatabase } from '../demo/browser/sqlite-adapter.js';
import {
  CreditProfileError,
  addCreditFactors,
  addCreditScore,
  deleteCreditFactors,
  deleteCreditScore,
  getCreditFactors,
  getCreditProfile,
  getCreditScore,
  listCreditFactors,
  listCreditProviders,
  listCreditScores,
  registerCreditProvider,
  scoreBand,
  unregisterCreditProvider,
  updateCreditFactors,
  updateCreditScore,
} from '../src/services/creditProfile.js';
import { createFakePlaid } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function startTestServer({ seed = false, today = new Date() } = {}) {
  const db = openDatabase(':memory:');
  if (seed) seedDemo(db, { today, environment: 'production' });
  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ db, server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function browserStyleDatabase() {
  const SQL = await initSqlJs();
  const raw = new SQL.Database();
  const dir = path.join(root, 'src/db/migrations');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
    raw.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  }
  return adaptDatabase(raw);
}

const TIMESTAMP_KEYS = new Set(['created_at', 'updated_at']);
function stripTimestamps(value) {
  if (Array.isArray(value)) return value.map(stripTimestamps);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = TIMESTAMP_KEYS.has(k) ? '<ts>' : stripTimestamps(v);
    }
    return out;
  }
  return value;
}

test('schema has no PII identity columns (SSN, DOB, ID documents)', () => {
  const db = openDatabase(':memory:');
  const forbidden = /(ssn|social_security|dob|birth|passport|license|national_id|tin)/i;
  for (const table of ['credit_scores', 'credit_factors']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    assert.ok(cols.length > 0, `${table} must exist`);
    for (const col of cols) {
      assert.doesNotMatch(col, forbidden, `${table}.${col} must not store PII`);
    }
  }
  db.close();
});

test('scoreBand maps standard score ranges to plain-language labels', () => {
  assert.equal(scoreBand(300), 'Poor');
  assert.equal(scoreBand(579), 'Poor');
  assert.equal(scoreBand(580), 'Fair');
  assert.equal(scoreBand(669), 'Fair');
  assert.equal(scoreBand(670), 'Good');
  assert.equal(scoreBand(739), 'Good');
  assert.equal(scoreBand(740), 'Very good');
  assert.equal(scoreBand(799), 'Very good');
  assert.equal(scoreBand(800), 'Exceptional');
  assert.equal(scoreBand(850), 'Exceptional');
  assert.equal(scoreBand(null), '—');
});

test('credit scores and factors CRUD and validation rules', () => {
  const db = openDatabase(':memory:');

  // Scores validation
  for (const bad of [
    { as_of_date: '2026-12-01', score: 299, bureau: 'experian' },
    { as_of_date: '2026-12-01', score: 851, bureau: 'experian' },
    { as_of_date: '2026-12-01', score: 742.5, bureau: 'experian' },
    { as_of_date: '2026-12-01', score: '742a', bureau: 'experian' },
    { as_of_date: '2026-12-01', score: 742, bureau: 'unknown_bureau' },
    { as_of_date: '2026-12-01', score: 742, bureau: 'experian', model: 'fico_99' },
    { as_of_date: '2026-02-30', score: 742, bureau: 'experian' },
    { as_of_date: '12/01/2026', score: 742, bureau: 'experian' },
  ]) {
    assert.throws(() => addCreditScore(db, bad), CreditProfileError, `should reject ${JSON.stringify(bad)}`);
  }

  // Scores CRUD
  const s1 = addCreditScore(db, {
    as_of_date: '2026-10-15',
    score: 720,
    bureau: 'experian',
    model: 'fico_8',
    source: '  Experian  ',
    notes: 'First reading',
  });
  assert.equal(s1.score, 720);
  assert.equal(s1.band, 'Good');
  assert.equal(s1.source, 'Experian');

  const s2 = addCreditScore(db, { as_of_date: '2026-11-15', score: '748', bureau: 'experian' });
  assert.equal(s2.model, 'fico_8');
  assert.equal(s2.band, 'Very good');
  assert.equal(listCreditScores(db).length, 2);
  assert.equal(listCreditScores(db, { bureau: 'transunion' }).length, 0);

  const s2Updated = updateCreditScore(db, s2.id, { score: 805, notes: 'Paid down cards' });
  assert.equal(s2Updated.score, 805);
  assert.equal(s2Updated.band, 'Exceptional');
  assert.equal(s2Updated.notes, 'Paid down cards');
  assert.equal(getCreditScore(db, 999999), undefined);
  assert.equal(updateCreditScore(db, 999999, { score: 700 }), undefined);

  assert.equal(deleteCreditScore(db, s1.id), true);
  assert.equal(deleteCreditScore(db, s1.id), false);
  assert.equal(listCreditScores(db).length, 1);

  // Factors validation
  for (const bad of [
    { as_of_date: '2026-12-01', bureau: 'experian', on_time_payment_pct: -1 },
    { as_of_date: '2026-12-01', bureau: 'experian', on_time_payment_pct: 100.1 },
    { as_of_date: '2026-12-01', bureau: 'experian', oldest_account_months: -5 },
    { as_of_date: '2026-12-01', bureau: 'experian', average_account_months: 12.5 },
    { as_of_date: '2026-12-01', bureau: 'experian', hard_inquiries_2y: -1 },
    { as_of_date: '2026-12-01', bureau: 'experian', derogatory_marks: -2 },
    { as_of_date: '2026-02-29', bureau: 'experian' },
  ]) {
    assert.throws(() => addCreditFactors(db, bad), CreditProfileError, `should reject ${JSON.stringify(bad)}`);
  }

  // Factors CRUD
  const f1 = addCreditFactors(db, {
    as_of_date: '2026-11-10',
    bureau: 'transunion',
    on_time_payment_pct: 99.4,
    oldest_account_months: 96,
    average_account_months: 48,
    hard_inquiries_2y: 2,
    derogatory_marks: 0,
  });
  assert.equal(f1.on_time_payment_pct, 99.4);
  assert.equal(listCreditFactors(db).length, 1);

  const f1Updated = updateCreditFactors(db, f1.id, { on_time_payment_pct: 100, hard_inquiries_2y: 1, notes: 'Clean' });
  assert.equal(f1Updated.on_time_payment_pct, 100);
  assert.equal(f1Updated.hard_inquiries_2y, 1);
  assert.equal(f1Updated.notes, 'Clean');
  assert.equal(getCreditFactors(db, 999999), undefined);

  assert.equal(deleteCreditFactors(db, f1.id), true);
  assert.equal(deleteCreditFactors(db, f1.id), false);
  assert.equal(listCreditFactors(db).length, 0);

  db.close();
});

test('pluggable credit provider registry exposes metadata only', () => {
  assert.throws(() => registerCreditProvider({ id: 'Bad ID!', name: 'Test' }), CreditProfileError);
  assert.throws(() => registerCreditProvider({ id: 'valid-id', name: '' }), CreditProfileError);

  const meta = registerCreditProvider({
    id: 'mock-provider',
    name: 'Mock Bureau Feed',
    capabilities: ['scores', 'scores', 'factors'],
    apiKey: 'should-never-appear',
    fetchProfile: async () => ({}),
  });
  assert.deepEqual(meta, { id: 'mock-provider', name: 'Mock Bureau Feed', capabilities: ['scores', 'factors'] });
  const listed = listCreditProviders();
  assert.ok(listed.some((p) => p.id === 'mock-provider'));
  assert.ok(!JSON.stringify(listed).includes('should-never-appear'));
  assert.equal(unregisterCreditProvider('mock-provider'), true);
  assert.equal(listCreditProviders().some((p) => p.id === 'mock-provider'), false);
});

test('live utilization parity with overview() and sql.js compatibility', async () => {
  const today = new Date('2026-12-18T12:00:00Z');
  const todayStr = '2026-12-18';
  const real = openDatabase(':memory:');
  seedDemo(real, { today, environment: 'production' });
  const demo = await browserStyleDatabase();
  seedDemo(demo, { today, environment: 'production' });

  const ov = overview(real, 'production', { today: todayStr });
  const cpReal = getCreditProfile(real, 'production', { today: todayStr });
  const cpDemo = getCreditProfile(demo, 'production', { today: todayStr });

  assert.equal(cpReal.live.card_count, ov.selection.cards);
  assert.equal(cpReal.live.total_revolving_debt_cents, ov.selection.card_debt_cents);
  assert.equal(cpReal.live.total_credit_limit_cents, ov.selection.credit_limit_cents);
  assert.equal(cpReal.live.overall_utilization, ov.selection.utilization);
  assert.deepEqual(cpReal.live.upcoming_due_dates, ov.upcoming_payments);

  assert.ok(cpReal.scores.length >= 12);
  assert.ok(cpReal.latest_by_bureau.experian.delta > 0);
  assert.deepEqual(stripTimestamps(cpDemo), stripTimestamps(cpReal));

  real.close();
});

test('API routes and MCP credit_profile tool match exactly', async () => {
  const today = new Date('2026-12-18T12:00:00Z');
  const { db, server, url } = await startTestServer({ seed: true, today });
  try {
    const post = (p, body) => fetch(`${url}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    // Validation error -> 400
    assert.equal((await post('/api/credit-profile/scores', { as_of_date: '2026-12-18', score: 900, bureau: 'experian' })).status, 400);
    assert.equal((await post('/api/credit-profile/scores/999999/update', { score: 750 })).status, 404);
    assert.equal((await post('/api/credit-profile/scores/999999/delete', {})).status, 404);

    // Score CRUD via HTTP
    const createRes = await post('/api/credit-profile/scores', {
      as_of_date: '2026-12-18',
      score: 760,
      bureau: 'equifax',
      model: 'fico_8',
      source: 'myFICO',
    });
    assert.equal(createRes.status, 201);
    const { score: created } = await createRes.json();
    assert.equal(created.band, 'Very good');

    const updRes = await post(`/api/credit-profile/scores/${created.id}/update`, { score: 775 });
    assert.equal(updRes.status, 200);
    assert.equal((await updRes.json()).score.score, 775);

    // Factors CRUD via HTTP
    const fRes = await post('/api/credit-profile/factors', {
      as_of_date: '2026-12-18',
      bureau: 'equifax',
      on_time_payment_pct: 100,
      oldest_account_months: 102,
      hard_inquiries_2y: 1,
      derogatory_marks: 0,
    });
    assert.equal(fRes.status, 201);
    const { factors } = await fRes.json();
    assert.equal((await post(`/api/credit-profile/factors/${factors.id}/update`, { hard_inquiries_2y: 0 })).status, 200);

    // GET /api/credit-profile vs MCP credit_profile
    const apiProfile = await (await fetch(`${url}/api/credit-profile`)).json();
    const mcpServer = await createMcpServer({ db, environment: 'production', manual: null, today: apiProfile.as_of });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);

    const { tools } = await client.listTools();
    const toolMeta = tools.find((t) => t.name === 'credit_profile');
    assert.ok(toolMeta, 'credit_profile MCP tool must be registered');
    assert.equal(toolMeta.annotations?.readOnlyHint, true);

    const res = await client.callTool({ name: 'credit_profile', arguments: {} });
    assert.ok(!res.isError);
    const { based_on: basedOn, about_quoted_text: note, annual_report: annual, ...answer } = stripLabels(res.structuredContent);
    const { annual_report: apiAnnual, ...expected } = toDollars(apiProfile);
    assert.deepEqual(answer, expected);
    assert.equal(basedOn.dates.as_of, apiProfile.as_of);
    assert.ok(note);
    assert.equal(annual.url, apiAnnual.url.replace('https://', ''), 'links in AI answers are not clickable');

    assert.equal((await post(`/api/credit-profile/scores/${created.id}/delete`, {})).status, 200);
    assert.equal((await post(`/api/credit-profile/factors/${factors.id}/delete`, {})).status, 200);
  } finally {
    server.close();
    db.close();
  }
});

test('browser: Simple summary card, Advanced Credit view, score add/edit/delete, desktop & phone chart', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const { db, server, url } = await startTestServer({ seed: true });
  let cdp;
  try {
    cdp = await createCdpClient(chromePath, { signal: t.signal });

    // 1. Desktop (1280x800) in Simple mode
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
    });
    // The summary card is added to the Overview under Customize.
    await fetch(`${url}/api/ui-settings/overview-layout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: { version: 2, widgets: [{ id: 'balance', size: 'half' }, { id: 'credit', size: 'half' }] } }) });
    await cdp.send('Page.navigate', { url: `${url}/#/overview` });
    await cdp.waitFor(`Boolean(document.querySelector('#ov-credit .ov-credit-score'))`);

    const simpleOv = await cdp.evalJs(`({
      mode: document.documentElement.dataset.experienceMode,
      score: document.querySelector('#ov-credit .ov-credit-score')?.textContent,
      band: document.querySelector('#ov-credit .band-pill')?.textContent,
      text: document.querySelector('#ov-credit')?.textContent,
    })`);
    assert.equal(simpleOv.mode, 'simple');
    assert.ok(Number(simpleOv.score) >= 300 && Number(simpleOv.score) <= 850);
    assert.ok(simpleOv.text.includes('Utilization'));
    const creditTab = `getComputedStyle(document.querySelector('#page-tabs a[data-view="credit"]')).display`;
    await cdp.evalJs(`location.hash = '#/cards'`);
    await cdp.waitFor(`document.querySelector('#page-tabs a[data-view="credit"]') != null`);
    assert.equal(await cdp.evalJs(creditTab), 'none', 'The Credit tab must be hidden in Simple mode');

    // Direct #/credit deep link works in Simple mode
    await cdp.send('Page.navigate', { url: `${url}/#/credit` });
    await cdp.waitFor(`Boolean(document.querySelector('#cr-trend svg')) && document.querySelectorAll('#cr-scores tr').length > 0`);

    assert.notEqual(await cdp.evalJs(creditTab), 'none', 'A page opened from a link keeps its tab in Simple mode');

    // Switch to Advanced mode and confirm the Credit tab is visible
    await cdp.evalJs(`document.querySelector('.side-foot [data-mode-set="advanced"]').click()`);
    await cdp.waitFor(`document.documentElement.dataset.experienceMode === 'advanced'`);
    const advNav = await cdp.evalJs(creditTab);
    assert.notEqual(advNav, 'none', 'The Credit tab must be visible in Advanced mode');

    // Desktop chart fits without horizontal overflow
    const desktopOverflow = await cdp.evalJs(`document.documentElement.scrollWidth <= window.innerWidth + 1`);
    assert.ok(desktopOverflow, 'Desktop credit view must not overflow horizontally');

    // Add a score via form
    const beforeCount = await cdp.evalJs(`document.querySelectorAll('#cr-scores tr').length`);
    await cdp.evalJs(`(() => {
      document.getElementById('cr-add-score-btn').click();
      const f = document.getElementById('cr-score-form');
      f.score.value = '812';
      f.bureau.value = 'experian';
      f.model.value = 'fico_8';
      f.source.value = 'BrowserTest';
      f.notes.value = 'Added in CDP test';
      f.requestSubmit();
    })()`);
    await cdp.waitFor(`document.querySelectorAll('#cr-scores tr').length === ${beforeCount + 1}`);
    const afterAddText = await cdp.evalJs(`document.getElementById('cr-latest').textContent`);
    assert.ok(afterAddText.includes('812') && afterAddText.includes('Exceptional'));

    // Edit the newly added score
    await cdp.evalJs(`(() => {
      const row = [...document.querySelectorAll('#cr-scores tr')].find((tr) => tr.textContent.includes('BrowserTest'));
      [...row.querySelectorAll('button')].find((b) => b.textContent === 'Edit').click();
    })()`);
    await cdp.waitFor(`document.getElementById('cr-score-wrap').open && document.getElementById('cr-score-form').score.value === '812'`);
    await cdp.evalJs(`(() => {
      const f = document.getElementById('cr-score-form');
      f.score.value = '825';
      f.requestSubmit();
    })()`);
    await cdp.waitFor(`document.getElementById('cr-latest').textContent.includes('825')`);

    // Delete the edited score (via #ask confirm dialog)
    await cdp.evalJs(`(() => {
      const row = [...document.querySelectorAll('#cr-scores tr')].find((tr) => tr.textContent.includes('BrowserTest'));
      [...row.querySelectorAll('button')].find((b) => b.textContent === 'Delete').click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask').open`);
    await cdp.evalJs(`document.getElementById('ask-ok').click()`);
    await cdp.waitFor(`document.querySelectorAll('#cr-scores tr').length === ${beforeCount}`);

    // Filter trend chart by bureau
    const allDots = await cdp.evalJs(`document.querySelectorAll('#cr-trend circle.line-dot').length`);
    await cdp.evalJs(`(() => {
      const sel = document.getElementById('cr-filter-bureau');
      sel.value = 'equifax';
      sel.dispatchEvent(new Event('change'));
    })()`);
    const eqDots = await cdp.evalJs(`document.querySelectorAll('#cr-trend circle.line-dot').length`);
    assert.ok(eqDots > 0 && eqDots < allDots, `filtered dots (${eqDots}) should be fewer than all dots (${allDots})`);

    // 2. Phone viewport (390x844)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
    });
    await cdp.evalJs(`(() => {
      const sel = document.getElementById('cr-filter-bureau');
      sel.value = '';
      sel.dispatchEvent(new Event('change'));
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('#cr-trend svg'))`);
    const phoneMetrics = await cdp.evalJs(`({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      svgWidth: document.querySelector('#cr-trend svg').getBoundingClientRect().width,
    })`);
    assert.ok(phoneMetrics.scrollW <= phoneMetrics.innerW + 1, `Phone overflow: ${phoneMetrics.scrollW} > ${phoneMetrics.innerW}`);
    assert.ok(phoneMetrics.svgWidth > 240 && phoneMetrics.svgWidth <= phoneMetrics.innerW, `Unexpected phone SVG width: ${phoneMetrics.svgWidth}`);
  } finally {
    await cdp?.close();
    server.close();
    db.close();
  }
});

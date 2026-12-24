import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createFakePlaid } from './fake-plaid.js';
import { categoryLabel } from '../src/services/classification.js';
import { overview, report, reportCsvWithMeta } from '../src/services/reports.js';
import { addManualEntry, addRepayment } from '../src/services/manualEntries.js';
import { addFileAccount, setFileAccountBalance } from '../src/services/accounts.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function seedWordingDb() {
  const db = openDatabase(':memory:');
  const connId = Number(
    db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name)
                VALUES ('plaid', 'production', 'item-36', 'tok-36', 'Maple Bank')`).run().lastInsertRowid
  );
  const checkingId = Number(
    db.prepare(`INSERT INTO accounts (connection_id, provider_account_id, name, mask, type, subtype, kind, currency)
                VALUES (?, 'acct-chk', 'Everyday Checking', '1001', 'depository', 'checking', 'asset', 'USD')`).run(connId).lastInsertRowid
  );
  const cardId = Number(
    db.prepare(`INSERT INTO accounts (connection_id, provider_account_id, name, mask, type, subtype, kind, currency)
                VALUES (?, 'acct-crd', 'Cobalt Card', '4242', 'credit', 'credit card', 'liability', 'USD')`).run(connId).lastInsertRowid
  );
  db.prepare(`INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, credit_limit_cents) VALUES (?, '2026-12-23', 450000, NULL)`).run(checkingId);
  db.prepare(`INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, credit_limit_cents) VALUES (?, '2026-12-23', 120000, 1000000)`).run(cardId);

  const tx = db.prepare(`INSERT INTO transactions
    (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary, category_detailed, pending)
    VALUES (?, 'plaid', ?, ?, ?, ?, ?, ?, ?, 0)`);

  // September 2026: small $10 baseline to test dollar-difference fallback in October.
  tx.run(cardId, 'tx-sep-1', '2026-09-10', -1000, 'Corner Coffee', 'Corner Coffee', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_COFFEE');

  // October 2026: $4,200 total ($1,850 groceries + $2,350 superstores) -> tests >2000% baseline jump, full-dollar hbars, clean $1k..$5k axis ticks.
  tx.run(cardId, 'tx-oct-1', '2026-10-12', -185000, 'Fresh Market', 'Fresh Market', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
  tx.run(cardId, 'tx-oct-2', '2026-10-18', -235000, 'Big Box Store', 'Big Box Store', 'GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE');

  // November 2026: $500 spending (matches December's $500 so delta is unchanged).
  tx.run(cardId, 'tx-nov-1', '2026-11-05', -50000, 'Metro Grocery', 'Metro Grocery', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');

  // December 2026: $500 spending + $3,000 income.
  tx.run(cardId, 'tx-dec-1', '2026-12-05', -50000, 'Metro Grocery', 'Metro Grocery', 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
  tx.run(checkingId, 'tx-dec-inc', '2026-12-01', 300000, 'Payroll', 'Acme Employer', 'INCOME', 'INCOME_WAGES');

  return { db, checkingId, cardId };
}

test('Issue #36 unit/API: categoryLabel, past-month insights, small-baseline dollars, part-range avg, /api/session 200, CSV headers, loan error format, docs', async () => {
  // Detailed category prefix stripping
  assert.equal(categoryLabel('FOOD_AND_DRINK'), 'Food and drink');
  assert.equal(categoryLabel('FOOD_AND_DRINK_GROCERIES'), 'Groceries');
  assert.equal(categoryLabel('GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE'), 'Other general merchandise');
  assert.equal(categoryLabel('GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE'), 'Other');
  assert.equal(categoryLabel('BANK_FEES_ATM_FEES', 'BANK_FEES'), 'ATM fees');

  const { db } = seedWordingDb();
  try {
    // Past month overview insights name the month and show dollars instead of 41900% when baseline is tiny ($10 -> $4,200).
    const oct = overview(db, 'production', { month: '2026-10', today: '2026-12-23' });
    const spendInsight = oct.insights.find((i) => i.text.includes('October 2026') && i.text.includes('September 2026'));
    assert.ok(spendInsight, `Expected past-month spending insight naming October/September, got: ${JSON.stringify(oct.insights)}`);
    assert.ok(!spendInsight.text.includes('this month'), 'Past month insight must not say "this month"');
    assert.ok(!spendInsight.text.includes('%'), `Tiny baseline should show dollars, not huge percentage: ${spendInsight.text}`);
    assert.ok(spendInsight.text.includes('$4,190 more'), `Expected dollar difference in insight: ${spendInsight.text}`);

    const catInsight = oct.insights.find((i) => i.text.startsWith('Biggest category in October 2026:'));
    assert.ok(catInsight, `Expected past-month biggest category insight, got: ${JSON.stringify(oct.insights)}`);

    // Part-range monthly average: 4 days into current month hides monthly average; full-year range clamps to earliest tx (Sep 2026).
    const shortRange = report(db, 'production', { from: '2026-12-01', to: '2026-12-04', today: '2026-12-04' });
    assert.equal(shortRange.summary.show_monthly_average, false, '4-day range must not show monthly average');

    const fullYearWithLateData = report(db, 'production', { from: '2026-01-01', to: '2026-12-31', today: '2026-12-23' });
    assert.ok(fullYearWithLateData.summary.months < 5, `Expected ~3.5 months from Sep 10 to Dec 23, got ${fullYearWithLateData.summary.months}`);
    assert.equal(fullYearWithLateData.summary.show_monthly_average, true);

    // CSV metadata reports totals cleanly
    const csvMeta = reportCsvWithMeta(db, 'production', { from: '2026-09-01', to: '2026-12-31' });
    assert.equal(csvMeta.total, 6);
    assert.equal(csvMeta.exported, 6);
    assert.equal(csvMeta.truncated, false);

    // Loan overpayment error formats remaining balance as currency ($1,500.00)
    const loan = addManualEntry(db, {
      type: 'loan',
      date: '2026-11-01',
      amount: 1500,
      counterparty: 'Jordan',
      description: 'Car tires',
      notes: 'Pay back after tax refund',
    });
    assert.throws(
      () => addRepayment(db, loan.id, { date: '2026-12-01', amount: 2000 }),
      /\$1,500\.00 still owed/
    );

    // HTTP checks: GET /api/session returns 200 without webLogin, and GET /api/report.csv includes truncation headers.
    const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
    const { server, base } = await startServer(app);
    try {
      const sessRes = await fetch(`${base}/api/session`);
      assert.equal(sessRes.status, 200);
      assert.deepEqual(await sessRes.json(), { remote: false, signedIn: false, authEnabled: false });

      const csvRes = await fetch(`${base}/api/report.csv?from=2026-09-01&to=2026-12-31`);
      assert.equal(csvRes.status, 200);
      assert.equal(csvRes.headers.get('x-total-rows'), '6');
      assert.equal(csvRes.headers.get('x-exported-rows'), '6');
      assert.equal(csvRes.headers.get('x-truncated'), 'false');
    } finally {
      server.close();
    }

    // Docs wording check
    const doc = fs.readFileSync(path.join(process.cwd(), 'docs/DASHBOARD.md'), 'utf8');
    assert.ok(!doc.includes('saved on the Mac'), 'docs/DASHBOARD.md must not say saved on the Mac');
    assert.ok(doc.includes('saved by the server'));
    assert.ok(doc.includes('**Accounts & groups.**'));
  } finally {
    db.close();
  }
});

test('Issue #36 browser: month clamping, as-of-today label, chart ticks & full-dollar bars, Customize titles, Reports tiles, Accounts empty state, Loans & Import UX', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const { db } = seedWordingDb();
  const manualAcct = addFileAccount(db, { institution: 'Pine Credit Union', name: 'Rainy Day', kind: 'savings', balance: 2345.67 });
  setFileAccountBalance(db, manualAcct.id, 2345.67);
  addManualEntry(db, {
    type: 'loan',
    date: '2026-11-01',
    amount: 1500,
    counterparty: 'Jordan',
    description: 'Car tires',
    notes: 'Repay after bonus',
  });

  const app = createApp({ db, plaid: createFakePlaid({ env: 'production', enabled: false }) });
  const { server, base } = await startServer(app);
  let cdp = null;
  t.after(async () => {
    await cdp?.close();
    server.close();
    server.closeAllConnections?.();
    db.close();
  });
  cdp = await createCdpClient(chromePath, { signal: t.signal });
  const goto = async (url) => {
    await cdp.send('Page.navigate', { url });
  };

  {
    // 1. Invalid month and future month clamp cleanly to current month (no "Invalid Date").
    await goto(`${base}/#/overview?month=banana`);
    await cdp.waitFor(`document.getElementById('ov-month')?.textContent?.trim()?.length > 4`);
    const badMonthCheck = await cdp.evalJs(`(() => ({
      heading: document.getElementById('ov-month').textContent.trim(),
      nextDisabled: document.getElementById('ov-next').disabled,
      hash: location.hash,
    }))()`);
    assert.notEqual(badMonthCheck.heading, 'Invalid Date');
    assert.equal(badMonthCheck.nextDisabled, true);

    await goto(`${base}/#/overview?month=2099-05`);
    await cdp.waitFor(`document.getElementById('ov-next')?.disabled === true`);
    const futureMonthCheck = await cdp.evalJs(`document.getElementById('ov-month').textContent.trim()`);
    assert.ok(!futureMonthCheck.includes('2099'), `Future month should be clamped, got: ${futureMonthCheck}`);

    // 2. Unchanged delta ($500 vs $500 in Dec vs Nov) renders neutral "Unchanged", NOT green "↓ 0%".
    const decCheck = await cdp.evalJs(`(() => {
      const delta = document.querySelector('#ov-tiles .delta');
      return { text: delta?.textContent?.trim() || '', cls: delta?.className || '' };
    })()`);
    if (decCheck.text) {
      assert.ok(!decCheck.text.includes('↓ 0%'), `Must not show down 0%: ${decCheck.text}`);
      assert.ok(!decCheck.cls.includes('good') || decCheck.text !== 'Unchanged', 'Unchanged delta must not be green');
    }

    // 3. Past month (2026-10): Net worth shows "as of today", chart ticks are exact ($1k..$5k, no $1.3k), hbars show full dollars ($1,850, not $1.9k).
    await goto(`${base}/#/overview?month=2026-10`);
    await cdp.waitFor(`document.getElementById('ov-month')?.textContent?.includes('October 2026') && document.querySelectorAll('#ov-categories .hbar').length >= 2`);
    const octUi = await cdp.evalJs(`(() => ({
      balanceLabel: document.querySelector('#ov-balance .balance-label')?.textContent?.trim(),
      axisTicks: [...document.querySelectorAll('#ov-trend text.axis')].map(el => el.textContent.trim()).filter(t => t.startsWith('$')),
      hbarVals: [...document.querySelectorAll('#ov-categories .hbar strong')].map(el => el.textContent.trim()),
      insightTexts: [...document.querySelectorAll('#ov-insights .insight')].map(el => el.textContent.trim()),
    }))()`);
    assert.ok(octUi.balanceLabel.includes('as of today'), `Expected as of today on past month balance label: ${octUi.balanceLabel}`);
    assert.ok(!octUi.axisTicks.includes('$1.3k') && !octUi.axisTicks.includes('$3.8k'), `Axis ticks must not misround: ${JSON.stringify(octUi.axisTicks)}`);
    assert.ok(octUi.hbarVals.includes('$1,850'), `Category bar should use full dollars ($1,850), got: ${JSON.stringify(octUi.hbarVals)}`);

    // 4. Customize mode hides duplicate inner panel headings.
    await cdp.evalJs(`document.getElementById('ov-edit').click()`);
    await cdp.waitFor(`document.getElementById('ov-grid').classList.contains('editing')`);
    const dupHeadings = await cdp.evalJs(`(() => {
      const visibleInnerH2 = [...document.querySelectorAll('#ov-grid.editing .widget > h2, #ov-grid.editing .widget > .section-head h2')]
        .filter(h => getComputedStyle(h).display !== 'none');
      return visibleInnerH2.length;
    })()`);
    assert.equal(dupHeadings, 0, 'Customize mode must not display duplicate inner h2 headings');
    await cdp.evalJs(`document.getElementById('ov-done').click()`);

    // 5. Empty month (2025-01): empty heads-up is block (not 20px column) and empty bar chart shows only one "$0" tick.
    await goto(`${base}/#/overview?month=2025-01`);
    await cdp.waitFor(`document.querySelector('#ov-recent .empty')?.textContent?.includes('January 2025')`);
    const emptyUi = await cdp.evalJs(`(() => {
      const emptyInsight = document.querySelector('#ov-insights .insight.empty');
      return {
        zeroTicks: [...document.querySelectorAll('#ov-trend text.axis')].map(el => el.textContent.trim()).filter(t => t === '$0').length,
        recentEmpty: document.querySelector('#ov-recent .empty')?.textContent?.trim() || '',
        emptyInsightDisplay: emptyInsight ? getComputedStyle(emptyInsight).display : null,
      };
    })()`);
    assert.equal(emptyUi.zeroTicks, 1, `Empty bar chart must show one $0 tick, not 5 (got ${emptyUi.zeroTicks})`);
    assert.ok(emptyUi.recentEmpty.includes('January 2025'), `Empty tx row should name month: ${emptyUi.recentEmpty}`);
    if (emptyUi.emptyInsightDisplay != null) {
      assert.equal(emptyUi.emptyInsightDisplay, 'block', 'Empty heads-up must render as block so text does not wrap one word per line');
    }

    // 6. Reports with Show=Spending hides Income and Left over tiles; Jump palette hides "Sync now" when Plaid is disabled.
    await goto(`${base}/#/reports?range=last_12m&type=spending`);
    await cdp.waitFor(`document.querySelectorAll('#rp-tiles .stat').length > 0`);
    const rpLabels = await cdp.evalJs(`[...document.querySelectorAll('#rp-tiles .stat > span')].map(el => el.textContent.trim())`);
    assert.ok(!rpLabels.includes('Income'), `Spending-only report must hide Income tile, got: ${JSON.stringify(rpLabels)}`);
    assert.ok(!rpLabels.includes('Left over'), `Spending-only report must hide Left over tile, got: ${JSON.stringify(rpLabels)}`);

    await cdp.evalJs(`document.querySelector('[data-open-palette]').click()`);
    await cdp.waitFor(`document.getElementById('palette').open === true`);
    await cdp.evalJs(`(() => { const q = document.getElementById('palette-q'); q.value = 'sync'; q.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const hasSyncAction = await cdp.evalJs(`[...document.querySelectorAll('#palette-list li')].some(li => li.textContent.includes('Sync now'))`);
    assert.equal(hasSyncAction, false, 'Jump palette must omit Sync now when Plaid is disabled');
    await cdp.evalJs(`document.getElementById('palette').close()`);

    // 7. Accounts & groups heading says "Accounts & groups".
    await goto(`${base}/#/cards`);
    await cdp.waitFor(`document.querySelector('.view[data-view="cards"]')?.hidden === false`);
    const cardsTitle = await cdp.evalJs(`document.querySelector('.view[data-view="cards"] h1').textContent.trim()`);
    assert.equal(cardsTitle, 'Accounts & groups');

    // 8. Loans: note is displayed; refused repayment keeps dialog open with formatted $1,500.00 error & preserves typed amount; placeholder equals remaining balance.
    await goto(`${base}/#/loans`);
    await cdp.waitFor(`document.querySelector('#manual-entries button[data-focus-key]') != null`);
    const noteVisible = await cdp.evalJs(`document.getElementById('manual-entries').textContent.includes('Repay after bonus')`);
    assert.equal(noteVisible, true, 'Loan notes must be displayed in the entries table');

    await cdp.evalJs(`document.querySelector('#manual-entries button[data-focus-key]').click()`);
    await cdp.waitFor(`document.getElementById('ask').open === true`);
    const placeholder = await cdp.evalJs(`document.querySelector('#ask-fields input[name="amount"]').placeholder`);
    assert.equal(placeholder, '1500.00', 'Repayment placeholder should match remaining balance');
    await cdp.evalJs(`(() => {
      const inp = document.querySelector('#ask-fields input[name="amount"]');
      inp.value = '2500';
      document.getElementById('ask-ok').click();
    })()`);
    await cdp.waitFor(`document.getElementById('ask-error').hidden === false`);
    const refusedState = await cdp.evalJs(`(() => ({
      open: document.getElementById('ask').open,
      error: document.getElementById('ask-error').textContent.trim(),
      valueKept: document.querySelector('#ask-fields input[name="amount"]').value,
    }))()`);
    assert.equal(refusedState.open, true, 'Refused repayment must keep dialog open');
    assert.match(refusedState.error, /\$1,500\.00/, `Error must format amount as currency: ${refusedState.error}`);
    assert.equal(refusedState.valueKept, '2500', 'Typed repayment amount must be preserved');
    await cdp.evalJs(`document.getElementById('ask-cancel').click()`);

    // 9. Unusual loan (amount > $1M, future date 2030) prompts "Are you sure?".
    await cdp.evalJs(`(() => {
      document.getElementById('me-form-wrap').open = true;
      const f = document.getElementById('me-form');
      f.counterparty.value = 'Test Person';
      f.description.value = 'Huge future test';
      f.amount.value = '999999999';
      f.date.value = '2030-05-01';
      f.requestSubmit();
    })()`);
    await cdp.waitFor(`document.getElementById('ask').open === true && document.getElementById('ask-title').textContent === 'Are you sure?'`);
    await cdp.evalJs(`document.getElementById('ask-cancel').click()`);

    // 10. Import: "Set balance" prefills current balance ($2,345.67 -> 2345.67).
    await goto(`${base}/#/import`);
    await cdp.waitFor(`document.querySelector('#im-accounts button[data-focus-key^="balance-"]') != null`);
    await cdp.evalJs(`document.querySelector('#im-accounts button[data-focus-key^="balance-"]').click()`);
    await cdp.waitFor(`document.getElementById('ask').open === true`);
    const prefilled = await cdp.evalJs(`document.querySelector('#ask-fields input[name="balance"]').value`);
    assert.equal(prefilled, '2345.67', 'Set balance dialog must prefill current balance');
    await cdp.evalJs(`document.getElementById('ask-cancel').click()`);
  }
});

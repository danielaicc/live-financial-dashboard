import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { balanceHistoryDetailed } from '../src/services/dashboard.js';
import { overview } from '../src/services/reports.js';
import { syncConnection } from '../src/services/sync.js';
import { addFileAccount } from '../src/services/accounts.js';
import { createFakePlaid, txn } from './fake-plaid.js';
import { createCdpClient, requireChrome } from './cdp-helper.js';

function startServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

function insertTx(db, { accountId, id, date, amountCents, desc = 'Purchase', merchant = 'Merchant', primary = 'FOOD_AND_DRINK', pending = 0 }) {
  db.prepare(
    `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary, pending)
     VALUES (?, 'csv', ?, ?, ?, ?, ?, ?, ?)`
  ).run(accountId, id, date, amountCents, desc, merchant, primary, pending);
}

test('balanceHistoryDetailed reconstructs full historical timeline backward from posted transactions for assets and liabilities', () => {
  const db = openDatabase(':memory:');
  try {
    // Checking linked on 2026-12-21 with snapshot $1,300, but posted txns going back to 2025-01-15:
    //   2025-01-15: +$1,000 deposit  -> EOD $1,000
    //   2025-06-01: -$200 spend      -> EOD $800
    //   2026-12-21: +$500 deposit    -> EOD $1,300 (anchor snapshot)
    //   2026-12-25: -$100 pending    -> MUST NOT alter reconstructed history
    const chk = addFileAccount(db, { name: 'Main Checking', kind: 'checking', balance: 1300 }, { today: '2026-12-21' });
    insertTx(db, { accountId: chk, id: 'chk-1', date: '2025-01-15', amountCents: 100000, desc: 'Paycheck', primary: 'INCOME' });
    insertTx(db, { accountId: chk, id: 'chk-2', date: '2025-06-01', amountCents: -20000, desc: 'Groceries', primary: 'FOOD_AND_DRINK' });
    insertTx(db, { accountId: chk, id: 'chk-3', date: '2026-12-21', amountCents: 50000, desc: 'Bonus', primary: 'INCOME' });
    insertTx(db, { accountId: chk, id: 'chk-pend', date: '2025-03-01', amountCents: -10000, desc: 'Pending hold', pending: 1 });

    // Credit card linked on 2026-12-21 with snapshot $1,580 owed, posted txns going back to 2025-01-10:
    //   2025-01-10: -$2,000 purchase -> EOD $2,000 owed
    //   2026-12-21: -$80 purchase + +$500 payment (net +$420) -> EOD $1,580 owed (anchor snapshot)
    const card = addFileAccount(db, { name: 'Everyday Card', kind: 'credit_card', balance: 1580, credit_limit: 5000 }, { today: '2026-12-21' });
    insertTx(db, { accountId: card, id: 'cc-1', date: '2025-01-10', amountCents: -200000, desc: 'Laptop', primary: 'GENERAL_MERCHANDISE' });
    insertTx(db, { accountId: card, id: 'cc-2', date: '2026-12-21', amountCents: -8000, desc: 'Dinner', primary: 'FOOD_AND_DRINK' });
    insertTx(db, { accountId: card, id: 'cc-3', date: '2026-12-21', amountCents: 50000, desc: 'Payment', primary: 'TRANSFER_IN' });

    // Investment account linked on 2026-11-01 ($10,000) with an earlier tx — MUST NOT reconstruct investments from txns.
    const inv = addFileAccount(db, { name: 'Index Brokerage', kind: 'investment', balance: 10000 }, { today: '2026-11-01' });
    insertTx(db, { accountId: inv, id: 'inv-1', date: '2025-02-01', amountCents: 500000, desc: 'Deposit', primary: 'TRANSFER_IN' });

    const allHist = balanceHistoryDetailed(db, 'production', { days: 'all', today: '2026-12-27' });
    assert.equal(allHist.starts_on, '2025-01-10', 'Timeline should start at earliest reconstructed transaction');
    assert.equal(allHist.first_snapshot_on, '2026-11-01');
    assert.equal(allHist.has_reconstructed_history, true);
    assert.equal(allHist.reconstructed_before, '2026-12-21');
    assert.equal(allHist.points.at(-1).net_worth_cents, allHist.current_net_worth_cents);

    const byDate = new Map(allHist.points.map((p) => [p.date, p]));
    // Single-account checking checks: exact backward math, pending excluded.
    const chkHist = balanceHistoryDetailed(db, 'production', { days: 'all', accountId: chk, today: '2026-12-27' });
    const chkByDate = new Map(chkHist.points.map((p) => [p.date, p]));
    assert.equal(chkHist.starts_on, '2025-01-15');
    assert.equal(chkByDate.get('2025-01-15').cash_cents, 100000, 'Jan 15 EOD should be $1,000');
    assert.equal(chkByDate.get('2025-03-01').cash_cents, 100000, 'Pending tx on Mar 1 must be ignored');
    assert.equal(chkByDate.get('2025-06-01').cash_cents, 80000, 'Jun 1 EOD after -$200 should be $800');
    assert.equal(chkByDate.get('2026-12-20').cash_cents, 80000, 'Day before snapshot should still be $800');
    assert.equal(chkByDate.get('2026-12-21').cash_cents, 130000, 'Snapshot anchor day should be $1,300');
    assert.equal(chkHist.accounts[0].is_reconstructed, true);
    assert.equal(chkHist.accounts[0].history_starts_on, '2025-01-15');

    // Single-account credit card checks: liability sign inversion exact.
    const cardHist = balanceHistoryDetailed(db, 'production', { days: 'all', accountId: card, today: '2026-12-27' });
    const cardByDate = new Map(cardHist.points.map((p) => [p.date, p]));
    assert.equal(cardHist.starts_on, '2025-01-10');
    assert.equal(cardByDate.get('2025-01-10').credit_cards_cents, 200000, 'Jan 10 owed should be $2,000');
    assert.equal(cardByDate.get('2026-12-20').credit_cards_cents, 200000, 'Dec 20 owed should remain $2,000');
    assert.equal(cardByDate.get('2026-12-21').credit_cards_cents, 158000, 'Dec 21 anchor owed should be $1,580');

    // Investment account stays snapshot-driven (starts 2026-11-01, NOT 2025-02-01).
    const invHist = balanceHistoryDetailed(db, 'production', { days: 'all', accountId: inv, today: '2026-12-27' });
    assert.equal(invHist.starts_on, '2026-11-01');
    assert.equal(invHist.has_reconstructed_history, false);

    // Combined snapshot on 2025-06-01: checking $800 - card $2,000 = -$1,200 (inv not yet in history).
    assert.equal(byDate.get('2025-06-01').net_worth_cents, -120000);
    // Combined on 2026-12-27: checking $1,300 + inv $10,000 - card $1,580 = $9,720.
    assert.equal(byDate.get('2026-12-27').net_worth_cents, 972000);
  } finally {
    db.close();
  }
});

test('syncConnection fullHistory refreshes Plaid, re-pulls from cursor undefined, preserves older local rows, and works via POST /api/sync', async () => {
  const db = openDatabase(':memory:');
  try {
    const connId = db
      .prepare(
        `INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, sync_cursor)
         VALUES ('plaid', 'sandbox', 'item-hist', 'tok-hist', 'History Bank', 'cursor-old')`
      )
      .run().lastInsertRowid;

    const plaid = createFakePlaid({ env: 'sandbox' });
    plaid.pages.set(null, {
      added: [
        txn('tx-2025', { date: '2025-02-14', amount: 42.0, name: 'Old Coffee' }),
        txn('tx-2026', { date: '2026-12-20', amount: 18.5, name: 'Recent Lunch' }),
      ],
      removed: [{ transaction_id: 'tx-keep-me' }],
      nextCursor: 'cursor-fresh',
      hasMore: false,
      updateStatus: 'HISTORICAL_UPDATE_COMPLETE',
    });

    // Seed an existing transaction that must NOT be wiped during a fullHistory backfill.
    const res1 = await syncConnection(db, plaid, connId, { fullHistory: true });
    assert.equal(res1.ok, true);
    assert.equal(res1.fullHistory, true);
    assert.equal(res1.refreshed, true);
    assert.equal(res1.historyComplete, true);
    assert.equal(res1.added, 2);
    assert.ok(plaid.calls.some(([fn]) => fn === 'refreshTransactions'), 'fullHistory must call refreshTransactions');
    assert.ok(plaid.calls.some(([fn, cur]) => fn === 'syncTransactions' && cur === null), 'fullHistory must re-page from null cursor');

    const acctId = db.prepare('SELECT id FROM accounts WHERE connection_id = ?').pluck().get(connId);
    db.prepare(
      `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, pending)
       VALUES (?, 'plaid', 'tx-keep-me', '2024-06-01', -2500, 'Older Retained Tx', 0)`
    ).run(acctId);

    // Even when refreshTransactions rejects, fullHistory still completes the cursor-less sync and preserves older rows.
    plaid.errors.refreshTransactions = [new Error('PRODUCTS_NOT_SUPPORTED')];
    const app = createApp({ db, plaid });
    const { server, base } = await startServer(app);
    try {
      const badRes = await fetch(`${base}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId: 'nope' }),
      });
      assert.equal(badRes.status, 400);

      const okRes = await fetch(`${base}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullHistory: true, connectionId: connId }),
      });
      assert.equal(okRes.status, 200);
      const body = await okRes.json();
      assert.equal(body.results.length, 1);
      assert.equal(body.results[0].ok, true);
      assert.equal(body.results[0].refreshed, false);
      assert.equal(body.results[0].removed, 0);

      const retained = db
        .prepare(`SELECT COUNT(*) FROM transactions WHERE provider_transaction_id = 'tx-keep-me'`)
        .pluck()
        .get();
      assert.equal(retained, 1, 'fullHistory backfill must not delete older retained transactions');
    } finally {
      server.close();
    }
  } finally {
    db.close();
  }
});

test('overview() stays populated with rolling 30d cash flow, latest transactions, and all accounts even on day 1 of a month', () => {
  const db = openDatabase(':memory:');
  try {
    const chk = addFileAccount(db, { name: 'Checking', kind: 'checking', balance: 4500 }, { today: '2026-12-01' });
    const card = addFileAccount(db, { name: 'Rewards Card', kind: 'credit_card', balance: 600, credit_limit: 4000 }, { today: '2026-12-01' });
    // Transactions are all in late November; today is Dec 1 (0 transactions in December!).
    insertTx(db, { accountId: chk, id: 'nov-pay', date: '2026-11-28', amountCents: 320000, desc: 'Payroll', primary: 'INCOME' });
    insertTx(db, { accountId: card, id: 'nov-groc', date: '2026-11-29', amountCents: -14500, desc: 'Whole Foods', merchant: 'Whole Foods', primary: 'FOOD_AND_DRINK' });
    insertTx(db, { accountId: card, id: 'oct-old', date: '2025-03-10', amountCents: -5000, desc: 'Hardware', merchant: 'Ace Hardware', primary: 'HOME_IMPROVEMENT' });

    const ov = overview(db, 'production', { today: '2026-12-01' });
    assert.equal(ov.this_month.transaction_count, 0, 'December calendar month itself has 0 txns');
    assert.equal(ov.rolling_30d.spending_cents, 14500, 'Rolling 30d spending still shows late-November spending');
    assert.equal(ov.rolling_30d.income_cents, 320000, 'Rolling 30d income still shows late-November payroll');
    assert.equal(ov.latest_transactions.length, 3, 'latest_transactions is never empty on the 1st of the month');
    assert.equal(ov.accounts.length, 2, 'overview().accounts includes checking + card');
    const cardAcct = ov.accounts.find((a) => a.id === card);
    assert.equal(cardAcct.history_starts_on, '2025-03-10');
    assert.equal(ov.sync_status.earliest_transaction_date, '2025-03-10');
  } finally {
    db.close();
  }
});

test('browser E2E: live Overview homepage, full reconstructed multi-year timeline, account focus, Reports Date Bar & mobile layout', { timeout: 60_000 }, async (t) => {
  const chromePath = requireChrome(t);
  if (!chromePath) return;

  const db = openDatabase(':memory:');
  const chk = addFileAccount(db, { institution: 'Coast Bank', name: 'Main Checking', kind: 'checking', balance: 6400 }, { today: '2026-12-21' });
  const card = addFileAccount(db, { institution: 'Apex Card', name: 'Sapphire', kind: 'credit_card', balance: 1200, credit_limit: 8000 }, { today: '2026-12-21' });
  const inv = addFileAccount(db, { institution: 'Vanguard', name: 'Brokerage', kind: 'investment', balance: 24000 }, { today: '2026-12-21' });

  // Multi-year posted transaction history back to 2025-02-01 despite accounts only being added on 2026-12-21.
  insertTx(db, { accountId: chk, id: 'b-1', date: '2025-02-01', amountCents: 300000, desc: 'Paycheck', merchant: 'Employer', primary: 'INCOME' });
  insertTx(db, { accountId: chk, id: 'b-2', date: '2025-08-15', amountCents: 250000, desc: 'Paycheck', merchant: 'Employer', primary: 'INCOME' });
  insertTx(db, { accountId: chk, id: 'b-3', date: '2026-12-10', amountCents: 350000, desc: 'Paycheck', merchant: 'Employer', primary: 'INCOME' });
  insertTx(db, { accountId: card, id: 'b-4', date: '2025-03-05', amountCents: -60000, desc: 'Flight', merchant: 'Delta', primary: 'TRAVEL' });
  insertTx(db, { accountId: card, id: 'b-5', date: '2026-11-28', amountCents: -22000, desc: 'Groceries', merchant: 'Trader Joes', primary: 'FOOD_AND_DRINK' });
  insertTx(db, { accountId: card, id: 'b-6', date: '2026-12-15', amountCents: -18000, desc: 'Dining', merchant: 'Bistro', primary: 'FOOD_AND_DRINK' });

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

  // The details are on the Overview in Advanced view.
  await fetch(`${base}/api/ui-settings/experience-mode`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'advanced' }) });

  // 1. Desktop (1280x900): live Overview shows no month stepper, live Accounts widget, All-time reconstructed timeline, rolling 30d cash flow.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.send('Page.navigate', { url: `${base}/#/overview` });
  await cdp.waitFor(`
    document.getElementById('ov-title')?.textContent?.trim() === 'Overview' &&
    document.querySelectorAll('#ov-accounts .acct-row').length === 3 &&
    document.querySelector('#ov-networth .line-svg') !== null &&
    document.getElementById('nw-meta')?.textContent?.includes('2025')
  `, 15_000);

  const desktopState = await cdp.evalJs(`(() => ({
    title: document.getElementById('ov-title').textContent.trim(),
    hasOldMonthStepper: Boolean(document.getElementById('ov-month') || document.getElementById('ov-prev')),
    liveMeta: document.getElementById('ov-live-meta').textContent.trim(),
    activeRange: document.querySelector('#nw-ranges button.active')?.dataset.days,
    nwMeta: document.getElementById('nw-meta').textContent.trim(),
    nwDelta: document.getElementById('nw-delta').textContent.trim(),
    tileLabels: [...document.querySelectorAll('#ov-tiles .stat > span')].map((s) => s.textContent.trim()),
    accountGroups: [...document.querySelectorAll('#ov-accounts .acct-group-head span')].map((s) => s.textContent.trim()),
    recentRows: document.querySelectorAll('#ov-recent tr').length,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);

  assert.equal(desktopState.title, 'Overview');
  assert.equal(desktopState.hasOldMonthStepper, false, 'Homepage must not show a calendar month stepper');
  assert.ok(desktopState.liveMeta.includes('Live'), `Expected live status subtitle, got: ${desktopState.liveMeta}`);
  assert.equal(desktopState.activeRange, 'all', 'Timeline must default to All history');
  assert.ok(desktopState.nwMeta.includes('Estimated from transactions'), `Timeline should transparently note reconstructed history: ${desktopState.nwMeta}`);
  assert.ok(desktopState.nwDelta.length > 0, 'Timeline should display period change pill');
  assert.ok(desktopState.tileLabels.some((l) => l.includes('30d')), `Expected rolling 30d cash flow tiles: ${JSON.stringify(desktopState.tileLabels)}`);
  assert.deepEqual(desktopState.accountGroups, ['Cash', 'Credit cards', 'Investments']);
  assert.ok(desktopState.recentRows >= 5, 'Recent activity should populate immediately');
  assert.equal(desktopState.overflow, false, 'Desktop Overview must not overflow horizontally');

  // 2. Clicking an account row in Accounts focuses Overview AND switches the timeline chart to that account's full reconstructed history.
  await cdp.evalJs(`document.querySelector('#ov-accounts .acct-row').click()`);
  await cdp.waitFor(`document.getElementById('ac-title').textContent.includes('Main Checking')`);
  await cdp.evalJs(`location.hash = '#/overview?scope=acct:' + new URLSearchParams(location.hash.split('?')[1]).get('id')`);
  await cdp.waitFor(`
    document.getElementById('ov-title')?.textContent?.includes('Main Checking') &&
    document.getElementById('nw-title')?.textContent?.includes('Main Checking timeline')
  `, 10_000);

  // Return to All accounts.
  await cdp.evalJs(`document.querySelector('#ov-chips .chip')?.click()`);
  await cdp.waitFor(`document.getElementById('ov-title')?.textContent?.trim() === 'Overview'`, 10_000);

  // 3. Clicking a 12-month bar jumps directly to that month in Reports with the Reports Date Bar populated.
  await cdp.evalJs(`document.querySelectorAll('#ov-trend .col')[0].dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await cdp.waitFor(`
    !document.querySelector('.view[data-view="reports"]').hidden &&
    (document.getElementById('rp-period-label')?.textContent?.trim()?.length ?? 0) > 4
  `, 10_000);

  const beforeStep = await cdp.evalJs(`document.getElementById('rp-period-label').textContent.trim()`);
  await cdp.evalJs(`document.getElementById('rp-prev').click()`);
  await cdp.waitFor(`document.getElementById('rp-period-label').textContent.trim() !== ${JSON.stringify(beforeStep)}`, 10_000);

  // Quick range pill "All time" disables period arrows cleanly.
  await cdp.evalJs(`document.querySelector('#rp-quick-ranges button[data-range="all"]').click()`);
  await cdp.waitFor(`document.getElementById('rp-period-label').textContent.trim() === 'All time' && document.getElementById('rp-prev').disabled === true`, 10_000);

  // 4. Phone (390x844 and 320x844): zero horizontal overflow on live Overview & Reports Date Bar.
  for (const w of [390, 320]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp.send('Page.navigate', { url: `${base}/#/overview` });
    await cdp.waitFor(`document.querySelectorAll('#ov-accounts .acct-row').length === 3`, 10_000);
    const ovOverflow = await cdp.evalJs(`document.documentElement.scrollWidth > window.innerWidth`);
    assert.equal(ovOverflow, false, `Live Overview must not overflow at ${w}px`);
  }

  assert.deepEqual(cdp.getConsoleErrors(), [], `Expected zero browser console errors, got: ${JSON.stringify(cdp.getConsoleErrors())}`);
});

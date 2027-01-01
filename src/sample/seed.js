// Made-up data for the live demo and the README screenshots. Every bank,
// merchant, person and number here is invented.
import { addPeople, setAccountOwner } from '../services/people.js';
import { addManualEntry, addRepayment } from '../services/manualEntries.js';
import { saveGroup, setNickname } from '../services/accountSettings.js';
import { addCreditFactors, addCreditScore } from '../services/creditProfile.js';
import { addScheduledPayment } from '../services/upcoming.js';
import { allowSuggestions, suggestChanges } from '../services/suggestions.js';
import { saveBudget } from '../services/budget.js';
import { CUSHION_SETTINGS_KEY, addGoal, updateGoal } from '../services/goals.js';
import { setUiSetting } from '../services/uiSettings.js';
import { addPropertyValuation, createProperty } from '../services/properties.js';

/** Fills an empty, migrated database with about 14 months of invented activity ending today. */
export function seedDemo(db, { today: TODAY = new Date(), environment = 'production' } = {}) {
  let seed = 42; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const iso = (d) => d.toISOString().slice(0, 10);
  const conn = (name) => db.prepare(`INSERT INTO connections (provider, environment, provider_item_id, access_token, institution_name, status, last_synced_at, liabilities_status, liabilities_updated_at) VALUES ('plaid',?,?,?,?,'active',datetime('now'),'ok',datetime('now'))`).run(environment, 'demo-' + name, 'demo', name).lastInsertRowid;
  const acct = (c, name, mask, type, subtype, kind, bal, limit) => {
    const id = db.prepare(`INSERT INTO accounts (connection_id, provider_account_id, name, mask, type, subtype, kind) VALUES (?,?,?,?,?,?,?)`).run(c, 'demo-' + mask, name, mask, type, subtype, kind).lastInsertRowid;
    db.prepare(`INSERT INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, credit_limit_cents) VALUES (?,?,?,?,?)`).run(id, iso(TODAY), bal, limit ? limit - bal : bal, limit ?? null);
    return Number(id);
  };
  const north = conn('Northwind Bank'), summit = conn('Summit Credit Union'), harbor = conn('Harbor Card Services');
  const checking = acct(north, 'Everyday Checking', '4821', 'depository', 'checking', 'asset', 642318);
  const savings = acct(north, 'High-Yield Savings', '9034', 'depository', 'savings', 'asset', 1875000);
  const retirement = acct(summit, '401(k) Retirement', '7712', 'investment', '401k', 'asset', 4285000);
  db.prepare(`UPDATE connections SET investments_status = 'ok' WHERE id = ?`).run(summit);
  const holding = db.prepare(`INSERT INTO holdings (account_id, holding_key, source, name, bank_type, shares, price, value_cents, cost_cents, as_of_date) VALUES (?,?,'plaid',?,?,?,?,?,?,?)`);
  const fundFee = db.prepare('INSERT INTO security_details (holding_key, fee_percent) VALUES (?, ?)');
  // Adds up to the balance above.
  for (const [name, type, dollars, paid, price, fee] of [
    ['Cedar Target Retirement 2050 Fund', 'mutual fund', 16283, 12940, 48.2, 0.12],
    ['Cedar US Stock Index Fund', 'mutual fund', 12855, 8910.4, 131.45, 0.03],
    ['Cedar International Stock Index Fund', 'mutual fund', 5142, 4675.25, 33.9, 0.07],
    ['Brightworks Inc', 'equity', 4713.5, 3150, 62.84, null],
    ['Cedar Bond Index Fund', 'mutual fund', 3856.5, 3990.8, 9.71, 0.04],
  ]) {
    holding.run(retirement, name.toLowerCase(), name, type, Math.round((dollars / price) * 1000) / 1000, price, Math.round(dollars * 100), Math.round(paid * 100), iso(TODAY));
    if (fee != null) fundFee.run(name.toLowerCase(), fee);
  }
  const mortgage = acct(summit, 'Home Mortgage', '3308', 'loan', 'mortgage', 'liability', 31840000);
  const travel = acct(harbor, 'Voyager Rewards Visa', '1177', 'credit', 'credit card', 'liability', 184265, 800000);
  const cashback = acct(summit, 'Cash Back Mastercard', '5560', 'credit', 'credit card', 'liability', 312940, 450000);
  const card = (id, apr, stmt, min, dueIn, intr) => db.prepare(`INSERT INTO credit_card_details (account_id, purchase_apr, aprs_json, last_statement_balance_cents, last_statement_issue_date, minimum_payment_cents, next_payment_due_date, last_payment_amount_cents, last_payment_date, is_overdue, statement_interest_cents) VALUES (?,?,?,?,?,?,?,?,?,0,?)`)
    .run(id, apr, JSON.stringify([{ type: 'purchase_apr', percent: apr }]), stmt, iso(new Date(TODAY - 12 * 864e5)), min, iso(new Date(+TODAY + dueIn * 864e5)), 60000, iso(new Date(TODAY - 20 * 864e5)), intr);
  card(travel, 21.24, 171020, 4000, 13, 0); card(cashback, 26.99, 298410, 9500, 4, 6712);
  const carLoan = acct(harbor, 'Car Loan', '6204', 'loan', 'auto', 'liability', 1420000);
  const loanDetails = db.prepare(`INSERT INTO loan_details (account_id, bank_rate_percent, bank_rate_type, bank_payment_cents, bank_original_cents, bank_term_months, bank_updated_at) VALUES (?,?,'fixed',?,?,?,datetime('now'))`);
  loanDetails.run(mortgage, 5.875, 246500, 33500000, 360); loanDetails.run(carLoan, 6.9, 38900, null, null);
  setNickname(db, travel, 'Travel card'); setNickname(db, cashback, 'Cash back card');
  saveGroup(db, { name: 'Household', accountIds: [checking, cashback] });

  const todayIso = iso(TODAY);
  const home = createProperty(db, {
    name: 'Maple Ridge Home',
    address_line1: '742 Maple Ridge Dr',
    city: 'Austin',
    state: 'TX',
    postal_code: '78704',
    property_type: 'single_family',
    beds: 3,
    baths: 2.5,
    sqft: 2140,
    year_built: 2015,
    purchase_price_cents: 41000000,
    purchase_date: iso(new Date(Date.UTC(TODAY.getUTCFullYear() - 4, TODAY.getUTCMonth(), 15))),
    linked_mortgage_account_id: mortgage,
    estimate_strategy: 'blended_median',
  }, { environment, today: todayIso });

  addPropertyValuation(db, home.id, {
    source: 'rentcast',
    value_cents: 48600000,
    low_cents: 46200000,
    high_cents: 51100000,
    as_of_date: iso(new Date(+TODAY - 12 * 864e5)),
    comps: [
      { address: '718 Maple Ridge Dr', price_cents: 47900000, beds: 3, baths: 2, sqft: 2080, distance_miles: 0.21, correlation: 0.97, listed_date: iso(new Date(+TODAY - 75 * 864e5)), removed_date: iso(new Date(+TODAY - 52 * 864e5)) },
      { address: '805 Cedar Park Way', price_cents: 49500000, beds: 3, baths: 2.5, sqft: 2210, distance_miles: 0.44, correlation: 0.95, listed_date: iso(new Date(+TODAY - 92 * 864e5)), removed_date: iso(new Date(+TODAY - 66 * 864e5)) },
    ],
    notes: 'Automated valuation estimate (sample data)',
  }, { environment, today: todayIso });
  addPropertyValuation(db, home.id, {
    source: 'zillow',
    value_cents: 49200000,
    low_cents: 47100000,
    high_cents: 51500000,
    as_of_date: iso(new Date(+TODAY - 24 * 864e5)),
    notes: 'Reference Zestimate',
  }, { environment, today: todayIso });
  addPropertyValuation(db, home.id, {
    source: 'appraisal',
    value_cents: 48000000,
    as_of_date: iso(new Date(+TODAY - 90 * 864e5)),
    notes: 'Refinance desk appraisal',
  }, { environment, today: todayIso });

  const [alex, sam] = addPeople(db, ['Alex', 'Sam']);
  for (const id of [retirement, travel]) setAccountOwner(db, id, alex.id);
  for (const id of [cashback, carLoan]) setAccountOwner(db, id, sam.id);
  for (const id of [checking, savings, mortgage, home.id]) setAccountOwner(db, id, 'shared');

  // 14 months of historical balance snapshots for Net Worth over time.
  const upsertSnap = db.prepare(
    `INSERT OR IGNORE INTO balance_snapshots (account_id, as_of_date, current_cents, available_cents, credit_limit_cents) VALUES (?,?,?,?,?)`
  );
  for (let back = 13; back >= 1; back--) {
    const dt = iso(new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - back, 15)));
    const homeVal = 46800000 + (13 - back) * 140000;
    const mortVal = 31840000 + back * 62000;
    const saveVal = Math.max(900000, 1875000 - back * 45000);
    const chkVal = Math.max(250000, 642318 + Math.round(Math.sin(back * 1.3) * 95000));
    const retVal = Math.max(2800000, 4285000 - back * 82000 + Math.round(Math.cos(back) * 65000));
    const travVal = Math.max(60000, 184265 + Math.round(Math.sin(back * 0.9) * 55000));
    const cashVal = Math.max(120000, 312940 + Math.round(Math.cos(back * 0.7) * 40000));
    upsertSnap.run(checking, dt, chkVal, chkVal, null);
    upsertSnap.run(carLoan, dt, 1420000 + back * 31000, null, null);
    upsertSnap.run(savings, dt, saveVal, saveVal, null);
    upsertSnap.run(home.id, dt, homeVal, null, null);
    upsertSnap.run(mortgage, dt, mortVal, null, null);
    upsertSnap.run(travel, dt, travVal, 800000 - travVal, 800000);
    upsertSnap.run(cashback, dt, cashVal, 450000 - cashVal, 450000);
    // Investment account appears 10 months ago to demonstrate new-account event annotations.
    if (back <= 10) upsertSnap.run(retirement, dt, retVal, retVal, null);
  }

  let n = 0;
  const tx = (a, date, dollars, desc, merchant, primary, detailed) => db.prepare(`INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, description, merchant_name, category_primary, category_detailed, pending) VALUES (?,'plaid',?,?,?,?,?,?,?,0)`)
    .run(a, 'demo-' + n++, date, Math.round(dollars * 100), desc, merchant, primary, detailed);
  const M = {
    groceries: [['Greenleaf Market', 45, 140], ['Corner Grocery', 20, 80], ['Harvest Co-op', 30, 110]],
    dining: [['Blue Door Bistro', 28, 85], ['Daily Grind Coffee', 4, 9], ['Noodle House', 14, 38], ['Taqueria Sol', 11, 30]],
    gas: [['City Fuel', 32, 58]],
    shopping: [['Everything Store', 15, 120], ['Oak & Thread', 35, 140], ['Maple Hardware', 20, 160]],
    fun: [['Streamly', 15.99, 15.99], ['Cinema Nine', 18, 42], ['Riverside Climbing', 22, 22]],
  };
  const CAT = { groceries: ['FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES'], dining: ['FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT'], gas: ['TRANSPORTATION', 'TRANSPORTATION_GAS'], shopping: ['GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE'], fun: ['ENTERTAINMENT', 'ENTERTAINMENT_OTHER_ENTERTAINMENT'] };
  const FREQ = { groceries: 7, dining: 9, gas: 3, shopping: 4, fun: 3 };
  for (let back = 13; back >= 0; back--) {
    const first = new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - back, 1));
    const days = back === 0 ? TODAY.getUTCDate() : new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    const d = (day) => iso(new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, days))));
    const have = (day) => day <= days;
    const season = 1 + 0.25 * Math.sin((first.getUTCMonth() + 2) / 12 * 2 * Math.PI) + (first.getUTCMonth() === 11 ? 0.3 : 0);
    if (have(1)) tx(checking, d(1), -1850, 'MAPLE COURT APARTMENTS RENT', 'Maple Court Apartments', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_RENT');
    for (const day of [1, 15]) if (have(day)) tx(checking, d(day), 2840.5, 'BRIGHTWORKS INC PAYROLL', 'Brightworks Inc', 'INCOME', 'INCOME_WAGES');
    if (have(5)) tx(checking, d(5), -(88 + rnd() * 60), 'METRO POWER & LIGHT', 'Metro Power & Light', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_GAS_AND_ELECTRICITY');
    if (have(8)) tx(checking, d(8), -65, 'FIBERLINK INTERNET', 'Fiberlink', 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_INTERNET_AND_CABLE');
    if (have(10)) tx(checking, d(10), -400, 'Online Transfer to Savings', null, 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER'), tx(savings, d(10), 400, 'Online Transfer from Checking', null, 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER');
    if (have(28)) tx(savings, d(28), 58 + rnd() * 8, 'INTEREST PAYMENT', null, 'INCOME', 'INCOME_INTEREST_EARNED');
    if (have(12)) tx(checking, d(12), -112.4, 'SAFEHARBOR AUTO INSURANCE', 'SafeHarbor Insurance', 'GENERAL_SERVICES', 'GENERAL_SERVICES_INSURANCE');
    if (have(19)) tx(travel, d(19), new Date(d(19)) > TODAY - 32 * 864e5 ? -13.99 : -11.99, 'TUNEBOX MUSIC SUBSCRIPTION', 'Tunebox Music', 'ENTERTAINMENT', 'ENTERTAINMENT_MUSIC_AND_AUDIO');
    for (const [key, list] of Object.entries(M)) {
      const count = Math.round(FREQ[key] * season * (days / 30) * (0.8 + rnd() * 0.4));
      for (let i = 0; i < count; i++) {
        const [name, lo, hi] = pick(list);
        const a = key === 'groceries' || key === 'gas' ? cashback : pick([travel, travel, cashback]);
        tx(a, d(1 + Math.floor(rnd() * days)), -(lo + rnd() * (hi - lo)), name.toUpperCase() + ' #' + (100 + Math.floor(rnd() * 800)), name, ...CAT[key]);
      }
    }
    if (back % 5 === 2 && have(18)) tx(travel, d(18), -(380 + rnd() * 300), 'SKYWAY AIRLINES', 'Skyway Airlines', 'TRAVEL', 'TRAVEL_FLIGHTS'), tx(travel, d(20), -(260 + rnd() * 200), 'LAKESIDE INN', 'Lakeside Inn', 'TRAVEL', 'TRAVEL_LODGING');
    if (have(22)) for (const [a, amt] of [[travel, 900 + rnd() * 400], [cashback, 600 + rnd() * 200]]) {
      tx(checking, d(22), -amt, 'CARD AUTOPAY PAYMENT', null, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
      tx(a, d(22), amt, 'PAYMENT THANK YOU', null, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
    }
    if (have(24)) tx(cashback, d(24), -(38 + (13 - back) * 2.3 + rnd() * 6), 'PURCHASE INTEREST CHARGE', null, 'BANK_FEES', 'BANK_FEES_INTEREST_CHARGE');
    if (back === 6 && have(3)) tx(travel, d(3), -95, 'ANNUAL MEMBERSHIP FEE', null, 'BANK_FEES', 'BANK_FEES_OTHER_BANK_FEES');
  }
  // A few the bank could not sort, so the "To check" list has something in it.
  const ago = (days) => iso(new Date(+TODAY - days * 864e5));
  tx(travel, ago(3), -64.2, 'TST* HOLLOW OAK 2210', null, null, null);
  tx(travel, ago(31), -48.75, 'TST* HOLLOW OAK 1987', null, null, null);
  tx(checking, ago(9), -120, 'PINE STREET STUDIO 0093', null, null, null);
  const loan = addManualEntry(db, { type: 'loan', date: iso(new Date(TODAY - 150 * 864e5)), amount: '2400', counterparty: 'Jordan', description: 'Car repair', category: 'TRANSPORTATION' });
  addRepayment(db, loan.id, { amount: '900', date: iso(new Date(TODAY - 40 * 864e5)) });
  addManualEntry(db, { type: 'gift', date: iso(new Date(TODAY - 60 * 864e5)), amount: '500', counterparty: 'Aunt Riley', description: 'Birthday gift', category: 'TRANSFER_IN' });

  addScheduledPayment(db, { name: 'Car registration', amount: '145', frequency: 'yearly', first_date: iso(new Date(+TODAY + 9 * 864e5)) });

  // A budget set four months ago, so earlier months have a result too.
  const budgetFrom = iso(new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - 4, 1)));
  saveBudget(db, [['RENT_AND_UTILITIES', 2100], ['FOOD_AND_DRINK', 1000], ['GENERAL_MERCHANDISE', 450], ['TRANSPORTATION', 200], ['GENERAL_SERVICES', 125], ['ENTERTAINMENT', 110]]
    .map(([category, amount]) => ({ category, amount })), { today: budgetFrom });

  setUiSetting(db, CUSHION_SETTINGS_KEY, { target_months: 6 });
  // Two goals: one with a date that is going well, one without.
  const daysFromNow = (days) => iso(new Date(+TODAY + days * 864e5));
  const trip = addGoal(db, environment, { name: 'Summer trip', target: '3600', date: daysFromNow(190), saved: '600' }, { today: daysFromNow(-120) });
  updateGoal(db, environment, trip, { add: '1250' }, { today: todayIso });
  addGoal(db, environment, { name: 'New laptop', target: '1400', saved: '350' }, { today: daysFromNow(-60) });

  // Invented credit score history (9 months) and 2 report-factor snapshots.
  const expSeries = [712, 718, 716, 725, 731, 736, 740, 744, 748];
  const tuSeries = [704, 709, 714, 719, 722, 727, 730, 733, 736];
  const eqSeries = [710, 715, 724, 732, 739];
  const monthDate = (monthsAgo, day) => {
    const dt = new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - monthsAgo, day));
    return iso(dt > TODAY ? TODAY : dt);
  };
  expSeries.forEach((score, i) => {
    addCreditScore(db, {
      as_of_date: monthDate(expSeries.length - 1 - i, 14),
      score,
      bureau: 'experian',
      model: 'fico_8',
      source: 'Experian',
      notes: i === expSeries.length - 1 ? 'After paying down travel card balance' : null,
    });
  });
  tuSeries.forEach((score, i) => {
    addCreditScore(db, {
      as_of_date: monthDate(tuSeries.length - 1 - i, 18),
      score,
      bureau: 'transunion',
      model: 'vantagescore_3',
      source: 'CreditWise',
    });
  });
  eqSeries.forEach((score, i) => {
    addCreditScore(db, {
      as_of_date: monthDate((eqSeries.length - 1 - i) * 2, 10),
      score,
      bureau: 'equifax',
      model: 'vantagescore_3',
      source: 'Annual report check',
    });
  });
  addCreditFactors(db, {
    as_of_date: monthDate(3, 12),
    bureau: 'experian',
    on_time_payment_pct: 99.4,
    oldest_account_months: 98,
    average_account_months: 51,
    hard_inquiries_2y: 2,
    derogatory_marks: 0,
    notes: 'Quarterly report check',
  });
  addCreditFactors(db, {
    as_of_date: monthDate(0, Math.min(12, TODAY.getUTCDate())),
    bureau: 'transunion',
    on_time_payment_pct: 100,
    oldest_account_months: 101,
    average_account_months: 54,
    hard_inquiries_2y: 1,
    derogatory_marks: 0,
    notes: 'All accounts reported current',
  });
}

/** One change from an AI app, waiting for approval, so visitors can try that. */
export function seedSuggestion(db, { environment = 'production' } = {}) {
  const ids = db.prepare("SELECT id FROM transactions WHERE description LIKE 'TST* HOLLOW OAK%' ORDER BY id").pluck().all();
  allowSuggestions(db, true);
  suggestChanges(db, environment, {
    changes: ids.map((id) => ({ id, category: 'FOOD_AND_DRINK_RESTAURANT', merchant_name: 'Hollow Oak' })),
    app: 'Your AI app',
    reason: 'TST at the start usually means a restaurant that uses Toast to take payments.',
  });
}

/**
 * Investments in full: what each account holds, the mix, gains and fees.
 *
 * Holdings come from the bank (SimpleFIN, or Plaid once turned on), from a
 * file the broker offers, or are typed in. They explain an account's balance
 * and never add to net worth themselves:
 *   - a linked account keeps the bank's balance;
 *   - an account you added yourself has its balance kept in step, as long as
 *     its holdings were all of it. Whatever they don't explain is shown as
 *     "cash or not listed", so the page always adds up to the same total as
 *     the Overview.
 *
 * Nothing fetches prices: every price is shown with the day it is from.
 * Plain SQL: runs on Node, Cloudflare and in the demo.
 */
import { addFileAccount } from './accounts.js';
import { inCurrency, leftOutAccounts, mainCurrency } from './currency.js';
import { OLD_BALANCE_DAYS, recordBalance } from './fileBalances.js';
import { readHoldingsFile } from './holdingsFile.js';
import { localDate } from './localDate.js';
import { accountsDetailed } from './reports.js';
import { FEES_CHECKED, HOLDING_KINDS, cleanSymbol, describeSecurity, holdingKey } from './securities.js';

export class InvestmentError extends Error {}

export const INVESTMENTS_DISCLAIMER =
  'Gains compare the value shown here with what you paid. They leave out dividends, past sales and taxes. Fund fees leave out anything an adviser or plan charges. This is a record, not investment advice.';

const FROM_BANK = new Set(['simplefin', 'plaid']);
const SAME_CENTS = 100; // banks round each holding, so a total can be off by a little
const BIG_COMPANY = 0.1;
const MAX_CENTS = 1e14;

// ---------------------------------------------------------------------------
// Saving what an account holds

/** One row per investment: brokers list cash and margin, or each purchase, apart. */
function merged(rows) {
  const byKey = new Map();
  for (const r of rows) {
    const key = holdingKey(r);
    const old = byKey.get(key);
    const sum = (a, b) => (a == null || b == null ? null : a + b);
    byKey.set(key, old
      ? { ...old, shares: sum(old.shares, r.shares), value_cents: old.value_cents + r.value_cents, cost_cents: sum(old.cost_cents, r.cost_cents), as_of_date: old.as_of_date < r.as_of_date ? old.as_of_date : r.as_of_date }
      : { ...r, holding_key: key });
  }
  return [...byKey.values()];
}

const write = (db, accountId, source, r) =>
  db
    .prepare(
      `INSERT INTO holdings (account_id, holding_key, source, symbol, name, bank_type, shares, price, value_cents, cost_cents, as_of_date)
       VALUES (@accountId, @holding_key, @source, @symbol, @name, @bank_type, @shares, @price, @value_cents, @cost_cents, @as_of_date)
       ON CONFLICT (account_id, holding_key) DO UPDATE SET source = excluded.source, symbol = excluded.symbol, name = excluded.name,
         bank_type = excluded.bank_type, shares = excluded.shares, price = excluded.price, value_cents = excluded.value_cents,
         cost_cents = excluded.cost_cents, as_of_date = excluded.as_of_date, updated_at = datetime('now')`
    )
    .run({
      accountId, source, holding_key: r.holding_key, symbol: r.symbol ?? null, name: r.name, bank_type: r.bank_type ?? null,
      shares: r.shares ?? null, price: r.price ?? null, value_cents: r.value_cents, cost_cents: r.cost_cents ?? null, as_of_date: r.as_of_date,
    });

/**
 * Makes `rows` everything the account holds. An empty list from a bank only
 * clears what that bank sent: some banks never send any, and holdings typed in
 * for them must stay.
 */
export function replaceHoldings(db, accountId, source, rows) {
  const keep = merged(rows);
  if (!keep.length && FROM_BANK.has(source)) {
    db.prepare('DELETE FROM holdings WHERE account_id = ? AND source = ?').run(accountId, source);
    return;
  }
  const keys = new Set(keep.map((r) => r.holding_key));
  const drop = db.prepare('DELETE FROM holdings WHERE id = ?');
  for (const old of db.prepare('SELECT id, holding_key FROM holdings WHERE account_id = ?').all(accountId)) {
    if (!keys.has(old.holding_key)) drop.run(old.id);
  }
  for (const r of keep) write(db, accountId, source, r);
}

const clean = (text, max) => String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cents = (dollars) => (Number.isFinite(dollars) ? Math.round(dollars * 100) : null);

/** Saves one answer of Plaid's /investments/holdings/get. */
export function savePlaidHoldings(db, connectionId, { holdings = [], securities = [] }, today) {
  const info = new Map(securities.map((s) => [s.security_id, s]));
  for (const account of db.prepare(`SELECT id, provider_account_id, currency FROM accounts WHERE connection_id = ? AND type = 'investment'`).all(connectionId)) {
    const rows = [];
    for (const h of holdings) {
      if (h.account_id !== account.provider_account_id) continue;
      if (h.iso_currency_code && h.iso_currency_code !== account.currency) continue; // never added to another currency
      const s = info.get(h.security_id) ?? {};
      const isMoney = s.type === 'cash' && /^CUR:/i.test(s.ticker_symbol ?? '');
      const symbol = isMoney ? null : cleanSymbol(s.ticker_symbol);
      const value = cents(h.institution_value) ?? cents(h.quantity * h.institution_price);
      if (value == null) continue;
      rows.push({
        symbol, name: isMoney ? 'Cash' : clean(s.name, 120) || symbol || 'Unnamed holding',
        bank_type: s.is_cash_equivalent ? 'cash' : clean(s.type, 40) || null,
        shares: isMoney ? null : h.quantity ?? null, price: isMoney ? null : h.institution_price ?? null,
        value_cents: value, cost_cents: isMoney ? null : cents(h.cost_basis || NaN), as_of_date: h.institution_price_as_of ?? today,
      });
    }
    replaceHoldings(db, account.id, 'plaid', rows);
  }
}

// ---------------------------------------------------------------------------
// Reading what the person typed

const isBlank = (v) => v == null || String(v).trim() === '';

function typedNumber(raw, what, { allowZero = true } = {}) {
  if (isBlank(raw)) return null;
  const text = String(raw).replace(/[$,%\s]/g, '');
  const n = /^(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(n) || n * 100 > MAX_CENTS || (!allowZero && n === 0)) throw new InvestmentError(`${what} should be a number, like 1250 or 12.5.`);
  return n;
}

function typedDate(raw, today) {
  if (isBlank(raw)) return today;
  const date = String(raw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new InvestmentError('Choose the day the prices are from.');
  if (date > today) throw new InvestmentError('Prices can\'t be from a day that hasn\'t come yet.');
  return date;
}

/** Shares and a price, or just a value (a 401(k) site often shows only that). */
function readAmounts({ shares: rawShares, price: rawPrice, value: rawValue }) {
  const shares = typedNumber(rawShares, 'Shares');
  const price = typedNumber(rawPrice, 'The price');
  const value = shares != null && price != null ? shares * price : typedNumber(rawValue, 'The value');
  if (value == null) throw new InvestmentError('Type the shares and the price of one share, or the total value.');
  if (value * 100 > MAX_CENTS) throw new InvestmentError('That is more than this app can hold. Check the numbers.');
  return { shares, price, value_cents: Math.round(value * 100) };
}

function readHolding(input, today) {
  const typedSymbol = clean(input.symbol, 20);
  const symbol = cleanSymbol(typedSymbol);
  if (typedSymbol && !symbol) throw new InvestmentError('A ticker is short, like VTI. If you only know the name, leave the ticker empty.');
  const name = clean(input.name, 120) || symbol;
  if (!name) throw new InvestmentError('Type a ticker or a name.');
  const cost = typedNumber(input.cost, 'What you paid');
  return { symbol, name, ...readAmounts(input), cost_cents: cost ? Math.round(cost * 100) : null, as_of_date: typedDate(input.date, today) };
}

/** What the person says about a fund. Blank goes back to what the app works out. */
function saveDetails(db, key, { kind, fee }) {
  if (kind === undefined && fee === undefined) return;
  if (!isBlank(kind) && !Object.hasOwn(HOLDING_KINDS, kind)) throw new InvestmentError('Pick what kind of investment this is.');
  const percent = typedNumber(fee, 'The yearly fee');
  if (percent > 20) throw new InvestmentError('A yearly fee is a small percentage, like 0.04 or 0.75.');
  db.prepare('DELETE FROM security_details WHERE holding_key = ?').run(key);
  if (isBlank(kind) && percent == null) return;
  db.prepare('INSERT INTO security_details (holding_key, kind, fee_percent) VALUES (?, ?, ?)').run(key, isBlank(kind) ? null : kind, percent);
}

// ---------------------------------------------------------------------------
// Changing holdings by hand

const investmentAccounts = (db, environment, today) => accountsDetailed(db, environment, { today }).filter((a) => a.group === 'investments');
const holdingsTotal = (db, accountId) => db.prepare('SELECT COALESCE(SUM(value_cents), 0) FROM holdings WHERE account_id = ?').pluck().get(accountId);
const sentByBank = (db, accountId) =>
  Boolean(db.prepare(`SELECT 1 FROM holdings h JOIN accounts a ON a.id = h.account_id WHERE h.account_id = ? AND a.connection_id IS NOT NULL AND h.source IN ('simplefin', 'plaid') LIMIT 1`).get(accountId));

function findAccount(db, environment, id, today) {
  const account = investmentAccounts(db, environment, today).find((a) => a.id === Number(id));
  if (!account) throw new InvestmentError('Pick one of your investment accounts.');
  return account;
}

function setBalanceToHoldings(db, account) {
  const newest = db.prepare('SELECT MAX(as_of_date) FROM holdings WHERE account_id = ?').pluck().get(account.id);
  // Never earlier than the balance shown now, or the change would not be seen.
  const date = [newest, account.balance_date].filter(Boolean).sort().pop();
  if (date) recordBalance(db, { accountId: account.id, date, cents: holdingsTotal(db, account.id), source: 'typed' });
}

/** True when an account of your own is worth just what its holdings add up to. */
const isAllOfIt = (db, account) => account.connection_id == null && Math.abs((account.balance_cents ?? 0) - holdingsTotal(db, account.id)) <= SAME_CENTS;

/** Runs `change`, then moves the balance along if the holdings were all of it. */
function inStep(db, account, change) {
  return db.transaction(() => {
    const wasAllOfIt = isAllOfIt(db, account);
    const result = change();
    if (wasAllOfIt) setBalanceToHoldings(db, account);
    return result;
  })();
}

const refuseBank = (db, account) => {
  if (sentByBank(db, account.id)) throw new InvestmentError(`${account.display_name} gets its holdings from the bank, so they can't be changed here.`);
};

/** Adds one holding to `account_id`, or to a new account called `new_account`. */
export function addHolding(db, environment, input = {}, { today = localDate() } = {}) {
  return db.transaction(() => {
    const holding = readHolding(input, today);
    const accountId = isBlank(input.account_id) ? addFileAccount(db, { name: input.new_account, kind: 'investment' }, { today }) : input.account_id;
    const account = findAccount(db, environment, accountId, today);
    refuseBank(db, account);
    const key = holdingKey(holding);
    if (db.prepare('SELECT 1 FROM holdings WHERE account_id = ? AND holding_key = ?').get(account.id, key)) {
      throw new InvestmentError(`${holding.symbol ?? holding.name} is already in ${account.display_name}. Use Edit on it instead.`);
    }
    return inStep(db, account, () => {
      saveDetails(db, key, input);
      return Number(write(db, account.id, 'typed', { ...holding, holding_key: key }).lastInsertRowid);
    });
  })();
}

function findHolding(db, environment, id, today) {
  const row = db.prepare('SELECT * FROM holdings WHERE id = ?').get(Number(id));
  const account = row && investmentAccounts(db, environment, today).find((a) => a.id === row.account_id);
  return account ? { row, account } : null;
}

/** Returns false when there is no such holding. Only the kind and the fee of a bank's holding can change. */
export function updateHolding(db, environment, id, input = {}, { today = localDate() } = {}) {
  const found = findHolding(db, environment, id, today);
  if (!found) return false;
  const { row, account } = found;
  if (sentByBank(db, account.id)) {
    db.transaction(() => saveDetails(db, row.holding_key, input))();
    return true;
  }
  const holding = readHolding(input, today);
  const key = holdingKey(holding);
  if (db.prepare('SELECT 1 FROM holdings WHERE account_id = ? AND holding_key = ? AND id <> ?').get(account.id, key, row.id)) {
    throw new InvestmentError(`${holding.symbol ?? holding.name} is already in ${account.display_name}.`);
  }
  inStep(db, account, () => {
    db.prepare('UPDATE holdings SET holding_key = ? WHERE id = ?').run(key, row.id);
    write(db, account.id, 'typed', { ...holding, holding_key: key, bank_type: key === row.holding_key ? row.bank_type : null });
    saveDetails(db, key, input);
  });
  return true;
}

export function removeHolding(db, environment, id, { today = localDate() } = {}) {
  const found = findHolding(db, environment, id, today);
  if (!found) return false;
  refuseBank(db, found.account);
  inStep(db, found.account, () => db.prepare('DELETE FROM holdings WHERE id = ?').run(found.row.id));
  return true;
}

/** New prices for one account in one go. `prices`: [{ id, price }], or `value` where there are no shares. Blanks stay as they are. */
export function updatePrices(db, environment, accountId, { date: rawDate, prices } = {}, { today = localDate() } = {}) {
  const account = findAccount(db, environment, accountId, today);
  refuseBank(db, account);
  const date = typedDate(rawDate, today);
  if (!Array.isArray(prices)) throw new InvestmentError('Type at least one new price.');
  inStep(db, account, () => {
    let changed = 0;
    for (const p of prices) {
      const row = db.prepare('SELECT * FROM holdings WHERE id = ? AND account_id = ?').get(Number(p?.id), account.id);
      if (!row) throw new InvestmentError('One of those holdings is no longer there. Reload the page and try again.');
      if (isBlank(p.price) && isBlank(p.value)) continue;
      const amounts = isBlank(p.price) ? { ...readAmounts({ value: p.value }), shares: row.shares } : readAmounts({ shares: row.shares, price: p.price });
      db.prepare(`UPDATE holdings SET price = ?, value_cents = ?, as_of_date = ?, updated_at = datetime('now') WHERE id = ?`).run(amounts.price, amounts.value_cents, date, row.id);
      changed++;
    }
    if (!changed) throw new InvestmentError('Type at least one new price.');
  });
}

/** For an account of your own whose balance was typed separately: use what the holdings add up to. */
export function useHoldingsAsBalance(db, environment, accountId, { today = localDate() } = {}) {
  const account = findAccount(db, environment, accountId, today);
  if (account.connection_id != null) throw new InvestmentError('The bank sends this account\'s balance.');
  db.transaction(() => setBalanceToHoldings(db, account))();
}

// ---------------------------------------------------------------------------
// Files from a broker

/** Accounts a file can fill: investment accounts whose bank doesn't send holdings. */
const fillable = (db, environment, today) => investmentAccounts(db, environment, today).filter((a) => !sentByBank(db, a.id));

function suggestAccount(part, accounts, onlyOne) {
  const digits = part.last_digits;
  const same = digits ? accounts.filter((a) => a.mask && (a.mask.endsWith(digits) || digits.endsWith(a.mask))) : [];
  if (same.length === 1) return same[0].id;
  const possible = accounts.filter((a) => !digits || !a.mask);
  return onlyOne && accounts.length === 1 && possible.length === 1 ? possible[0].id : null;
}

const fileDate = (parsed, today) => (parsed.date && parsed.date <= today ? parsed.date : null);

/** What a file holds and where it would go. Saves nothing. */
export function previewHoldingsFile(db, environment, file, { today = localDate() } = {}) {
  const parsed = readHoldingsFile(file);
  const accounts = fillable(db, environment, today);
  const taken = new Set();
  return {
    date: fileDate(parsed, today),
    skipped: parsed.skipped,
    own_accounts: accounts.map((a) => ({
      id: a.id, name: a.display_name, linked: a.connection_id != null, balance_cents: a.balance_cents, currency: a.currency,
      holding_count: db.prepare('SELECT COUNT(*) FROM holdings WHERE account_id = ?').pluck().get(a.id),
    })),
    accounts: parsed.accounts.map((part) => {
      const suggested = suggestAccount(part, accounts.filter((a) => !taken.has(a.id)), parsed.accounts.length === 1);
      if (suggested) taken.add(suggested);
      const rows = merged(part.holdings.map((r) => ({ ...r, as_of_date: today })));
      return {
        key: part.key, name: clean(part.name, 60) || null, last_digits: part.last_digits, suggested_account_id: suggested,
        total_cents: rows.reduce((s, r) => s + r.value_cents, 0),
        holdings: rows.map(({ symbol, name, shares, value_cents }) => ({ symbol, name, shares, value_cents })),
      };
    }),
  };
}

/**
 * Saves a file. `accounts`: [{ key, account_id }] with an id, 'new' (and a
 * `name`) or 'skip'. Each account then holds exactly what the file lists.
 */
export function saveHoldingsFile(db, environment, { filename, content, date: rawDate, accounts: choices } = {}, { today = localDate() } = {}) {
  const parsed = readHoldingsFile({ filename, content });
  const date = typedDate(isBlank(rawDate) ? fileDate(parsed, today) : rawDate, today);
  const wanted = new Map((Array.isArray(choices) ? choices : []).map((c) => [String(c?.key ?? ''), c]));
  const used = new Set();
  db.transaction(() => {
    for (const part of parsed.accounts) {
      const choice = wanted.get(part.key);
      if (!choice) throw new InvestmentError('Pick which account these holdings are in.');
      if (choice.account_id === 'skip') continue;
      const id = choice.account_id === 'new'
        ? addFileAccount(db, { name: choice.name, kind: 'investment', mask: part.last_digits }, { today })
        : Number(choice.account_id);
      const account = fillable(db, environment, today).find((a) => a.id === id);
      if (!account) throw new InvestmentError('Pick which account these holdings are in.');
      if (used.has(id)) throw new InvestmentError(`Two accounts in the file can't both go to ${account.display_name}.`);
      used.add(id);
      // A file from before the last change still has to move the balance, or the two would part.
      const balanceDate = isAllOfIt(db, account) && account.balance_date > date ? account.balance_date : date;
      replaceHoldings(db, id, 'file', part.holdings.map((r) => ({
        ...r, symbol: r.symbol, name: clean(r.name, 120) || 'Unnamed holding', bank_type: clean(r.bank_type, 40) || null, as_of_date: date,
      })));
      if (account.connection_id == null) recordBalance(db, { accountId: id, date: balanceDate, cents: holdingsTotal(db, id), source: 'file' });
    }
    if (!used.size) throw new InvestmentError('Pick at least one account to save.');
  })();
  return { saved: used.size };
}

// ---------------------------------------------------------------------------
// The whole picture

const share = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null);

/** Everything the Investments page, the Overview panel and the AI tool show. */
export function investmentsOverview(db, environment, { accountIds = null, today = localDate() } = {}) {
  const all = investmentAccounts(db, environment, today).filter((a) => !accountIds || accountIds.includes(a.id));
  const currency = mainCurrency(all);
  const counted = new Set(inCurrency(all, currency).map((a) => a.id));
  const own = new Map(db.prepare('SELECT * FROM security_details').all().map((d) => [d.holding_key, d]));
  const banks = new Map(db.prepare('SELECT id, provider, investments_status FROM connections').all().map((c) => [c.id, c]));
  const rowsFor = db.prepare('SELECT * FROM holdings WHERE account_id = ? ORDER BY value_cents DESC, name');

  const mix = new Map();
  const companies = new Map();
  const gain = { value_cents: 0, cost_cents: 0, not_counted: [] };
  const fees = { yearly: 0, value_cents: 0, not_known: [] };
  let total = 0;
  let unlistedTotal = 0;
  const accounts = all.map((a) => {
    const fromBank = sentByBank(db, a.id);
    const inTotals = counted.has(a.id);
    const holdings = rowsFor.all(a.id).map((r) => {
      const worked = describeSecurity(r);
      const mine = own.get(r.holding_key);
      const kind = mine?.kind ?? worked.kind;
      const fee = mine?.fee_percent ?? worked.fee_percent;
      const isCash = kind === 'cash';
      const label = r.symbol ?? r.name;
      const cost = isCash ? null : r.cost_cents;
      if (inTotals) {
        mix.set(kind ?? 'other', (mix.get(kind ?? 'other') ?? 0) + r.value_cents);
        if (kind === 'company') companies.set(r.holding_key, { name: r.name, symbol: r.symbol, value_cents: (companies.get(r.holding_key)?.value_cents ?? 0) + r.value_cents });
        if (cost != null) {
          gain.value_cents += r.value_cents;
          gain.cost_cents += cost;
        } else if (!isCash) gain.not_counted.push(label);
        if (fee != null) {
          fees.yearly += (Math.max(0, r.value_cents) * fee) / 100;
          fees.value_cents += Math.max(0, r.value_cents);
        } else fees.not_known.push(label);
      }
      return {
        id: r.id, symbol: r.symbol, name: r.name, kind: kind ?? 'other', kind_label: HOLDING_KINDS[kind ?? 'other'], kind_is_known: kind != null,
        shares: r.shares, price: r.price, price_date: r.as_of_date, value_cents: r.value_cents, cost_cents: cost,
        gain_cents: cost == null ? null : r.value_cents - cost,
        gain_percent: cost > 0 ? Math.round(((r.value_cents - cost) * 1000) / cost) / 10 : null,
        fee_percent: fee,
        typed: { kind: mine?.kind ?? null, fee_percent: mine?.fee_percent ?? null },
      };
    });
    const listed = holdings.reduce((s, r) => s + r.value_cents, 0);
    const balance = a.balance_cents ?? listed;
    const gap = balance - listed;
    const unlisted = gap > SAME_CENTS ? gap : 0;
    if (inTotals) {
      total += balance;
      unlistedTotal += unlisted;
    }
    const bank = banks.get(a.connection_id);
    const dates = holdings.map((r) => r.price_date).sort();
    const canAsk = bank?.provider === 'plaid' && [null, 'consent_required'].includes(bank.investments_status) && !fromBank;
    return {
      id: a.id, name: a.display_name, institution: a.institution, currency: a.currency,
      balance_cents: a.balance_cents, balance_date: a.balance_date, is_own: a.connection_id == null,
      holdings_from: fromBank ? 'bank' : 'you',
      holdings_cents: listed, unlisted_cents: holdings.length ? unlisted : 0,
      // Typed or filed holdings worth more than the balance: one of the two is out of date.
      over_cents: !fromBank && holdings.length && -gap > SAME_CENTS ? -gap : 0,
      oldest_price_date: dates[0] ?? null,
      prices_are_old: !fromBank && dates.length > 0 && (Date.parse(today) - Date.parse(dates[0])) / 86_400_000 > OLD_BALANCE_DAYS,
      ask_bank_connection_id: canAsk ? bank.id : null,
      bank_trouble: ['unavailable', 'error'].includes(bank?.investments_status) ? bank.investments_status : null,
      holdings,
    };
  });

  const parts = [...mix].map(([kind, value]) => ({ kind, kind_label: HOLDING_KINDS[kind], value_cents: value }));
  if (unlistedTotal) parts.push({ kind: 'unlisted', kind_label: 'Cash or not listed', value_cents: unlistedTotal });
  const whole = parts.reduce((s, p) => s + Math.max(0, p.value_cents), 0);
  const biggest = [...companies.values()].sort((a, b) => b.value_cents - a.value_cents)[0];
  return {
    currency,
    total_cents: total,
    mix: parts.sort((a, b) => b.value_cents - a.value_cents).map((p) => ({ ...p, share: p.value_cents > 0 ? share(p.value_cents, whole) : null })),
    gain: gain.cost_cents
      ? { ...gain, gain_cents: gain.value_cents - gain.cost_cents, gain_percent: Math.round(((gain.value_cents - gain.cost_cents) * 1000) / gain.cost_cents) / 10 }
      : null,
    fees: fees.value_cents
      ? { yearly_cents: Math.round(fees.yearly), average_percent: Math.round((fees.yearly / fees.value_cents) * 10000) / 100, value_cents: fees.value_cents, not_known: fees.not_known, list_checked: FEES_CHECKED }
      : null,
    big_company: biggest && share(biggest.value_cents, whole) >= BIG_COMPANY ? { ...biggest, share: share(biggest.value_cents, whole) } : null,
    accounts,
    other_currency: leftOutAccounts(all, currency).map((a) => a.name),
    kinds: Object.entries(HOLDING_KINDS).map(([kind, kind_label]) => ({ kind, kind_label })),
    disclaimer: INVESTMENTS_DISCLAIMER,
  };
}

/**
 * Reads the "positions" or "holdings" file a broker lets you download: CSV
 * from Fidelity, Schwab, Vanguard and others with similar columns, and
 * QFX/OFX from any broker that puts holdings in it. One file can cover several
 * accounts. Nothing is saved here; src/services/investments.js does that.
 */
import { ImportError, detectCsvDelimiter, parseCsv, parseDate } from './imports.js';
import { cleanSymbol } from './securities.js';

const MAX_HOLDINGS = 2000;
const WRONG_FILE = "This file doesn't list what you hold. On your broker's site, open the page called Positions, Holdings or Portfolio and use its Download or Export button.";
const SALES_FILE = `This file lists purchases and sales, not what you hold now. On your broker's site, open the page called Positions, Holdings or Portfolio and use its Download or Export button.`;

const letters = (s) => String(s ?? '').toLowerCase().replace(/[^a-z]/g, '');
const tidy = (s) => String(s ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();

// Column names, letters only, most specific first.
const COLUMNS = {
  symbol: ['symbol', 'ticker', 'symbolcusip', 'tickersymbol', 'symbolticker'],
  name: ['description', 'investmentname', 'securityname', 'fundname', 'securitydescription', 'name', 'security', 'investment', 'holding'],
  shares: ['quantity', 'qtyquantity', 'qty', 'shares', 'units', 'sharesunits', 'totalshares'],
  price: ['lastprice', 'priceprice', 'shareprice', 'currentprice', 'marketprice', 'closingprice', 'lastpricelastprice', 'price', 'nav', 'unitprice'],
  value: ['currentvalue', 'mktvalmarketvalue', 'marketvalue', 'mktval', 'totalvalue', 'valueusd', 'value', 'balance'],
  cost: ['costbasistotal', 'totalcostbasis', 'costbasis', 'totalcost', 'cost'],
  unitCost: ['averagecostbasis', 'costbasispershare', 'costsharecostshare', 'averagecost', 'avgcost', 'costshare', 'unitcost', 'pricepaid'],
  type: ['securitytype', 'assettype', 'assetclass'],
  account: ['accountnumber', 'accountnamenumber', 'account', 'accountname'],
  accountName: ['accountname'],
};
const SALES_COLUMNS = ['tradedate', 'rundate', 'settlementdate', 'transactiontype', 'transactiondate', 'action'];

function readHeader(row) {
  const names = row.map(letters);
  const cols = {};
  for (const [key, options] of Object.entries(COLUMNS)) {
    const found = options.map((o) => names.indexOf(o)).find((i) => i >= 0);
    if (found != null) cols[key] = found;
  }
  const listsHoldings = (cols.symbol != null || cols.name != null) && (cols.shares != null || cols.symbol != null) && (cols.value != null || (cols.shares != null && cols.price != null));
  const listsSales = names.some((n) => SALES_COLUMNS.includes(n));
  return listsSales && (cols.shares != null || cols.symbol != null) ? 'sales' : listsHoldings ? cols : null;
}

/** "$1,234.5", "(12.00)" -> a number, or null for "--", "n/a" and blanks. */
function number(raw, decimalComma) {
  let v = String(raw ?? '').replace(/[$€£\s]/g, '');
  const negative = /^\(.*\)$/.test(v) || v.startsWith('-');
  v = v.replace(/^[-+(]+|\)$/g, '');
  v = decimalComma ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(v)) return null;
  return negative ? -Number(v) : Number(v);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** "Jan-02-2027" and the dates banks use elsewhere. */
function looseDate(text) {
  const m = /\b([a-z]{3})[a-z]*[-_ .]+(\d{1,2})[-_ ,]+(\d{4})\b/i.exec(text);
  if (m && MONTHS.includes(m[1].toLowerCase())) return parseDate(`${m[3]}-${MONTHS.indexOf(m[1].toLowerCase()) + 1}-${m[2]}`);
  const n = /\b(\d{1,2}\/\d{1,2}\/\d{4}|\d{4}[-/]\d{2}[-/]\d{2})\b/.exec(text);
  return n ? parseDate(n[1]) : null;
}

const lastDigits = (s) => /(\d{3,4})\D*$/.exec(String(s ?? ''))?.[1] ?? null;

function collector() {
  const accounts = new Map();
  let count = 0;
  return {
    add(label, holding) {
      if (++count > MAX_HOLDINGS) throw new ImportError(`This file lists more than ${MAX_HOLDINGS} holdings.`);
      if (!accounts.has(label.key)) accounts.set(label.key, { ...label, holdings: [] });
      accounts.get(label.key).holdings.push(holding);
    },
    list: () => [...accounts.values()],
  };
}

function readCsvHoldings(text, filename) {
  const delimiter = detectCsvDelimiter(text);
  const decimalComma = delimiter === ';';
  const found = collector();
  let cols = null;
  let section = { key: '', name: null, last_digits: null };
  let date = null;
  let skipped = 0;
  let sawSales = false;
  for (const row of parseCsv(text, { delimiter })) {
    const filled = row.map(tidy).filter(Boolean);
    const header = readHeader(row);
    if (header === 'sales') {
      cols = null;
      sawSales = true;
      continue;
    }
    if (header) {
      cols = header;
      continue;
    }
    if (filled.length === 1) {
      // "Positions for account Individual ...123 as of 03:15 PM ET, 2027/01/02", a section's name, or a footnote.
      const line = filled[0];
      if (/\b(as of|downloaded)\b/i.test(line)) date ??= looseDate(line);
      const title = /^positions for (?:account )?(.+?)(?: as of\b.*)?$/i.exec(line)?.[1] ?? line;
      if (title.length <= 80 && !/^all.accounts$/i.test(title)) section = { key: title, name: title, last_digits: lastDigits(title) };
      cols = null;
      continue;
    }
    if (!cols) continue;
    const at = (key) => (cols[key] == null ? '' : tidy(row[cols[key]]));
    const num = (key) => (cols[key] == null ? null : number(row[cols[key]], decimalComma));
    const symbolText = at('symbol');
    const label = symbolText || at('name');
    if (!label || /^((account|grand|sub|positions?)[ -]?)?totals?\b/i.test(label)) continue;
    const symbol = cleanSymbol(symbolText);
    const described = /^[-–]*$/.test(at('name')) ? '' : at('name');
    const shares = num('shares');
    const price = num('price');
    const value = num('value') ?? (shares != null && price != null ? shares * price : null);
    if (value == null) {
      skipped++;
      continue;
    }
    const unitCost = num('unitCost');
    const cost = num('cost') ?? (unitCost != null && shares != null ? unitCost * shares : null);
    const accountText = at('account');
    const accountName = at('accountName');
    found.add(
      accountText ? { key: accountText, name: accountName || accountText, last_digits: lastDigits(accountText) } : section,
      {
        symbol, name: described || symbol || symbolText, bank_type: at('type') || null, shares, price,
        value_cents: Math.round(value * 100), cost_cents: cost ? Math.round(cost * 100) : null,
      }
    );
  }
  const accounts = found.list();
  if (!accounts.length) throw new ImportError(sawSales ? SALES_FILE : WRONG_FILE);
  return { accounts, date: date ?? looseDate(filename), skipped };
}

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (block, name) => {
  const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
  return m ? tidy(decode(m[1])) || null : null;
};
const blocks = (text, name) => text.split(new RegExp(`<${name}>`, 'i')).slice(1).map((b) => b.split(new RegExp(`</${name}>`, 'i'))[0]);

const OFX_TYPES = { MFINFO: 'mutual fund', STOCKINFO: null, DEBTINFO: 'bond', OPTINFO: 'option' };

function readOfxHoldings(text) {
  const securities = new Map();
  for (const [name, type] of Object.entries(OFX_TYPES)) {
    for (const b of blocks(text, name)) securities.set(tag(b, 'UNIQUEID'), { symbol: cleanSymbol(tag(b, 'TICKER')), name: tag(b, 'SECNAME'), type });
  }
  const found = collector();
  let date = null;
  let skipped = 0;
  for (const statement of blocks(text, 'INVSTMTRS')) {
    const id = tag(statement, 'ACCTID');
    const label = { key: id ?? '', name: null, last_digits: lastDigits(id) };
    date ??= parseDate(tag(statement, 'DTASOF'));
    let holdsMoneyMarket = false;
    for (const position of blocks(statement, 'INVPOS')) {
      const s = securities.get(tag(position, 'UNIQUEID')) ?? {};
      const shares = number(tag(position, 'UNITS'));
      const price = number(tag(position, 'UNITPRICE'));
      const value = number(tag(position, 'MKTVAL')) ?? (shares != null && price != null ? shares * price : null);
      if (value == null) {
        skipped++;
        continue;
      }
      holdsMoneyMarket ||= /^[A-Z]{3}XX$/.test(s.symbol ?? '') || /money market/i.test(s.name ?? '');
      found.add(label, { symbol: s.symbol ?? null, name: s.name ?? s.symbol ?? tag(position, 'UNIQUEID') ?? 'Unnamed holding', bank_type: s.type ?? null, shares, price, value_cents: Math.round(value * 100), cost_cents: null });
    }
    // Some brokers count their money market fund here too, so it is only used when there is none above.
    const cash = number(tag(statement, 'AVAILCASH'));
    if (cash && !holdsMoneyMarket) found.add(label, { symbol: null, name: 'Cash', bank_type: 'cash', shares: null, price: null, value_cents: Math.round(cash * 100), cost_cents: null });
  }
  const accounts = found.list();
  if (!accounts.length) throw new ImportError(WRONG_FILE);
  return { accounts, date, skipped };
}

/**
 * `{ accounts: [{ key, name, last_digits, holdings }], date, skipped }`. `date`
 * is when the prices are from, or null when the file doesn't say.
 */
export function readHoldingsFile({ filename = '', content = '' } = {}) {
  if (typeof content !== 'string' || !content.trim()) throw new ImportError('The file is empty.');
  if (/^%PDF/.test(content) || /^PK\x03\x04/.test(content)) throw new ImportError('Choose the CSV or QFX version of this download. PDF and Excel files can\'t be read here.');
  const isOfx = /<OFX>|OFXHEADER/i.test(content.slice(0, 2000));
  return isOfx ? readOfxHoldings(content) : readCsvHoldings(content, String(filename));
}

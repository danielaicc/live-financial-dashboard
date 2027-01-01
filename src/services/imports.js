/**
 * Import transactions from files you download from your bank: for history
 * older than Plaid provides, for banks you have not linked, or instead of
 * Plaid altogether.
 *
 * Understands, without any column mapping:
 *   - Chase (credit card; checking/savings)
 *   - Bank of America (credit card; checking/savings)
 *   - Wells Fargo (no header row)
 *   - Capital One (credit card; 360 checking/savings)
 *   - American Express, Citi, Discover, Apple Card, U.S. Bank
 *   - Most other bank CSVs with a date, a description and either an amount or debit/credit columns
 *   - QFX / OFX ("Quicken" / "Money") downloads from any bank
 *   - PDF statements, once turned into text (see statements.js)
 * The layouts are listed in CSV_FORMATS below; adding a bank is one entry.
 *
 * Idempotent: every row gets a stable key (the bank's own id in QFX/OFX; for
 * CSV a fingerprint of account, date, amount, description and how many
 * identical rows came before it in the file). Importing the same file again,
 * or a file whose dates overlap one you already imported, adds nothing twice.
 *
 * No double counting with Plaid: rows dated inside the period Plaid already
 * covers for that account are skipped, and rows within a few days of where
 * Plaid's history starts are only added if Plaid has no matching amount.
 *
 * Imported rows are categorized so interest, fees, card payments and
 * transfers count the same way as synced data: first by what your synced
 * transactions with the same description were categorized as, then by the
 * bank's own category column and simple rules.
 */
import { applyRules } from './corrections.js';
import crypto from 'node:crypto';
import { applyBalance, planBalance, readRunningBalance, undoBalances } from './fileBalances.js';
import { ImportError } from './importError.js';
import { STATEMENT_FORMAT, isStatementText, readStatement } from './statements.js';

export { ImportError };

const MAX_ROWS = 50000;
const BOUNDARY_DAYS = 3;
const FROM_BANK_LINK = `source NOT IN ('import', 'manual')`;

// ---------------------------------------------------------------------------
// Reading files

/** Picks `;` when a CSV consistently separates columns with semicolons outside quotes, otherwise `,`. */
export function detectCsvDelimiter(text) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  const lines = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < s.length && lines.length < 12; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      if (cur.trim()) lines.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.trim() && lines.length < 12) lines.push(cur);
  let commas = 0;
  let semis = 0;
  for (const line of lines) {
    for (const ch of line) {
      if (ch === ',') commas++;
      else if (ch === ';') semis++;
    }
  }
  return semis >= 2 && semis > commas ? ';' : ',';
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas or semicolons, and newlines inside quotes. */
export function parseCsv(text, { delimiter } = {}) {
  const s = String(text ?? '').replace(/^\uFEFF/, '');
  const sep = delimiter || detectCsvDelimiter(s);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

const norm = (h) => h.toLowerCase().replace(/[^a-z#]/g, '');

/**
 * Parses common bank dates:
 *   "2024-11-05", "2024/11/05", "20241105",
 *   "11/05/2024" (MM/DD/YYYY by default, or DD/MM/YYYY when `dayFirst` is true or first part > 12),
 *   "05.11.2024" (dot-separated defaults to day-first),
 *   "05-11-2024" (dash-separated with 2- or 4-digit trailing year).
 */
export function parseDate(value, { dayFirst = false } = {}) {
  const v = String(value ?? '').trim();
  let m = v.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) return iso(m[1], m[2], m[3]);
  m = v.match(/^(\d{1,2})([/.-])(\d{1,2})\2(\d{2}|\d{4})$/);
  if (m) {
    const a = Number(m[1]);
    const sep = m[2];
    const b = Number(m[3]);
    const y = m[4].length === 2 ? `20${m[4]}` : m[4];
    const preferDayFirst = dayFirst || sep === '.';
    if (preferDayFirst) {
      if (b <= 12) return iso(y, b, a);
      return a <= 12 ? iso(y, a, b) : null;
    }
    if (a > 12 && b <= 12) return iso(y, b, a);
    return iso(y, a, b);
  }
  m = v.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) return iso(m[1], m[2], m[3]);
  return null;
}

/** Scans all date strings in a CSV to detect file-wide DD/MM/YYYY or DD.MM.YYYY order. */
function detectDayFirst(values) {
  let dayFirstEvidence = 0;
  let monthFirstEvidence = 0;
  let dotCount = 0;
  let slashOrDashCount = 0;
  for (const raw of values) {
    const m = String(raw ?? '').trim().match(/^(\d{1,2})([/.-])(\d{1,2})\2(\d{2}|\d{4})$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = Number(m[3]);
    if (m[2] === '.') dotCount++;
    else slashOrDashCount++;
    if (a > 12 && b <= 12) dayFirstEvidence++;
    else if (b > 12 && a <= 12) monthFirstEvidence++;
  }
  if (dayFirstEvidence > 0 && monthFirstEvidence === 0) return true;
  if (monthFirstEvidence > 0 && dayFirstEvidence === 0) return false;
  return dotCount > 0 && slashOrDashCount === 0;
}

function iso(y, mo, d) {
  const date = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== date ? null : date;
}

/** "$1,234.56", "(12.00)", "-12", "12.00-", "-1.234,56" -> cents (signed), or null when empty. */
export function parseAmount(value, { decimalComma = false } = {}) {
  let v = String(value ?? '').trim();
  if (!v) return null;
  let negative = false;
  if (/^\(.*\)$/.test(v)) {
    negative = true;
    v = v.slice(1, -1);
  }
  if (v.endsWith('-')) {
    negative = true;
    v = v.slice(0, -1);
  }
  v = v.replace(/[$€£¥\s]/g, '');
  if (v.startsWith('-')) {
    negative = !negative;
    v = v.slice(1);
  } else if (v.startsWith('+')) v = v.slice(1);

  const looksEuroDecimal =
    /^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(v) ||
    (decimalComma && /^\d+,\d{1,2}$/.test(v)) ||
    (!v.includes('.') && /^\d+,\d{2}$/.test(v) && decimalComma);
  if (looksEuroDecimal) {
    v = v.replace(/\./g, '').replace(',', '.');
  } else {
    v = v.replace(/,/g, '');
  }
  if (!/^\d+(\.\d+)?$/.test(v)) return undefined;
  const cents = Math.round(Number(v) * 100);
  return negative ? -cents : cents;
}

/**
 * Bank CSV layouts recognized from their column names (lower case, letters
 * only). `card` says whether the file is from a credit card (true), a bank
 * account (false) or either (null). `flip` marks banks that show purchases
 * as positive numbers. `match` finds that bank among your accounts.
 * The first layout whose columns are all present wins.
 */
export const CSV_FORMATS = [
  { format: 'chase_card_csv', bank: 'Chase', card: true, match: /chase/i,
    columns: ['transactiondate', 'postdate', 'description', 'category', 'type', 'amount'] },
  { format: 'chase_bank_csv', bank: 'Chase', card: false, match: /chase/i,
    columns: ['details', 'postingdate', 'description', 'amount', 'type'] },
  { format: 'apple_card_csv', bank: 'Apple Card', card: true, flip: true, match: /apple|goldman/i,
    columns: ['transactiondate', 'clearingdate', 'description', 'amountusd'] },
  { format: 'capital_one_card_csv', bank: 'Capital One', card: true, match: /capital one/i, hint: 'cardno',
    columns: ['transactiondate', 'posteddate', 'cardno', 'description', 'debit', 'credit'] },
  { format: 'capital_one_bank_csv', bank: 'Capital One', card: false, match: /capital one/i, hint: 'accountnumber',
    columns: ['accountnumber', 'transactiondescription', 'transactiondate', 'transactiontype', 'transactionamount'] },
  { format: 'amex_csv', bank: 'American Express', card: true, flip: true, match: /american express|amex/i, hint: 'account#',
    columns: ['date', 'description', 'cardmember', 'amount'] },
  { format: 'discover_card_csv', bank: 'Discover', card: true, flip: true, match: /discover/i,
    columns: ['transdate', 'postdate', 'description', 'amount', 'category'] },
  { format: 'bofa_card_csv', bank: 'Bank of America', card: true, match: /bank of america|bofa/i,
    columns: ['posteddate', 'referencenumber', 'payee', 'amount'] },
  { format: 'bofa_bank_csv', bank: 'Bank of America', card: false, match: /bank of america|bofa/i,
    columns: ['date', 'description', 'amount', 'runningbal'] },
  { format: 'citi_csv', bank: 'Citi', card: true, match: /citi/i,
    columns: ['status', 'date', 'description', 'debit', 'credit'] },
  { format: 'us_bank_csv', bank: 'U.S. Bank', card: null, match: /u\.?\s?s\.? bank/i,
    columns: ['date', 'transaction', 'name', 'memo', 'amount'] },
];
const WELLS_FARGO = { format: 'wells_fargo_csv', bank: 'Wells Fargo', card: null, match: /wells fargo/i };

const last4 = (value) => String(value ?? '').replace(/\D/g, '').slice(-4) || null;

/**
 * Reads a CSV export. Returns { format, bank, rows } where each row is
 * { date, amount_cents (money in positive), description, bank_category, bank_type }.
 * `isCard` tells which way amounts go for single-amount CSVs whose bank we
 * don't recognize (most banks show card purchases as negative; some as positive).
 */
export function readCsv(text, { isCard = null } = {}) {
  const delimiter = detectCsvDelimiter(text);
  const decimalComma = delimiter === ';';
  const table = parseCsv(text, { delimiter });
  if (table.length > MAX_ROWS + 50) throw new ImportError(`This file has more than ${MAX_ROWS} rows; split it into smaller date ranges.`);

  // Wells Fargo files have no header row: date, amount, "*", check number, description.
  const first = table[0] ?? [];
  if (first.length >= 5 && parseDate(first[0]) && Number.isInteger(parseAmount(first[1], { decimalComma })) && first[2].trim() === '*') {
    const dayFirst = detectDayFirst(table.map((r) => r[0]));
    const rows = [];
    const problems = [];
    table.forEach((r, n) => {
      const date = parseDate(r[0], { dayFirst });
      const amount = parseAmount(r[1], { decimalComma });
      const description = String(r[4] ?? '').replace(/\s+/g, ' ').trim();
      if (!date || !Number.isInteger(amount) || !description) return problems.push(n + 1);
      rows.push({ date, amount_cents: amount, description, bank_category: null, bank_type: null });
    });
    return { format: WELLS_FARGO.format, bank: WELLS_FARGO.bank, bank_match: WELLS_FARGO.match, is_card: null, account_hint: null, rows, skipped_lines: problems };
  }

  // Some banks put a few lines above the header; find the first row that looks like one.
  const headerIndex = table.findIndex((r) => {
    const h = r.map(norm);
    return h.some((x) => /date/.test(x)) && h.some((x) => /description|payee|merchant|name|details/.test(x));
  });
  if (headerIndex < 0) {
    if (table.some((r) => r.map(norm).includes('symbol') && r.some((c) => /quantity|qty|shares/i.test(c)))) {
      throw new ImportError('This file lists what an investment account holds. Open the Investments page and use "Add from a file" there.');
    }
    throw new ImportError('This file does not look like a bank CSV (expected comma- or semicolon-separated columns with Date, Description, and Amount or Debit/Credit).');
  }
  const header = table[headerIndex].map(norm);
  const col = (...names) => {
    for (const n of names) {
      const i = header.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };

  const known = CSV_FORMATS.find((f) => f.columns.every((c) => header.includes(c)));
  const format = known?.format ?? 'generic_csv';

  const iDate = col('transactiondate', 'transdate', 'date', 'postingdate', 'postdate', 'posteddate', 'effectivedate');
  const iDesc = col('description', 'payee', 'merchant', 'name', 'transactiondescription', 'originaldescription', 'details');
  const iAmount = col('amount', 'transactionamount', 'amountusd');
  const iDebit = col('debit', 'debits', 'withdrawal', 'withdrawals', 'debitamount', 'moneyout');
  const iCredit = col('credit', 'credits', 'deposit', 'deposits', 'creditamount', 'moneyin');
  const iCategory = col('category');
  const iType = format === 'chase_bank_csv' ? col('type') : col('type', 'transactiontype', 'transaction', 'creditdebit', 'debitcredit');
  const iStatus = col('status');
  const iBalance = col('balance', 'runningbal', 'runningbalance', 'accountbalance', 'currentbalance', 'ledgerbalance', 'endingbalance', 'balanceusd');
  if (iDate < 0 || iDesc < 0 || (iAmount < 0 && iDebit < 0 && iCredit < 0)) {
    throw new ImportError('Could not find the Date, Description, and Amount (or Debit/Credit) columns in this CSV.');
  }

  const rows = [];
  const balances = []; // the running balance printed next to each row, if any
  const problems = [];
  const body = table.slice(headerIndex + 1);
  if (body.length > MAX_ROWS) throw new ImportError(`This file has more than ${MAX_ROWS} rows; split it into smaller date ranges.`);
  const dayFirst = detectDayFirst(body.map((r) => r[iDate]));
  body.forEach((r, n) => {
    const date = parseDate(r[iDate], { dayFirst });
    const description = String(r[iDesc] ?? '').replace(/\s+/g, ' ').trim();
    // Balance lines in the middle of the file (Bank of America) are not transactions.
    if (/^(beginning|ending) balance/i.test(description)) return;
    let amount;
    if (iAmount >= 0 && String(r[iAmount] ?? '').trim() !== '') {
      amount = parseAmount(r[iAmount], { decimalComma });
    } else {
      // Debit/credit columns: debit is money out, credit is money in. Some
      // banks show credits (payments) as negative numbers, so use the size.
      const debit = iDebit >= 0 ? parseAmount(r[iDebit], { decimalComma }) : null;
      const credit = iCredit >= 0 ? parseAmount(r[iCredit], { decimalComma }) : null;
      if (debit === undefined || credit === undefined) amount = undefined;
      else if (debit) amount = -Math.abs(debit);
      else if (credit) amount = Math.abs(credit);
      else amount = null;
    }
    if (!date || amount === undefined || amount === null || !description) {
      // Skip blank or summary lines quietly, report odd ones.
      if (r.some((f) => f.trim())) problems.push(headerIndex + n + 2);
      return;
    }
    if (iStatus >= 0 && /pending/i.test(r[iStatus] ?? '')) return; // pending rows change; take them once posted
    rows.push({
      date,
      amount_cents: amount,
      description,
      bank_category: iCategory >= 0 ? (r[iCategory] || '').trim() || null : null,
      bank_type: iType >= 0 ? (r[iType] || '').trim() || null : null,
    });
    balances.push(iBalance >= 0 ? parseAmount(r[iBalance], { decimalComma }) ?? null : null);
  });

  // Banks that list purchases as positive numbers: turn them into money out.
  if (known?.flip) for (const x of rows) x.amount_cents = -x.amount_cents;

  // A single amount column with no minus signs, plus a column saying Debit or
  // Credit on every row (Capital One 360 and others): the word gives the sign.
  const DEBIT = /^(debit|dr|withdrawal)$/i;
  const CREDIT = /^(credit|cr|deposit)$/i;
  if (!known?.flip && iAmount >= 0 && iType >= 0 && rows.length && rows.every((x) => x.amount_cents >= 0)
      && rows.every((x) => DEBIT.test(x.bank_type ?? '') || CREDIT.test(x.bank_type ?? ''))) {
    for (const x of rows) if (DEBIT.test(x.bank_type)) x.amount_cents = -x.amount_cents;
  } else if (format === 'generic_csv' && iAmount >= 0 && isCard) {
    // Unknown bank, card account: if most rows are positive, purchases are
    // positive in this file, so flip to money-in-positive.
    const positive = rows.filter((x) => x.amount_cents > 0).length;
    if (positive > rows.length / 2) for (const x of rows) x.amount_cents = -x.amount_cents;
  }

  const iHint = known?.hint ? col(known.hint) : -1;
  return {
    format,
    bank: known?.bank ?? null,
    bank_match: known?.match ?? null,
    is_card: known ? known.card : null,
    account_hint: iHint >= 0 ? last4(body.find((r) => last4(r[iHint]))?.[iHint]) : null,
    rows,
    balance: readRunningBalance(rows, balances),
    skipped_lines: problems,
  };
}

/** QFX/OFX (SGML or XML). Returns { format, bank, account_hint, rows } with the bank's own ids. */
export function readOfx(text) {
  const tag = (block, name) => {
    const m = block.match(new RegExp(`<${name}>([^<\\r\\n]*)`, 'i'));
    return m ? m[1].trim() : null;
  };
  const acct = tag(text, 'ACCTID');
  const org = tag(text, 'ORG');
  const isCard = /<CCSTMTRS>/i.test(text);
  const blocks = text.split(/<STMTTRN>/i).slice(1).map((b) => b.split(/<\/STMTTRN>/i)[0]);
  if (!blocks.length && !/<OFX>/i.test(text)) throw new ImportError('This file does not look like a QFX/OFX download.');
  const rows = [];
  for (const b of blocks) {
    const date = parseDate(tag(b, 'DTPOSTED'));
    const amount = parseAmount(tag(b, 'TRNAMT'), { decimalComma: true });
    const name = tag(b, 'NAME') || '';
    const memo = tag(b, 'MEMO') || '';
    const description = decodeEntities([name, memo && !name.includes(memo) ? memo : ''].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
    if (!date || amount == null || amount === undefined || !description) continue;
    rows.push({ date, amount_cents: amount, description, fitid: tag(b, 'FITID'), bank_type: tag(b, 'TRNTYPE'), bank_category: null });
  }
  // The balance the bank states. A file holding several accounts has several, so none is used.
  const ledgers = text.split(/<LEDGERBAL>/i).slice(1).map((b) => b.split(/<\/LEDGERBAL>|<AVAILBAL>/i)[0]);
  const stated = ledgers.length === 1 ? parseAmount(tag(ledgers[0], 'BALAMT'), { decimalComma: true }) ?? null : null;
  return {
    format: 'ofx',
    bank: org,
    account_hint: acct ? acct.replace(/\D/g, '').slice(-4) || null : null,
    is_card: isCard,
    rows,
    balance: stated == null ? null : { amount_cents: stated, date: parseDate(tag(ledgers[0], 'DTASOF')) ?? parseDate(tag(text, 'DTEND')), convention: null },
    skipped_lines: [],
  };
}
const decodeEntities = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** Picks the reader from the file name and content. */
export function readFile({ filename = '', content = '' }, opts = {}) {
  if (typeof content !== 'string' || !content.trim()) throw new ImportError('The file is empty.');
  if (/^%PDF/.test(content)) {
    throw new ImportError('Choose the PDF on the Import page, which reads it in your browser first. If you already did, reload the page and try again.');
  }
  if (isStatementText(content)) return readStatement(content, { filename, ...opts });
  const looksOfx = /\.(qfx|ofx|qbo)$/i.test(filename) || /<OFX>|OFXHEADER/i.test(content.slice(0, 2000));
  return looksOfx ? readOfx(content) : readCsv(content, opts);
}

// ---------------------------------------------------------------------------
// Matching the file to an account

/**
 * Suggests which account a file belongs to: the last 4 digits from a QFX/OFX
 * file or the file name (some banks name downloads like "Chase1234_Activity...csv"),
 * then the bank and whether it is a card file.
 */
export function guessAccount(accounts, { filename = '', parsed }) {
  const masks = new Set();
  if (parsed.account_hint) masks.add(parsed.account_hint);
  for (const m of filename.matchAll(/(?<!\d)(\d{4})(?!\d)/g)) masks.add(m[1]);
  const byMask = accounts.filter((a) => a.mask && masks.has(a.mask));
  if (byMask.length === 1) return { account_id: byMask[0].id, reason: `last 4 digits ${byMask[0].mask}` };

  const cardFile = parsed.is_card === true;
  const bankFile = parsed.is_card === false;
  let pool = accounts;
  if (parsed.bank) {
    const b = parsed.bank.toLowerCase().slice(0, 4);
    const sameBank = accounts.filter((a) => {
      const names = `${a.institution || ''} ${a.name || ''}`;
      return parsed.bank_match ? parsed.bank_match.test(names) : names.toLowerCase().includes(b);
    });
    if (sameBank.length) pool = sameBank;
    else if (parsed.bank_match) pool = [];
  }
  if (cardFile) pool = pool.filter((a) => a.type === 'credit');
  if (bankFile) pool = pool.filter((a) => a.type === 'depository');
  if (pool.length === 1) return { account_id: pool[0].id, reason: `the only ${cardFile ? 'card' : 'account'} at ${pool[0].institution}` };
  return { account_id: null, reason: pool.length ? 'more than one account could match; please pick one' : 'no matching account found; please pick one' };
}

// ---------------------------------------------------------------------------
// Categories

// Cleaned merchant keys for learning categories when a file gives no category.
// Multi-word descriptions keep at least two words (never a single shared first word,
// so "CORNER GROCERY" never matches "CORNER GAS"); single-word names keep that word.
const descriptionKeys = (d) => {
  const words = String(d)
    .toUpperCase()
    .replace(/[0-9#*]+/g, ' ')
    .replace(/[^A-Z&' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (!words.length) return [];
  const keys = [];
  const minWords = words.length >= 2 ? 2 : 1;
  for (let n = Math.min(3, words.length); n >= minWords; n--) {
    const key = words.slice(0, n).join(' ');
    if (key.replace(/[^A-Z]/g, '').length >= 4) keys.push(key);
  }
  return keys;
};

// The banks' own category columns (Chase, Capital One, Discover, American
// Express, Apple Card), mapped to the categories synced data uses.
const C = {
  restaurant: ['FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT'],
  groceries: ['FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES'],
  shopping: ['GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE'],
  gas: ['TRANSPORTATION', 'TRANSPORTATION_GAS'],
  transport: ['TRANSPORTATION', 'TRANSPORTATION_OTHER_TRANSPORTATION'],
  travel: ['TRAVEL', 'TRAVEL_OTHER_TRAVEL'],
  flights: ['TRAVEL', 'TRAVEL_FLIGHTS'],
  lodging: ['TRAVEL', 'TRAVEL_LODGING'],
  utilities: ['RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_OTHER_UTILITIES'],
  phone: ['RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_TELEPHONE'],
  internet: ['RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_INTERNET_AND_CABLE'],
  entertainment: ['ENTERTAINMENT', 'ENTERTAINMENT_OTHER_ENTERTAINMENT'],
  medical: ['MEDICAL', 'MEDICAL_OTHER_MEDICAL'],
  personal: ['PERSONAL_CARE', 'PERSONAL_CARE_OTHER_PERSONAL_CARE'],
  home: ['HOME_IMPROVEMENT', 'HOME_IMPROVEMENT_OTHER_HOME_IMPROVEMENT'],
  education: ['GENERAL_SERVICES', 'GENERAL_SERVICES_EDUCATION'],
  insurance: ['GENERAL_SERVICES', 'GENERAL_SERVICES_INSURANCE'],
  services: ['GENERAL_SERVICES', 'GENERAL_SERVICES_OTHER_GENERAL_SERVICES'],
  donations: ['GOVERNMENT_AND_NON_PROFIT', 'GOVERNMENT_AND_NON_PROFIT_DONATIONS'],
  government: ['GOVERNMENT_AND_NON_PROFIT', 'GOVERNMENT_AND_NON_PROFIT_OTHER_GOVERNMENT_AND_NON_PROFIT'],
  fees: ['BANK_FEES', 'BANK_FEES_OTHER_BANK_FEES'],
  interest: ['BANK_FEES', 'BANK_FEES_INTEREST_CHARGE'],
};
const BANK_CATEGORIES = {
  'food & drink': C.restaurant, dining: C.restaurant, restaurants: C.restaurant, restaurant: C.restaurant,
  groceries: C.groceries, grocery: C.groceries, supermarkets: C.groceries, 'warehouse clubs': C.groceries,
  shopping: C.shopping, merchandise: C.shopping, 'department stores': C.shopping, 'merchandise & supplies': C.shopping,
  gas: C.gas, gasoline: C.gas, 'gas/automotive': C.gas,
  automotive: C.transport, transportation: C.transport, 'car rental': C.transport,
  travel: C.travel, 'other travel': C.travel, 'travel/ entertainment': C.travel, 'travel/entertainment': C.travel,
  airfare: C.flights, lodging: C.lodging, hotels: C.lodging,
  'bills & utilities': C.utilities, utilities: C.utilities, 'phone/cable': C.phone, communications: C.phone, internet: C.internet,
  entertainment: C.entertainment,
  'health & wellness': C.medical, 'health care': C.medical, health: C.medical, 'medical services': C.medical,
  personal: C.personal,
  home: C.home, 'home improvement': C.home,
  education: C.education,
  insurance: C.insurance,
  'professional services': C.services, 'other services': C.services, services: C.services, 'business services': C.services,
  'gifts & donations': C.donations,
  'government services': C.government,
  'fees & adjustments': C.fees, fees: C.fees, 'fee/interest charge': C.fees,
  interest: C.interest,
};
/** "Merchandise & Supplies-Groceries" (American Express) -> groceries; "Dining" -> restaurant. */
function bankCategory(raw) {
  const name = String(raw ?? '').toLowerCase().trim();
  if (!name) return null;
  if (BANK_CATEGORIES[name]) return BANK_CATEGORIES[name];
  if (/grocer|supermarket/.test(name)) return C.groceries;
  if (/\bfuel\b|gasoline/.test(name)) return C.gas;
  if (/airline/.test(name)) return C.flights;
  return BANK_CATEGORIES[name.split('-')[0].trim()] ?? null;
}

/**
 * Learns description -> category from transactions already synced from
 * Plaid, so "AMAZON MKTPL..." in an old file gets the category Amazon gets today.
 */
export function learnCategories(db) {
  const counts = new Map();
  for (const r of db
    .prepare(`SELECT description, merchant_name, category_primary, category_detailed FROM transactions
               WHERE source = 'plaid' AND category_primary IS NOT NULL`)
    .iterate()) {
    const keys = new Set([r.description, r.merchant_name].filter(Boolean).flatMap(descriptionKeys));
    const cat = `${r.category_primary}|${r.category_detailed ?? ''}`;
    for (const key of keys) {
      const m = counts.get(key) ?? new Map();
      m.set(cat, (m.get(cat) ?? 0) + 1);
      counts.set(key, m);
    }
  }
  const learned = new Map();
  for (const [key, m] of counts) {
    const [best] = [...m.entries()].sort((a, b) => b[1] - a[1]);
    const [primary, detailed] = best[0].split('|');
    learned.set(key, { primary, detailed: detailed || null });
  }
  return learned;
}

// A checking account paying a credit card bill, e.g. "CHASE CREDIT CRD AUTOPAY",
// "CAPITAL ONE MOBILE PMT", "AMEX EPAYMENT ACH PMT", "DISCOVER E-PAYMENT".
const CARD_ISSUERS = 'CHASE|CITI|CITIBANK|CAPITAL ONE|AMEX|AMERICAN EXPRESS|DISCOVER|BARCLAY\\w*|SYNCHRONY|SYNCB|APPLECARD|APPLE CARD|BK OF AMER\\w*|BANK OF AMERICA|WELLS FARGO|US BANK|CARD|CREDIT CRD|CRD';
const PAYMENT_WORDS = 'AUTOPAY|E-?PAY\\w*|PAYMENT|PYMT|PMT';
const CARD_PAYMENT_FROM_BANK = new RegExp(`\\b(${CARD_ISSUERS})\\b.*\\b(${PAYMENT_WORDS})\\b|\\b(${PAYMENT_WORDS})\\b.*\\b(CREDIT CARD|CREDIT CRD|CARDMEMBER)\\b`);

/** Category for one imported row, so it counts the same way synced data does. */
export function categorize(row, { isCard, learned }) {
  const d = row.description.toUpperCase();
  const type = (row.bank_type || '').toUpperCase();
  const out = (primary, detailed) => ({ primary, detailed });
  // Rules that must win, matching how reports.js classifies synced data.
  if (/INTEREST CHARGE|PURCHASE INTEREST|INTEREST CHARGED|INTEREST ON PURCHASES/.test(d) && row.amount_cents < 0) {
    return out('BANK_FEES', 'BANK_FEES_INTEREST_CHARGE');
  }
  if (isCard && type === 'FEE' && row.amount_cents < 0) return out('BANK_FEES', 'BANK_FEES_OTHER_BANK_FEES');
  if (/\bLATE FEE\b/.test(d)) return out('BANK_FEES', 'BANK_FEES_LATE_FEES');
  if (/FOREIGN TRANSACTION FEE|FOREIGN TRANS FEE/.test(d)) return out('BANK_FEES', 'BANK_FEES_FOREIGN_TRANSACTION_FEES');
  if (/ANNUAL (MEMBERSHIP )?FEE|MEMBERSHIP FEE/.test(d)) return out('BANK_FEES', 'BANK_FEES_OTHER_BANK_FEES');
  if (/INTEREST (PAYMENT|PAID|EARNED)/.test(d) && row.amount_cents > 0 && !isCard) return out('INCOME', 'INCOME_INTEREST_EARNED');
  if (isCard && row.amount_cents > 0 && (type === 'PAYMENT' || /PAYMENT[ -]+THANK YOU|AUTOMATIC PAYMENT|PAYMENT RECEIVED|ONLINE PAYMENT|INTERNET PAYMENT|MOBILE PAYMENT|ELECTRONIC PAYMENT|DIRECTPAY|AUTOPAY|\bPYMT\b/.test(d))) {
    return out('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  }
  if (!isCard && row.amount_cents < 0 && CARD_PAYMENT_FROM_BANK.test(d)) {
    return out('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  }
  if (!isCard && /^(ACCT_XFER|XFER)$/.test(type)) return out(row.amount_cents < 0 ? 'TRANSFER_OUT' : 'TRANSFER_IN', row.amount_cents < 0 ? 'TRANSFER_OUT_ACCOUNT_TRANSFER' : 'TRANSFER_IN_ACCOUNT_TRANSFER');
  if (!isCard && type === 'ATM') return out('TRANSFER_OUT', 'TRANSFER_OUT_WITHDRAWAL');

  const fromBank = bankCategory(row.bank_category);
  if (fromBank) return out(fromBank[0], fromBank[1]);
  const learnedCat = descriptionKeys(row.description).map((k) => learned?.get(k)).find(Boolean);
  if (learnedCat) return out(learnedCat.primary, learnedCat.detailed);
  if (!isCard && /PAYROLL|DIRECT DEP|DIR DEP|SALARY/.test(d) && row.amount_cents > 0) return out('INCOME', 'INCOME_WAGES');
  // A refund on a card is not income.
  if (isCard && row.amount_cents > 0) return out('GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER_GENERAL_MERCHANDISE');
  return out(null, null);
}

// ---------------------------------------------------------------------------
// Preview and import

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Gives every row a stable key; identical rows in one file are numbered so both are kept. */
function withKeys(accountId, rows) {
  const seen = new Map();
  return rows.map((r) => {
    if (r.fitid) return { ...r, key: `ofx:${accountId}:${r.fitid}` };
    const base = `${accountId}|${r.date}|${r.amount_cents}|${r.description.toUpperCase().replace(/\s+/g, ' ')}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { ...r, key: `csv:${sha256(`${base}|${n}`).slice(0, 32)}` };
  });
}

const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Pairs each row with at most one of the transactions `find` offers for it.
 * Same-day pairs are made first, so a daily coffee is not paired a day off.
 * Returns the rows that found a partner.
 */
function matchOnce(rows, find) {
  const used = new Set();
  const matched = new Set();
  const offers = new Map(rows.map((r) => [r, find(r)]));
  const gap = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
  for (let days = 0; days <= BOUNDARY_DAYS; days++) {
    for (const r of rows) {
      if (matched.has(r)) continue;
      const m = offers.get(r).find((t) => gap(t.date, r.date) === days && !used.has(t.id));
      if (!m) continue;
      used.add(m.id);
      matched.add(r);
    }
  }
  return matched;
}

/**
 * Works out what importing a file into an account would do, without saving:
 * which rows are new, already imported, inside the bank link's date range
 * (or matched to a synced bank row), or duplicated inside the file.
 */
export function planImport(db, { accountId, parsed, includeSyncedOverlap = false }) {
  const account = db.prepare('SELECT id, type, kind, name, mask FROM accounts WHERE id = ?').get(Number(accountId));
  if (!account) throw new ImportError('Pick which account this file belongs to.');
  const isCard = account.type === 'credit';
  const learned = learnCategories(db);
  const rows = withKeys(account.id, parsed.rows);

  // Rows a bank link brought in: Plaid, or a feed such as SimpleFIN.
  const plaidStart = db
    .prepare(`SELECT MIN(date) FROM transactions WHERE account_id = ? AND ${FROM_BANK_LINK}`)
    .pluck()
    .get(account.id);
  // The same transaction reads differently in a PDF statement and in a CSV or
  // QFX, so between those two kinds of file it is matched by amount and date.
  const isStatement = parsed.format === STATEMENT_FORMAT;
  const otherKind = db.prepare(
    `SELECT t.id, t.date FROM transactions t JOIN import_batches b ON b.id = t.import_batch_id
      WHERE t.account_id = ? AND (b.format = '${STATEMENT_FORMAT}') = ? AND t.amount_cents = ? AND t.date BETWEEN ? AND ?`
  );
  const existingKey = db.prepare(`SELECT 1 FROM transactions WHERE source = 'import' AND provider_transaction_id = ?`);
  const hasOtherKind = db
    .prepare(`SELECT 1 FROM import_batches WHERE account_id = ? AND (format = '${STATEMENT_FORMAT}') = ? LIMIT 1`)
    .get(account.id, isStatement ? 0 : 1);
  const sameInOtherKind = matchOnce(hasOtherKind ? rows.filter((r) => !existingKey.get(r.key)) : [], (r) =>
    otherKind.all(account.id, isStatement ? 0 : 1, r.amount_cents, addDays(r.date, -BOUNDARY_DAYS), addDays(r.date, BOUNDARY_DAYS)));
  // Look for a synced transaction with the same amount within a few days.
  const nearPlaid = db.prepare(
    `SELECT id FROM transactions WHERE account_id = ? AND ${FROM_BANK_LINK} AND amount_cents = ? AND date BETWEEN ? AND ?`
  );
  const usedPlaidMatches = new Set();

  const plan = { new: [], already_imported: 0, already_synced: 0, synced_range_unmatched: 0 };
  for (const r of rows) {
    if (existingKey.get(r.key) || sameInOtherKind.has(r)) {
      plan.already_imported++;
      continue;
    }
    if (plaidStart && r.date >= addDays(plaidStart, -BOUNDARY_DAYS)) {
      const match = nearPlaid
        .all(account.id, r.amount_cents, addDays(r.date, -BOUNDARY_DAYS), addDays(r.date, BOUNDARY_DAYS))
        .find((m) => !usedPlaidMatches.has(m.id));
      if (match) {
        usedPlaidMatches.add(match.id);
        plan.already_synced++;
        continue;
      }
      if (r.date >= addDays(plaidStart, BOUNDARY_DAYS)) {
        if (!includeSyncedOverlap) {
          plan.already_synced++;
          plan.synced_range_unmatched++;
          continue;
        }
      }
    }
    const cat = categorize(r, { isCard, learned });
    plan.new.push({ ...r, category_primary: cat.primary, category_detailed: cat.detailed });
  }
  const dates = parsed.rows.map((r) => r.date).sort();
  const result = {
    account,
    plaid_history_starts: plaidStart,
    include_synced_overlap: Boolean(includeSyncedOverlap),
    rows_in_file: parsed.rows.length,
    first_date: dates[0] ?? null,
    last_date: dates.at(-1) ?? null,
    ...plan,
  };
  return { ...result, balance: planBalance(db, { plan: result, parsed }) };
}

/**
 * Saves the new rows from a plan in one go and records the batch (for undo).
 * `balance` is what the person left in the balance box (see applyBalance).
 */
export function commitImport(db, { filename, content, parsed, plan, balance }) {
  return db.transaction(() => {
    const batchId = db
      .prepare(
        `INSERT INTO import_batches (filename, file_sha256, format, account_id, rows_in_file, added, first_date, last_date)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(String(filename).slice(0, 200), sha256(content), parsed.format, plan.account.id, plan.rows_in_file, plan.first_date, plan.last_date)
      .lastInsertRowid;
    const insert = db.prepare(
      `INSERT INTO transactions (account_id, source, provider_transaction_id, date, amount_cents, currency, description,
                                 merchant_name, category_primary, category_detailed, pending, raw_json, import_batch_id)
       VALUES (?, 'import', ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?)
       ON CONFLICT (source, provider_transaction_id) DO NOTHING`
    );
    const currency = db.prepare('SELECT currency FROM accounts WHERE id = ?').pluck().get(plan.account.id);
    let added = 0;
    for (const r of plan.new) {
      added += insert.run(
        plan.account.id, r.key, r.date, r.amount_cents, currency, r.description.slice(0, 300),
        r.category_primary, r.category_detailed,
        JSON.stringify({ file: filename, bank_category: r.bank_category, bank_type: r.bank_type, fitid: r.fitid ?? null }),
        batchId
      ).changes;
    }
    db.prepare('UPDATE import_batches SET added = ? WHERE id = ?').run(added, batchId);
    applyRules(db, { importBatchId: batchId });
    const saved = applyBalance(db, { batchId, accountId: plan.account.id, balance: plan.balance, typed: balance });
    return { batch_id: Number(batchId), added, balance_saved: saved };
  })();
}

export function listImports(db) {
  return db
    .prepare(
      `SELECT b.id, b.filename, b.format, b.account_id, b.rows_in_file, b.added, b.first_date, b.last_date, b.created_at,
              (SELECT COUNT(*) FROM transactions t WHERE t.import_batch_id = b.id) AS still_present,
              EXISTS (SELECT 1 FROM balance_entries e WHERE e.import_batch_id = b.id) AS set_balance
         FROM import_batches b ORDER BY b.id DESC`
    )
    .all();
}

/** Removes everything a batch added, and puts the balance back as it was. */
export function undoImport(db, batchId) {
  return db.transaction(() => {
    const balances = undoBalances(db, Number(batchId));
    const removed = db.prepare('DELETE FROM transactions WHERE import_batch_id = ?').run(Number(batchId)).changes;
    const existed = db.prepare('DELETE FROM import_batches WHERE id = ?').run(Number(batchId)).changes;
    return existed ? { removed, balance_restored: balances > 0 } : null;
  })();
}

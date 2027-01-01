/**
 * Reads the transactions in a PDF statement. No AI and no bank-by-bank
 * templates: it works from where the words sit on the page (see
 * public/pdf-text.js, which turns the PDF into words) and then proves the
 * result with arithmetic.
 *
 * Statements print the same facts in many ways: a minus sign, a "Withdrawals"
 * heading, or a separate column can all mean money out. So each way is tried,
 * and the one where
 *
 *     opening balance + every row = closing balance
 *
 * to the cent is used. When none adds up, the statement is marked as not
 * ready, and nothing is imported until a person has corrected or checked it.
 *
 * Amounts in rows are money in positive, as everywhere in the importer.
 * Opening and closing balances are as people say them: what you have in a bank
 * account, what you owe on a card.
 */
import { ImportError } from './importError.js';

export const STATEMENT_FORMAT = 'pdf_statement';
const PDF_TEXT = '%STATEMENT-TEXT 1\n'; // as written by public/pdf-text.js
const MAX_ROWS = 5000;
const MAX_WORDS = 400_000;
const MAX_LINE_WORDS = 300;

export const isStatementText = (content) => content.startsWith(PDF_TEXT);

const BANKS = [
  ['Chase', /\bchase\.com|jpmorgan chase/i, /chase/i],
  ['Bank of America', /bankofamerica\.com|bank of america, n\.?a/i, /bank of america|bofa/i],
  ['Wells Fargo', /wellsfargo\.com|wells fargo bank/i, /wells fargo/i],
  ['Capital One', /capitalone\.com|capital one, n\.?a/i, /capital one/i],
  ['American Express', /americanexpress\.(com|ca)/i, /american express|amex/i],
  ['Citi', /\bciti(bank|cards)?\.com|citibank, n\.?a/i, /citi/i],
  ['Discover', /discover\.com|discover bank/i, /discover/i],
  ['Apple Card', /card\.apple\.com|apple card/i, /apple|goldman/i],
  ['U.S. Bank', /usbank\.com|u\.s\. bank national/i, /u\.?\s?s\.? bank/i],
  ['PNC', /\bpnc\.com|pnc bank/i, /pnc/i],
  ['TD Bank', /\btd(bank)?\.com|td bank, n\.?a/i, /\btd\b/i],
  ['Truist', /truist\.com/i, /truist/i],
  ['Ally', /\bally\.com|ally bank/i, /\bally\b/i],
  ['Navy Federal', /navyfederal\.org/i, /navy federal/i],
  ['USAA', /usaa\.com/i, /usaa/i],
  ['Huntington', /huntington\.com/i, /huntington/i],
  ['Barclays', /barclay(s|card)(us)?\.(com|co\.uk)/i, /barclay/i],
  ['Synchrony', /synchrony(bank)?\.com|mysynchrony/i, /synchrony|syncb/i],
];

// ---------------------------------------------------------------------------
// Words and lines

const clean = (s) => s.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u00a0\u2000-\u200b\u202f]/g, ' ');

/** The stored text -> lines of words, top to bottom: { page, y, h, words: [{ s, x0, x1 }] }. */
function readLines(content) {
  let pages;
  try {
    pages = JSON.parse(content.slice(PDF_TEXT.length));
  } catch {
    throw new ImportError('This statement could not be read. Choose the PDF again.');
  }
  if (!Array.isArray(pages)) throw new ImportError('This statement could not be read. Choose the PDF again.');
  const lines = [];
  let budget = MAX_WORDS;
  pages.forEach((page, n) => {
    const pieces = (Array.isArray(page) ? page : [])
      .filter((p) => Array.isArray(p) && p.slice(0, 4).every(Number.isFinite) && typeof p[4] === 'string')
      // Chase marks its sections with invisible "*start*..." notes.
      .filter((p) => !/^\s*\*(start|end)\*/i.test(p[4]))
      .map(([x, y, w, h, s]) => ({ x, y, w, h: h || 8, s: clean(s.slice(0, 1000)) }))
      .sort((a, b) => a.y - b.y || a.x - b.x);
    let line = null;
    const pageLines = [];
    for (const p of pieces) {
      if (!line || p.y - line.y > Math.max(1.5, Math.min(p.h, line.h) * 0.4)) {
        line = { page: n, y: p.y, h: p.h, pieces: [] };
        pageLines.push(line);
      }
      line.pieces.push(p);
      line.h = Math.max(line.h, Math.min(p.h, line.h * 1.5));
    }
    for (const l of pageLines) {
      const words = toWords(l.pieces).slice(0, MAX_LINE_WORDS);
      budget -= words.length;
      if (budget < 0) throw new ImportError('This PDF has far more text than a statement.');
      if (words.length) lines.push({ page: n, y: l.y, h: l.h, words });
    }
  });
  return lines;
}

function toWords(pieces) {
  const words = [];
  let joinable = false;
  const drawn = [];
  for (const p of [...pieces].sort((a, b) => a.x - b.x)) {
    // Some PDFs make bold text by printing it twice, a hair apart.
    if (drawn.slice(-3).some((d) => d.s === p.s && Math.abs(d.x - p.x) < 1)) continue;
    drawn.push(p);
    const per = p.w / (p.s.length || 1);
    let first = true;
    for (const m of p.s.matchAll(/\S+/g)) {
      const x0 = p.x + m.index * per;
      const x1 = x0 + m[0].length * per;
      const last = words.at(-1);
      if (first && joinable && m.index === 0 && last && x0 - last.x1 < p.h * 0.05 && x0 - last.x1 > -p.h * 0.5) {
        last.s += m[0];
        last.x1 = x1;
      } else words.push({ s: m[0], x0, x1 });
      first = false;
    }
    joinable = !/\s$/.test(p.s);
  }
  return words.filter((w) => !/^[._·…]{2,}$/.test(w.s)).map((w) => ({ ...w, s: w.s.replace(/\.{4,}/g, '') })).filter((w) => w.s);
}

// ---------------------------------------------------------------------------
// Amounts

const AMOUNT = /^([-+=(]*)\s*[$£€]?\s*([-+]?)\s*(\d{1,3}(?:,\d{3})+|\d*)\.(\d{2})(\)?)(-?)(CR|DR|OD)?$/i;
const AMOUNT_COMMA = /^([-+=(]*)\s*[$£€]?\s*([-+]?)\s*(\d{1,3}(?:\.\d{3})+|\d+),(\d{2})(\)?)(-?)€?(CR|DR|OD)?$/i;

/** "-$1,234.56", "(12.00)", "12.00-", "12.00CR" -> { cents, neg, mark } or null. */
function readAmount(s, comma) {
  const m = (comma ? AMOUNT_COMMA : AMOUNT).exec(s);
  if (!m) return null;
  const whole = m[3].replace(/[.,]/g, '');
  if (whole.length > 10) return null;
  return {
    cents: Number(whole || 0) * 100 + Number(m[4]),
    neg: m[1].includes('-') || m[2] === '-' || (m[1].includes('(') && m[5] === ')') || m[6] === '-',
    mark: m[7] ? m[7].toUpperCase().replace('OD', 'DR') : null,
  };
}

/** Joins "-", "$" and "CR" printed apart from their number, and reads every amount. */
function markAmounts(lines) {
  let dots = 0;
  let commas = 0;
  for (const l of lines) {
    for (const w of l.words) {
      if (/\d\.\d{2}\)?-?$/.test(w.s)) dots++;
      else if (/\d,\d{2}\)?-?€?$/.test(w.s)) commas++;
    }
  }
  const comma = commas > dots;
  for (const l of lines) {
    const out = [];
    for (let i = 0; i < l.words.length; i++) {
      let w = l.words[i];
      let j = i;
      while (/^([-+=(]|[-+=(]*[$£€])$/.test(w.s) && l.words[j + 1] && l.words[j + 1].x0 - w.x1 < 90
        && (/^([-+(]?[$£€]?)$/.test(l.words[j + 1].s) || readAmount(w.s + l.words[j + 1].s, comma))) {
        w = { s: w.s + l.words[j + 1].s, x0: w.x0, x1: l.words[j + 1].x1 };
        j++;
      }
      let amount = readAmount(w.s, comma);
      if (!amount) {
        out.push(l.words[i]);
        continue;
      }
      i = j;
      const next = l.words[i + 1];
      if (next && next.x0 - w.x1 < l.h * 1.5 && /^(CR|DR|OD|-)$/i.test(next.s)) {
        amount = readAmount(w.s + next.s, comma) ?? amount;
        w = { ...w, x1: next.x1 };
        i++;
      }
      out.push({ ...w, amount });
    }
    l.words = out;
    // Where each word starts in the line's text, to get from a phrase back to its place.
    l.text = '';
    for (const w of out) {
      if (l.text) l.text += ' ';
      w.at = l.text.length;
      l.text += w.s;
    }
  }
}

const signed = (a) => (a.neg || a.mark === 'DR' ? -a.cents : a.cents);

// ---------------------------------------------------------------------------
// Dates

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const monthNo = (s) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
const END = '(?![\\w/])';
const DATE_FORMS = [
  [new RegExp(`^(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})${END}`), (m) => ({ y: +m[1], m: +m[2], d: +m[3] })],
  [new RegExp(`^(\\d{1,2})([/.-])(\\d{1,2})\\2(\\d{4}|\\d{2})\\*?${END}`), (m, dayFirst) => {
    const [a, b] = [+m[1], +m[3]];
    const swap = a > 12 || (b <= 12 && (dayFirst || m[2] === '.'));
    return { y: year(m[4]), m: swap ? b : a, d: swap ? a : b };
  }],
  [new RegExp(`^(\\d{1,2})([/-])(\\d{1,2})\\*?${END}`), (m, dayFirst) => {
    const [a, b] = [+m[1], +m[3]];
    const swap = a > 12 || (b <= 12 && dayFirst);
    return { y: null, m: swap ? b : a, d: swap ? a : b };
  }],
  [new RegExp(`^${MONTH}[ -]?(\\d{1,2})(?:st|nd|rd|th)?(?:,? ?'?(\\d{4})|, ?'?(\\d{2}))?${END}`, 'i'), (m) => ({ y: year(m[3] ?? m[4]), m: monthNo(m[1]), d: +m[2] })],
  [new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?[ -]?${MONTH}(?:,?[ -]?'?(\\d{4}|\\d{2}))?${END}`, 'i'), (m) => ({ y: year(m[3]), m: monthNo(m[2]), d: +m[1] })],
];
const year = (s) => (s == null ? null : s.length === 2 ? 2000 + +s : +s);

/** The date at the very start of `text`, as { y (or null), m, d, length }. */
function dateAt(text, dayFirst) {
  for (const [re, read] of DATE_FORMS) {
    const m = re.exec(text);
    if (!m) continue;
    const r = read(m, dayFirst);
    if (r.m >= 1 && r.m <= 12 && r.d >= 1 && r.d <= 31 && (r.y == null || (r.y > 1970 && r.y < 2100))) return { ...r, length: m[0].length };
  }
  return null;
}

function datesIn(text, dayFirst) {
  const found = [];
  for (let i = 0; i < text.length; i++) {
    if (i && /[\w/.-]/.test(text[i - 1])) continue;
    const d = dateAt(text.slice(i), dayFirst);
    if (!d) continue;
    found.push({ ...d, at: i });
    i += d.length - 1;
  }
  return found;
}

function iso(y, m, d) {
  const s = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== s ? null : s;
}
const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** The year that puts a month and day on or before `end` (a few days late is fine). */
const withYear = (d, end) => {
  if (d.y) return iso(d.y, d.m, d.d);
  const y = +end.slice(0, 4);
  const near = [y + 1, y, y - 1].map((n) => iso(n, d.m, d.d)).filter((s) => s && days(end, s) <= 10);
  return near[0] ?? iso(y, d.m, d.d);
};

function usesDayFirst(lines) {
  let day = 0;
  let month = 0;
  for (const l of lines) {
    for (const m of l.text.matchAll(/(?<![\d/.-])(\d{1,2})[/-](\d{1,2})(?:[/-]\d{2,4})?(?![\d/-])/g)) {
      if (+m[1] > 12 && +m[1] <= 31 && +m[2] <= 12) day++;
      else if (+m[2] > 12 && +m[2] <= 31 && +m[1] <= 12) month++;
    }
  }
  if (day !== month) return day > month;
  return lines.some((l) => /£|\bsort code\b|\biban\b|\bbsb\b/i.test(l.text));
}

/** When the statement runs from and to: { start (or null), end } or null. */
function readPeriod(lines, dayFirst, filename) {
  const ranges = [];
  // The first pages come first: later ones may date a rewards program or an offer.
  for (const page of new Set(lines.map((l) => l.page))) {
    const own = lines.filter((l) => l.page === page);
    const texts = own.flatMap((l, i) => (own[i + 1] ? [l.text, `${l.text} ${own[i + 1].text}`] : [l.text]));
    for (const t of texts) {
      const found = datesIn(t, dayFirst);
      for (let i = 1; i < found.length; i++) {
        const [a, b] = [found[i - 1], found[i]];
        if (!b.y || !/^\s*(-|to|thru|through|and|until|ending)\s*$/i.test(t.slice(a.at + a.length, b.at))) continue;
        const end = iso(b.y, b.m, b.d);
        const start = end && withYear(a, end);
        if (start && days(start, end) >= 5 && days(start, end) <= 200) {
          ranges.push({ start, end, page, sure: /statement period|opening|billing|cycle|closing|\bfor\b|through|date range/i.test(t) });
        }
      }
    }
    const sure = ranges.find((r) => r.page === page && r.sure);
    if (sure) return { start: sure.start, end: sure.end };
    for (const re of [/(statement|billing|cycle)\s+(closing\s+|ending\s+|end\s+)?date|closing\s+date|statement\s+(ending|ended|for|as of)/i, /(ending|closing|new)\s+balance\s+(on|as of)/i]) {
      for (const t of texts) {
        const m = re.exec(t);
        const d = m && datesIn(t.slice(m.index), dayFirst).find((x) => x.y);
        const end = d && iso(d.y, d.m, d.d);
        if (end) return { start: null, end };
      }
    }
  }
  if (ranges.length) return { start: ranges[0].start, end: ranges[0].end };
  const named = /(20\d{2})[-_ ]?([01]\d)[-_ ]?([0-3]\d)/.exec(filename);
  const end = named && iso(+named[1], +named[2], +named[3]);
  return end ? { start: null, end } : null;
}

// ---------------------------------------------------------------------------
// Headings and columns

const HEADING_WORDS = new Set(`a account accounts ach activity added additions adjustment adjustments advance advances all amount and atm automatic
 balance bank banking bill billed branch card cards cash charge charged charges check checking checks cheque cheques counter credit credits customer
 date debit debits deposit deposits detail details direct earned electronic fee fees finance for from history in instant interest item items
 machine made membership misc miscellaneous mobile money new number of on online other out paid payment payments period point pos posted purchase
 purchases received recurring refund refunds returns sale savings service standard statement substitute subtraction subtractions teller the this to
 transaction transactions transfer transfers wire withdrawal withdrawals your`.split(/\s+/));

/** What a heading says about the rows under it: 'in', 'out', 'pay', 'none', 'skip', or undefined when it is not a heading. */
function headingOf(line) {
  const text = line.words.filter((w) => !w.amount).map((w) => w.s).join(' ');
  const t = text.replace(/^.*:\s+(?=\S)/, '').replace(/\(?\bcont(inued|'d|\.)?\)?/gi, '').replace(/[^a-z\s]/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const words = t.split(' ');
  if (!t || words.length > 10) return undefined;
  if (/daily\b.*\bbalances?\b|balances? (by|for each) da(y|te)|year to date|interest (charge )?calculation|interest rates?\b|(fee|overdraft|account|activity|balance|rewards?|points) summary|summary of|payment information|payment coupon|days in (billing|statement)/.test(t)) {
    return { says: 'skip', daily: /daily/.test(t) };
  }
  if (/^sub ?total|^totals?\b/.test(t) || /balance (forward|brought|carried)|(beginning|ending|opening|closing|previous|new|statement) balance/.test(t)) return undefined;
  if (!words.every((w) => HEADING_WORDS.has(w))) return undefined;
  const checks = /\bche(ck|que)s?\b/.test(t) && !/checking/.test(t);
  const says = /interest charge|finance charge|purchase|advance|balance transfer|withdrawal|subtraction|money out|transfers? out/.test(t) ? 'out'
    : /deposit|addition|money in|transfers? in|interest (paid|earned|added)|refund|returns/.test(t) ? 'in'
      : /(electronic|online|bill|automatic) payments?/.test(t) ? 'out'
        : /payment/.test(t) ? 'pay'
          : /debit|check|cheque|\bfees?\b|charge|\batm\b/.test(t) && !/checking/.test(t) ? 'out'
            : /credits/.test(t) ? 'in'
              : /transactions?|activity|history/.test(t) ? 'none' : undefined;
  return says && { says, checks: checks && says === 'out' && !/withdrawal|debit|purchase/.test(t) };
}

/** Words that sit together, separated from the rest by a wide gap. */
function cellsOf(line) {
  const cells = [];
  for (const w of line.words) {
    const last = cells.at(-1);
    if (last && w.x0 - last.x1 < line.h * 0.75) {
      last.text += ` ${w.s}`;
      last.x1 = w.x1;
    } else cells.push({ text: w.s, x0: w.x0, x1: w.x1 });
  }
  return cells;
}

/** A table's column titles: [{ role, x0, x1 }] or null. */
function columnsOf(line, dayFirst) {
  if (line.words.some((w) => w.amount) || dateAt(line.text, dayFirst) || line.words.length > 16) return null;
  const cols = cellsOf(line).map(({ text, x0, x1 }) => {
    const t = text.toLowerCase();
    const isIn = /deposit|addition|credit|(money|paid|payments?) in\b|^payments?$/.test(t);
    const isOut = /withdraw|subtraction|debit|(money|paid|payments?) out\b|^(charges|purchases)$/.test(t);
    const role = /balance/.test(t) ? 'balance'
      : isIn && isOut ? 'amount'
        : isIn ? 'in'
          : isOut ? 'out'
            : /amount|^\(?(\$|usd|£|€)\)?$/.test(t) ? 'amount'
              : /description|details?$|payee|merchant|particulars|narrative|^transactions?$|activity/.test(t) ? 'text'
                : /check|cheque|serial/.test(t) ? 'check'
                  : /reference|\bref\b|number|\bno\b|#|account/.test(t) ? 'number'
                    : /date|posted|^trans|^post|^day$/.test(t) ? 'date' : null;
    return { role, x0, x1 };
  });
  const has = (r) => cols.filter((c) => c.role === r).length;
  const money = has('amount') + has('in') + has('out') + has('balance');
  if (!money || has('balance') > 1 || has('amount') > 1 || has('in') > 1 || has('out') > 1) return null;
  if (!has('date') && !has('text') && !(has('in') && has('out'))) return null;
  return cols.filter((c) => c.role);
}

const nearest = (cols, w) => cols.reduce((best, c) => {
  const gap = Math.min(Math.abs(c.x1 - w.x1), Math.abs(c.x0 - w.x0), Math.abs((c.x0 + c.x1) / 2 - (w.x0 + w.x1) / 2));
  return !best || gap < best.gap ? { c, gap } : best;
}, null)?.c;

// ---------------------------------------------------------------------------
// Rows

const NOT_A_ROW = /^(sub)?-?\s?totals?\b|\b(beginning|opening|starting|previous|ending|closing|statement|available|daily|new) (ledger |statement |account )?balance\b|\bbalance (brought |carried )?forward\b|^balance$|\bpayment due\b|\bminimum (payment|amount)\b|\bpage \d+ of \d+/i;

/** The dates at the start of these words: how many words they take, and the first date. */
function leadingDates(words, dayFirst) {
  let used = 0;
  let date = null;
  for (let n = 0; n < 2; n++) {
    const text = words.slice(used, used + 4).map((w) => w.s).join(' ');
    const d = dateAt(text, dayFirst);
    if (!d) break;
    let length = -1;
    let k = used;
    while (k < words.length && length + 1 + words[k].s.length <= d.length) length += 1 + words[k++].s.length;
    if (length < d.length && !(k < words.length && /^\*?$/.test(words[k].s))) {
      // The date ends inside a word ("11/05*"): take that word too.
      if (k < words.length && length + 1 + words[k].s.length <= d.length + 1) k++;
      else break;
    }
    if (k === used) break;
    date ??= d;
    used = k;
  }
  return date && { used, date };
}

const isNumber = (s) => /^[#*xX\d^-]*\d[\d*^-]*$/.test(s);

/** How many words a check or reference number at the front takes, with marks such as "*" and "^". */
function leadingNumber(words, dayFirst) {
  if (!words[0] || words[0].amount || !isNumber(words[0].s.replace(/^[A-Z]{1,4}(?=\d)/i, '')) || leadingDates(words, dayFirst)) return 0;
  let n = 1;
  while (/^[*^]+$/.test(words[n]?.s)) n++;
  return n;
}

/** Splits a line that lists several rows side by side, as check lists do. */
function sideBySide(words, dayFirst) {
  const starts = [0];
  for (let i = 1; i < words.length - 1; i++) {
    if (!words[i - 1].amount || words[i].amount) continue;
    const rest = words.slice(i, i + 12);
    if (leadingDates(rest.slice(leadingNumber(rest, dayFirst)), dayFirst)) starts.push(i);
  }
  return starts.map((s, n) => words.slice(s, starts[n + 1]));
}

/** Every line that could be a transaction, with what the page says about its direction. */
function findRows(lines, dayFirst) {
  const rows = [];
  let section = null;
  let cols = null;
  let last = null; // the row a following line may continue
  let waiting = null; // a dated line whose amount is on a later line

  const amountsAtEnd = (words, h) => {
    let i = words.length;
    while (i > 0 && !words[i - 1].amount && /^[*^†‡+]+$/.test(words[i - 1].s)) i--;
    const end = i;
    // An amount right behind a word belongs to the description ("EUR 45.00").
    while (i > 0 && words[i - 1].amount && (i === 1 || words[i - 2].amount || words[i - 1].x0 - words[i - 2].x1 > h * 0.55 || i === end)) i--;
    return { text: words.slice(0, i), amounts: words.slice(i, end) };
  };

  /** Which number is the transaction and which the running balance. */
  const assign = (amounts) => {
    const money = cols?.filter((c) => ['in', 'out', 'amount', 'balance'].includes(c.role)) ?? [];
    const out = { amount: null, balance: null, column: null, right: null };
    const placed = money.length ? amounts.map((w) => ({ w, role: nearest(money, w).role })) : [];
    if (placed.length && new Set(placed.map((p) => p.role)).size === placed.length) {
      for (const { w, role } of placed) {
        if (role === 'balance') out.balance = w.amount;
        else if (!out.amount || (!out.amount.cents && w.amount.cents)) Object.assign(out, { amount: w.amount, column: role === 'amount' ? null : role, right: w.x1 });
      }
      return out;
    }
    const first = amounts.find((w) => w.amount.cents) ?? amounts[0];
    Object.assign(out, { amount: first.amount, right: first.x1 });
    if (amounts.length > 1 && amounts.at(-1) !== first) out.balance = amounts.at(-1).amount;
    return out;
  };

  const describe = (words) => {
    const numbers = cols?.filter((c) => c.role === 'number' || c.role === 'check') ?? [];
    let check = null;
    const kept = words.filter((w) => {
      if (!/^[#*xX\d-]*\d[*\d-]*$/.test(w.s)) return true;
      const c = numbers.find((n) => (w.x0 + w.x1) / 2 > n.x0 - 6 && (w.x0 + w.x1) / 2 < n.x1 + 6);
      if (c) check ??= w.s.replace(/\D/g, '');
      return !c;
    });
    let text = kept.map((w) => w.s).join(' ').replace(/^[*^\s]+|\s+$/g, '').replace(/\s+/g, ' ');
    if (section?.checks && /^[#\d*^\s]*$/.test(text)) text = `Check ${check ?? text.replace(/\D/g, '')}`.trim();
    else if (check && /^(check|cheque)$/i.test(text)) text = `Check ${check}`;
    return { text, x: (kept[0] ?? words[0])?.x0 ?? null };
  };

  const add = (row) => {
    rows.push(row);
    last = row;
    waiting = null;
  };

  lines.forEach((line, n) => {
    const words = line.words;
    const below = (r) => r && r.page === line.page && line.y - r.y < line.h * 2.1;
    const dated = leadingDates(words.slice(leadingNumber(words, dayFirst)), dayFirst);

    if (!dated) {
      const wrapped = below(last) && last.textX != null && last.textX - last.dateX > 5 && Math.abs(words[0].x0 - last.textX) < 4;
      const heading = wrapped ? undefined : headingOf(line);
      const columns = columnsOf(line, dayFirst);
      if (columns) {
        cols = columns;
        if (section?.says === 'skip' && !section.daily && columns.some((c) => c.role === 'text')) section = null;
        last = waiting = null;
        return;
      }
      if (heading) {
        section = heading;
        last = waiting = null;
        return;
      }
      if (section?.says === 'skip') return;
      const { text, amounts } = amountsAtEnd(words, line.h);
      if (waiting && below(waiting) && amounts.length) {
        const a = assign(amounts);
        const more = describe(text);
        if (a.amount && !NOT_A_ROW.test(more.text)) {
          add({ ...waiting, ...a, n, y: line.y, text: [waiting.text, more.text].filter(Boolean).join(' ') });
        }
        return;
      }
      if (!amounts.length) {
        const r = waiting && below(waiting) ? waiting : below(last) ? last : null;
        if (r && Math.abs(words[0].x0 - r.textX) < 14 && r.extra < 2 && !NOT_A_ROW.test(line.text)) {
          r.text = `${r.text} ${line.text}`.trim();
          r.extra++;
          r.y = line.y;
        } else last = null;
        return;
      }
      // Some banks print the date only on the first row of each day.
      const a = assign(amounts);
      const d = describe(text);
      if (last && last.page === line.page && a.amount?.cents && d.text && !NOT_A_ROW.test(d.text)
        && Math.abs(d.x - last.textX) < 4 && (a.column || Math.abs(a.right - last.right) < 4)) {
        add({ ...a, n, page: line.page, y: line.y, date: last.date, dateX: last.dateX, text: d.text, textX: d.x, section, undated: true, extra: 0 });
      }
      return;
    }

    if (section?.says === 'skip') return;
    for (const part of sideBySide(words, dayFirst)) {
      const skip = leadingNumber(part, dayFirst);
      const when = leadingDates(part.slice(skip), dayFirst);
      if (!when) continue;
      const rest = part.slice(skip + when.used);
      let { text, amounts } = amountsAtEnd(rest, line.h);
      // Date, amount, description.
      if (!amounts.length && rest[0]?.amount && rest.length > 1) [text, amounts] = [rest.slice(1), [rest[0]]];
      const number = skip && section?.checks ? [part[0]] : [];
      const d = describe([...number, ...text]);
      const base = { n, page: line.page, y: line.y, date: when.date, dateX: part[0].x0, text: d.text, textX: d.x, section, undated: false, extra: 0 };
      const a = amounts.length ? assign(amounts) : null;
      if (NOT_A_ROW.test(d.text)) {
        last = waiting = null;
      } else if (a?.amount) {
        if (d.text) add({ ...base, ...a });
      } else if (d.text && (cols || section)) {
        waiting = { ...base, textX: d.x };
        last = null;
      }
    }
  });
  return rows.filter((r) => r.amount.cents).map((r) => ({ ...r, text: r.text.slice(0, 200) }));
}

// ---------------------------------------------------------------------------
// Opening and closing balances

const OPENING = /\b(beginning|opening|starting|previous|prior|last) (statement |ledger |account )?balance\b|\bbalance (brought )?forward\b|\bbalance (at|from|on|of) (your )?(last|previous) statement\b/gi;
const CLOSING = /(?<!(?:previous|prior|last|average|minimum) )\b(ending|closing|new|statement) (statement |ledger |account )?balance\b(?! (transfer|method|summary|subject|calculation))|\bbalance (carried forward|this statement)\b/gi;

function findBalances(lines) {
  const found = [];
  lines.forEach((line, n) => {
    for (const [kind, re] of [['opening', OPENING], ['closing', CLOSING]]) {
      for (const m of line.text.matchAll(re)) {
        const first = line.words.findIndex((w) => w.at + w.s.length > m.index);
        let end = first;
        while (end < line.words.length && line.words[end].at < m.index + m[0].length) end++;
        const label = { x0: line.words[first].x0, x1: line.words[end - 1].x1 };
        let value = line.words.slice(end, end + 9).find((w) => w.amount);
        // Another label in between means that number belongs to it.
        if (value && /\b(balance|due|payment|deposits?|withdrawals?|limit|credit)\b/i.test(line.text.slice(m.index + m[0].length, value.at))) value = null;
        // Otherwise the number is printed underneath.
        for (let k = n + 1; !value && k < lines.length && k <= n + 4; k++) {
          const l = lines[k];
          if (l.page !== line.page || l.y - line.y > line.h * 6) break;
          value = l.words.find((w) => w.amount && w.x1 > label.x0 - 12 && w.x0 < label.x1 + 12);
        }
        if (value) found.push({ kind, n, amount: value.amount, forward: /forward/i.test(m[0]) });
      }
    }
  });
  return found;
}

/** Interest and fees from a card's summary, for cards that print them only as totals. */
function findCharges(lines) {
  const out = {};
  for (const line of lines) {
    for (const [key, re] of [['interest', /\b(interest charged?|finance charges?)\b/i], ['fees', /\bfees( charged)?\b/i]]) {
      const m = re.exec(line.text);
      if (!m || out[key] || /year|calculation|20\d\d/i.test(line.text)) continue;
      const value = line.words.find((w) => w.amount && w.at > m.index);
      if (value?.amount.cents) out[key] = value.amount.cents;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Finding the reading that adds up

const WAYS = {
  running: (r) => r.run ?? null,
  column: (r, card) => (r.column ? (r.column === 'in') !== (r.amount.neg && (card || r.column === 'in')) ? 1 : -1 : null),
  section: (r, card) => {
    const says = r.section?.says === 'pay' ? (card ? 'in' : 'out') : r.section?.says;
    const credit = r.amount.mark === 'CR' || (card && r.amount.neg);
    if (says === 'in') return !card && (r.amount.neg || r.amount.mark === 'DR') ? -1 : 1;
    return says === 'out' ? (credit ? 1 : -1) : null;
  },
  printed: (r, card) => {
    if (r.amount.mark) return r.amount.mark === 'CR' ? 1 : -1;
    return r.amount.neg === card ? 1 : -1;
  },
};
const ORDER = Object.keys(WAYS);

/** Which way each row went according to the running balance next to it. */
function followRunningBalance(rows, opening) {
  const dates = rows.map((r) => r.iso);
  const newestFirst = dates.length > 1 && dates[0] > dates.at(-1);
  const seq = newestFirst ? [...rows].reverse() : rows;
  let before = opening ?? null;
  for (const r of seq) {
    r.run = null;
    const now = r.balance ? signed(r.balance) : null;
    if (now != null && before != null && Math.abs(now - before) === r.amount.cents) r.run = now > before ? 1 : -1;
    before = now;
  }
}

const unique = (list) => [...new Set(list)];

function solve({ rows, balances, card, charges, period }) {
  const value = (b) => (card ? (b.amount.neg || b.amount.mark === 'CR' ? -b.amount.cents : b.amount.cents) : signed(b.amount));
  const openings = unique(balances.filter((b) => b.kind === 'opening').map(value)).slice(0, 5);
  const closings = unique(balances.filter((b) => b.kind === 'closing').map(value)).slice(0, 8);
  if (!card) followRunningBalance(rows, openings[0]);

  const dated = rows.filter((r) => !r.undated);
  const inPeriod = (r) => !period || (r.iso <= addDays(period.end, 5) && days(r.iso, period.end) <= 100);
  const sets = [dated, rows, rows.filter(inPeriod), rows.filter((r) => r.section && r.section.says !== 'none'), dated.filter((r) => r.section && r.section.says !== 'none')]
    .filter((s, i, all) => s.length && all.findIndex((o) => o.length === s.length) === i);
  if (!sets.length) sets.push([]);
  const extras = [[]];
  if (card && period) {
    const line = (cents, text, type) => ({ iso: period.end, amount: { cents, neg: false, mark: null }, section: { says: 'out' }, text, type });
    const i = charges.interest && line(charges.interest, 'INTEREST CHARGED');
    const f = charges.fees && line(charges.fees, 'FEES CHARGED', 'FEE');
    if (i) extras.push([i]);
    if (f) extras.push([f]);
    if (i && f) extras.push([f, i]);
  }

  let best = null;
  for (const set of sets) {
    for (const way of card ? ORDER.slice(1) : ORDER) {
      const order = [way, ...ORDER.filter((w) => w !== way)];
      for (const extra of extras) {
        const list = [...set, ...extra].map((r) => {
          for (const w of order) {
            const s = WAYS[w](r, card);
            if (s) return { ...r, cents: s * r.amount.cents };
          }
          return { ...r, cents: r.amount.cents };
        });
        const moved = list.reduce((sum, r) => sum + r.cents, 0);
        for (const opening of openings.length ? openings : [null]) {
          for (const closing of closings.length ? closings : [null]) {
            const known = opening != null && closing != null;
            const off = known ? closing - (card ? opening - moved : opening + moved) : null;
            const answer = { rows: list, opening, closing, off };
            if (off === 0 && list.length) return answer;
            // Nothing adds up so far: keep the closest, without guessing at charges.
            if (!extra.length && (!best || (known && Math.abs(off) < Math.abs(best.off)))) best = answer;
          }
        }
      }
    }
  }
  return best;
}

/** Statements often cover several accounts, one after the other. Returns line ranges. */
function splitAccounts(lines, balances) {
  const starts = [0];
  let opening = null;
  let closing = null;
  for (const b of balances) {
    const v = signed(b.amount);
    if (b.kind === 'closing') closing = v;
    else if (opening == null) opening = v;
    else if (closing != null && v !== opening && v !== closing && !b.forward) {
      starts.push(b.n);
      opening = v;
      closing = null;
    }
  }
  return starts.map((from, i) => ({ from, to: starts[i + 1] ?? lines.length }));
}

// ---------------------------------------------------------------------------
// Who, and which account

const has = (text, re) => (re.test(text) ? 1 : 0);
function looksLikeCard(text) {
  const card = 3 * has(text, /minimum (payment|amount)( due)?/i) + 2 * has(text, /credit limit|credit line|credit access line/i) + has(text, /new balance/i) + has(text, /card ?member|credit card statement/i);
  const bank = 4 * has(text, /(beginning|opening) balance/i) + 2 * has(text, /withdrawals/i) + has(text, /\b(checking|savings) (account|summary)/i);
  return card > bank;
}

function findBank(lines, filename) {
  const counts = BANKS.map(([name, site, match]) => ({ name, match, n: lines.reduce((sum, l) => sum + has(l.text, site), 0) }));
  const top = counts.reduce((a, b) => (b.n > a.n ? b : a));
  if (top.n) return top;
  // No web address: a name at the top of the first page, or in the file's own name.
  const head = `${lines.filter((l) => l.page === 0).slice(0, 12).map((l) => l.text).join('\n')}\n${filename}`;
  return counts.find((c) => new RegExp(`(?<![a-z])(${c.match.source})(?![a-z])`, 'i').test(head)) ?? null;
}

function findLast4(lines) {
  for (const l of lines) {
    const m = /\b(?:account|acct|card)\b\.?\s*(?:number|no\.?|#|num)?\s*(?:ending\s*(?:in|with)?)?\s*[:#-]*\s*((?:[\dxX*•.-]+[ ]?){1,6})/i.exec(l.text);
    const digits = m?.[1].replace(/[^\d]/g, '') ?? '';
    if (digits.length >= 4 && /\d{4}\D*$/.test(m[1].trim()) && !/^(\d)\1+$/.test(digits)) return digits.slice(-4);
  }
  return null;
}

// ---------------------------------------------------------------------------

/**
 * Reads statement text. `part` picks an account when the PDF covers several;
 * `isCard` overrides the guess about what kind of account it is for.
 */
export function readStatement(content, { filename = '', part = 0, isCard = null } = {}) {
  const lines = readLines(content);
  markAmounts(lines);
  const all = lines.map((l) => l.text).join('\n');
  const dayFirst = usesDayFirst(lines);
  const card = isCard ?? looksLikeCard(all);
  const stated = readPeriod(lines, dayFirst, filename);
  const found = findRows(lines, dayFirst);
  // No labelled statement date: a date on the first page that fits every row,
  // or rows that carry a year, will do. Otherwise assume the latest possible
  // year, and say so.
  const fits = (e) => found.every((r) => days(withYear(r.date, e) ?? e, e) <= 70);
  const printed = stated ? null : lines.filter((l) => l.page === 0).flatMap((l) => datesIn(l.text, dayFirst))
    .map((d) => d.y && iso(d.y, d.m, d.d)).find((d) => d && found.length && fits(d));
  const own = found.filter((r) => r.date.y).map((r) => iso(r.date.y, r.date.m, r.date.d)).filter(Boolean).sort();
  const period = stated ?? (printed ? { start: null, end: printed } : own.length ? { start: null, end: own.at(-1) } : null);
  const end = period?.end ?? new Date().toISOString().slice(0, 10);
  const rows = found.map((r) => ({ ...r, iso: withYear(r.date, end) })).filter((r) => r.iso);
  if (rows.length > MAX_ROWS) throw new ImportError(`This PDF has more than ${MAX_ROWS} transactions, which is too many for one statement.`);

  const balances = findBalances(lines);
  const charges = card ? findCharges(lines) : {};
  let ranges = card ? [{ from: 0, to: lines.length }] : splitAccounts(lines, balances);
  const within = (list, r) => list.filter((x) => x.n >= r.from && x.n < r.to);
  if (ranges.length > 1) {
    const busy = ranges.filter((r) => within(rows, r).length);
    ranges = busy.length ? busy : ranges.slice(0, 1);
  }
  const index = Math.min(Math.max(0, Math.trunc(Number(part)) || 0), ranges.length - 1);
  const range = ranges[index];
  const answer = solve({ rows: within(rows, range), balances: within(balances, range), card, charges, period });

  const bank = findBank(lines, filename);
  // An account's number is printed above its opening balance, below the previous account's rows.
  const above = index ? within(rows, ranges[index - 1]).at(-1)?.n ?? 0 : 0;
  const out = {
    format: STATEMENT_FORMAT,
    bank: bank?.name ?? null,
    bank_match: bank?.match ?? null,
    is_card: card,
    account_hint: findLast4(ranges.length > 1 ? lines.slice(above, range.to) : lines),
    rows: answer.rows.map((r) => ({ date: r.iso, amount_cents: r.cents, description: r.text, bank_category: null, bank_type: r.type ?? null })),
    skipped_lines: [],
    statement: {
      opening_cents: answer.opening,
      closing_cents: answer.closing,
      start: period?.start ?? null,
      end: period?.end ?? null,
      year_unknown: !period,
      edited: false,
      part: index,
      parts: ranges.length,
    },
  };
  return finish(out);
}

/** Works out whether the statement adds up, and the balance it leaves. */
function finish(parsed) {
  const s = parsed.statement;
  const sum = (sign) => parsed.rows.reduce((t, r) => (Math.sign(r.amount_cents) === sign ? t + Math.abs(r.amount_cents) : t), 0);
  s.in_cents = sum(1);
  s.out_cents = sum(-1);
  const moved = s.in_cents - s.out_cents;
  const known = s.opening_cents != null && s.closing_cents != null;
  s.off_by_cents = known ? s.closing_cents - (s.opening_cents + (parsed.is_card ? -moved : moved)) : null;
  s.adds_up = s.off_by_cents === 0;
  // Ready to import as it is: it adds up, and the dates are certain.
  s.ready = s.adds_up && !s.year_unknown;
  const last = parsed.rows.reduce((d, r) => (r.date > d ? r.date : d), '');
  const first = parsed.rows.reduce((d, r) => (r.date < d ? r.date : d), last);
  const date = s.end ?? last;
  parsed.balance = s.closing_cents == null || !date ? null : {
    amount_cents: s.closing_cents,
    date,
    convention: parsed.is_card ? 'owed' : 'signed',
    daily: s.opening_cents != null && first && s.adds_up
      ? [{ date: addDays(s.start && s.start < first ? s.start : first, -1), amount_cents: s.opening_cents }] : [],
  };
  return parsed;
}

const cents = (value, what) => {
  if (value == null || String(value).trim() === '') return null;
  const v = String(value).replace(/[$£€,\s]/g, '');
  if (!/^-?\d{1,10}(\.\d{1,2})?$/.test(v)) throw new ImportError(`${what} must be an amount like 1250 or 1250.75.`);
  return Math.round(Number(v) * 100);
};

/**
 * Puts a person's corrections in place of what was read: `opening` and
 * `closing` balances, and the full list of `rows` ({ date, description,
 * amount }, money in positive).
 */
export function correctStatement(parsed, { opening, closing, rows } = {}) {
  if (rows !== undefined) {
    if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw new ImportError('The corrected rows could not be read.');
    parsed.rows = rows.map((r, i) => {
      const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(r?.date ?? ''));
      const when = date && iso(+date[1], +date[2], +date[3]);
      const description = String(r?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const amount = cents(r?.amount, `The amount in row ${i + 1}`);
      if (!when) throw new ImportError(`Row ${i + 1} needs a date.`);
      if (!description) throw new ImportError(`Row ${i + 1} needs a description.`);
      if (!amount) throw new ImportError(`Row ${i + 1} needs an amount.`);
      const before = parsed.rows.find((o) => o.date === when && o.description === description);
      return { date: when, amount_cents: amount, description, bank_category: null, bank_type: before?.bank_type ?? null };
    });
    parsed.statement.edited = true;
    parsed.statement.year_unknown = false; // they have seen and kept every date
  }
  if (opening !== undefined) parsed.statement.opening_cents = cents(opening, 'The opening balance');
  if (closing !== undefined) parsed.statement.closing_cents = cents(closing, 'The closing balance');
  return finish(parsed);
}

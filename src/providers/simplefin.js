/**
 * SimpleFIN Bridge: the person links their banks on SimpleFIN's site and
 * pastes one setup token here. Protocol: https://www.simplefin.org/protocol.html
 *
 * This is the only file that talks to SimpleFIN. It turns answers into the
 * shape src/services/bankFeeds.js saves, so another service like it needs a
 * file like this one and nothing else:
 *
 *   id, label, links, requestsPerDay, windowDays
 *   claim(pasted) -> secret
 *   fetchAccounts(secret, { from, to, balancesOnly }) -> { accounts, problems }
 *   explain(code, message) -> { title, action, link, link_label }
 *
 * The access address holds a name and password that open the person's bank
 * data. It must never reach a log, an error message or a browser, so requests
 * carry it in a header (fetch puts the address in some of its errors).
 *
 * No Node-only imports: this also runs on Cloudflare and in the browser demo.
 */

export class FeedError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = 'FeedError';
    this.code = code;
    this.status = status;
  }
}

// The protocol names bridge.simplefin.org, but since at least December 2026
// that address sends every page to this one's home page.
const SITE = 'https://beta-bridge.simplefin.org';
const LINKS = {
  site: SITE,
  create: `${SITE}/simplefin/create`,
  banks: `${SITE}/search-institutions`,
};

const TIMEOUT_MS = 90_000; // SimpleFIN can take most of a minute when it asks many banks
const MAX_REDIRECTS = 3;
const MAX_TOKEN_LENGTH = 4000;

/** Only SimpleFIN's own servers, over https: a pasted token must not be able to send this app anywhere else. */
function trustedUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.port) return null;
  return host === 'simplefin.org' || host.endsWith('.simplefin.org') ? url : null;
}

const accessAddress = (raw) => {
  const url = trustedUrl(raw);
  return url?.username && url.password ? url : null;
};

function decodeToken(token) {
  try {
    return atob(token.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return '';
  }
}

/** Text from a bank: one line, no control or direction characters, not too long. */
const clean = (v, max = 200) =>
  String(v ?? '')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** "-1,234.5" -> -123450. Works on the text, so no cent is lost to rounding. */
export function amountToCents(value) {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(String(value ?? '').replace(/,/g, '').trim());
  if (!m || !(m[2] || m[3])) return null;
  const digits = (m[3] ?? '').padEnd(3, '0');
  const cents = Number(m[2] || 0) * 100 + Number(digits.slice(0, 2)) + (Number(digits[2]) >= 5 ? 1 : 0);
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] === '-' && cents ? -cents : cents;
}

const time = (epoch) => {
  const n = Number(epoch);
  return Number.isFinite(n) && n > 0 && n < 1e11 ? new Date(n * 1000) : null;
};
// SimpleFIN stamps the bank's posting day in UTC.
const utcDay = (epoch) => time(epoch)?.toISOString().slice(0, 10) ?? null;

// Card networks' shop types, named the way bank files name their categories
// (BANK_CATEGORIES in src/services/imports.js). SimpleFIN sends them for some banks.
const SHOP_TYPES = [
  [3000, 3299, 'airfare'], [3351, 3441, 'car rental'], [3501, 3999, 'lodging'],
  [4111, 4131, 'transportation'], [4511, 4511, 'airfare'], [4722, 4722, 'travel'], [4784, 4789, 'transportation'],
  [4812, 4814, 'communications'], [4899, 4899, 'internet'], [4900, 4900, 'utilities'],
  [5200, 5261, 'home improvement'], [5300, 5399, 'merchandise'], [5411, 5499, 'groceries'],
  [5511, 5533, 'automotive'], [5541, 5542, 'gas'], [5611, 5699, 'merchandise'], [5712, 5722, 'home'], [5732, 5735, 'merchandise'],
  [5811, 5814, 'dining'], [5815, 5818, 'entertainment'], [5912, 5912, 'health care'], [5940, 5999, 'merchandise'],
  [6300, 6300, 'insurance'], [7011, 7011, 'lodging'], [7230, 7298, 'personal'], [7512, 7512, 'car rental'],
  [7523, 7549, 'transportation'], [7800, 7999, 'entertainment'], [8011, 8099, 'health care'],
  [8211, 8299, 'education'], [8398, 8398, 'gifts & donations'], [8661, 8661, 'gifts & donations'], [9311, 9399, 'government services'],
];
const shopType = (mcc) => {
  const n = Number(mcc);
  return SHOP_TYPES.find(([from, to]) => n >= from && n <= to)?.[2] ?? null;
};

function readTransaction(t) {
  const amount = amountToCents(t?.amount);
  const id = clean(t?.id, 200);
  if (!id || amount == null) return null;
  const pending = t.pending === true || !time(t.posted);
  return {
    id,
    date: utcDay(t.posted) ?? utcDay(t.transacted_at),
    authorized_date: utcDay(t.transacted_at),
    amount_cents: amount,
    description: clean(t.description, 300) || clean(t.payee, 300) || clean(t.memo, 300) || '(no description)',
    merchant_name: clean(t.payee, 120) || null,
    bank_category: clean(t.extra?.category, 80) || shopType(t.mcc),
    bank_type: ['6010', '6011'].includes(String(t.mcc)) ? 'ATM' : null,
    pending,
  };
}

/** SimpleFIN does not say what kind of account it is, so this is a guess the person confirms. */
export function guessKind({ name, institution, balance_cents: balance, holds_investments: invested }) {
  const words = `${name} ${institution ?? ''}`.toLowerCase();
  if (/\b(savings?|money market|certificate|cd)\b/.test(name.toLowerCase()) && !invested) return 'savings';
  if (/\bchecking\b/.test(words)) return 'checking';
  if (invested || /\b(brokerage|ira|roth|401 ?\(?k\)?|403 ?\(?b\)?|457|529|invest\w*|retirement|pension|stocks?|crypto|robinhood|vanguard|fidelity investments|coinbase|e\*trade)\b/.test(words)) return 'investment';
  if (/\b(mortgage|loans?|heloc|line of credit|lending|student|auto finance)\b/.test(words)) return 'loan';
  if (/\b(credit|cards?|visa|mastercard|amex|american express|platinum|sapphire|freedom|quicksilver|venture|rewards)\b/.test(words)) return 'credit_card';
  return balance < 0 ? 'credit_card' : 'checking';
}

const decimal = (v) => {
  const text = String(v ?? '').replace(/,/g, '').trim();
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(text) ? Number(text) : null;
};

/**
 * What an investment account holds. SimpleFIN sends this but its protocol does
 * not describe it, so anything unexpected is skipped. null = it sent no list,
 * which is not the same as an empty one. A cost of 0 means it is not known.
 */
function readHoldings(list, currency) {
  if (!Array.isArray(list)) return null;
  return list.flatMap((h) => {
    const value = amountToCents(h?.market_value);
    const code = String(h?.currency || currency || '').trim().toUpperCase();
    const symbol = clean(h?.symbol, 20);
    const name = clean(h?.description, 120) || symbol;
    if (value == null || !name || code !== currency) return [];
    const shares = decimal(h.shares);
    return [{ symbol, name, shares, price: shares > 0 && value > 0 ? value / 100 / shares : null, value_cents: value, cost_cents: amountToCents(h.cost_basis) || null }];
  });
}

function readAccount(a, banks) {
  const id = clean(a?.id, 200);
  if (!id) return null;
  const bank = banks.get(a.conn_id);
  // A currency can also be a web address standing for points or miles.
  const code = String(a.currency ?? 'USD').trim().toUpperCase();
  const account = {
    id,
    name: clean(a.name, 60) || 'Account',
    institution: clean(bank?.org_name || a.org?.name || bank?.name || a.conn_name, 60) || null,
    currency: /^[A-Z]{3}$/.test(code) ? code : null,
    balance_cents: amountToCents(a.balance),
    available_cents: amountToCents(a['available-balance']),
    balance_time: time(a['balance-date']),
    holds_investments: Array.isArray(a.holdings) && a.holdings.length > 0,
    holdings: readHoldings(a.holdings, code),
    transactions: (Array.isArray(a.transactions) ? a.transactions : []).map(readTransaction).filter(Boolean),
  };
  return { ...account, guessed_kind: guessKind(account) };
}

/**
 * What went wrong, one entry per bank or account. `kind` is 'sign_in' (only
 * the person can fix it), 'access' (the token no longer works) or 'other'.
 */
function readProblems(body, banks, accounts) {
  if (!Array.isArray(body.errlist)) {
    // Version 1 of the protocol sends plain sentences.
    return (Array.isArray(body.errors) ? body.errors : []).map((e) => ({ kind: 'other', message: clean(e) })).filter((e) => e.message);
  }
  return body.errlist.flatMap((e) => {
    const code = String(e?.code ?? '');
    if (code === 'gen.api') return []; // about how this app asks, not for the person
    const account = accounts.find((a) => a.id === e.account_id);
    const bank = banks.get(e.conn_id);
    return [{
      kind: code === 'con.auth' ? 'sign_in' : code === 'gen.auth' ? 'access' : 'other',
      name: clean(bank?.name || bank?.org_name || account?.name, 60) || null,
      account_id: account?.id ?? null,
      message: clean(e?.msg) || 'SimpleFIN could not update everything.',
    }];
  });
}

export function createSimpleFinClient({ fetchImpl = (...args) => globalThis.fetch(...args), timeoutMs = TIMEOUT_MS } = {}) {
  async function send(url, options) {
    let next = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res;
      try {
        res = await fetchImpl(next.toString(), { ...options, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        // The original error is dropped on purpose: it can name the address.
        throw new FeedError('FEED_UNAVAILABLE', 'Could not reach SimpleFIN. Check the internet connection and try again.');
      }
      if (res.status < 300 || res.status >= 400) return res;
      let target = res.headers.get('location');
      try {
        target = trustedUrl(new URL(target, next));
      } catch {
        target = null;
      }
      if (!target) break;
      next = target;
    }
    throw new FeedError('FEED_UNAVAILABLE', 'SimpleFIN gave an answer this app does not understand. Try again later.');
  }

  /** Turns what the person pasted into the access address to keep. A setup token works only once. */
  async function claim(pasted) {
    const token = String(pasted ?? '').replace(/\s+/g, '');
    if (!token) throw new FeedError('BAD_TOKEN', 'Paste the setup token from SimpleFIN first.', 400);
    if (token.length > MAX_TOKEN_LENGTH) throw new FeedError('BAD_TOKEN', 'That is too long to be a setup token. Copy it again from SimpleFIN.', 400);
    if (accessAddress(token)) return token; // someone who kept their access address can reuse it
    const url = trustedUrl(decodeToken(token));
    if (!url) {
      throw new FeedError('BAD_TOKEN', 'That does not look like a SimpleFIN setup token. It is one long line of letters and numbers. Copy all of it and paste it again.', 400);
    }
    const res = await send(url, { method: 'POST', headers: { 'Content-Length': '0' } });
    if (res.status === 403 || res.status === 404) {
      throw new FeedError(
        'TOKEN_USED',
        "This setup token was already used or has expired. Make a new one on SimpleFIN's site and paste it here. If you never used it yourself, also remove it there, because someone else may have.",
        409
      );
    }
    const address = res.ok ? (await res.text().catch(() => '')).trim() : '';
    if (!accessAddress(address)) {
      throw new FeedError('FEED_UNAVAILABLE', 'SimpleFIN did not accept the setup token. Make a new one there and try again.');
    }
    return address;
  }

  async function fetchAccounts(secret, { from = null, to = null, balancesOnly = false } = {}) {
    const base = accessAddress(secret);
    if (!base) throw new FeedError('FEED_ACCESS', 'SimpleFIN needs a new setup token.');
    const headers = {
      Accept: 'application/json',
      Authorization: `Basic ${btoa(`${decodeURIComponent(base.username)}:${decodeURIComponent(base.password)}`)}`,
    };
    const url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}/accounts`);
    url.searchParams.set('version', '2');
    if (balancesOnly) url.searchParams.set('balances-only', '1');
    else {
      url.searchParams.set('pending', '1');
      if (from) url.searchParams.set('start-date', String(Math.floor(from.getTime() / 1000)));
      if (to) url.searchParams.set('end-date', String(Math.floor(to.getTime() / 1000)));
    }
    const res = await send(url, { headers });
    if (res.status === 402) throw new FeedError('FEED_PAYMENT', 'Your SimpleFIN subscription has ended.');
    if (res.status === 401 || res.status === 403) throw new FeedError('FEED_ACCESS', 'SimpleFIN no longer accepts this connection.');
    const body = res.ok ? await res.json().catch(() => null) : null;
    if (!Array.isArray(body?.accounts)) throw new FeedError('FEED_UNAVAILABLE', 'SimpleFIN is having trouble right now. Try again later.');
    const banks = new Map((Array.isArray(body.connections) ? body.connections : []).map((c) => [c?.conn_id, c]));
    const accounts = body.accounts.map((a) => readAccount(a, banks)).filter(Boolean);
    const problems = readProblems(body, banks, accounts);
    if (problems.some((p) => p.kind === 'access')) throw new FeedError('FEED_ACCESS', 'SimpleFIN no longer accepts this connection.');
    return { accounts, problems };
  }

  return { ...SIMPLEFIN, claim, fetchAccounts };
}

export const SIMPLEFIN = Object.freeze({
  id: 'simplefin',
  label: 'SimpleFIN',
  links: LINKS,
  // They ask for 24 or fewer and turn off tokens that go far beyond it.
  requestsPerDay: 20,
  // 90 is the limit, but asking for more than 45 brings a warning.
  windowDays: 44,

  /** A stored error in plain words, with the one thing to do about it. */
  explain(code, message) {
    const site = { link: LINKS.site, link_label: "Open SimpleFIN's site" };
    if (code === 'FEED_BANK_SIGN_IN') {
      return {
        title: `${message || 'A bank'} needs you to sign in again`,
        action: "Sign in to it again on SimpleFIN's site. This page catches up by itself, and your other accounts keep updating.",
        ...site,
      };
    }
    if (code === 'FEED_ACCESS') {
      return { title: 'SimpleFIN needs a new setup token', action: "Make a new setup token on SimpleFIN's site and paste it above. Your accounts and history stay here.", link: LINKS.create, link_label: 'Get a setup token' };
    }
    if (code === 'FEED_PAYMENT') {
      return { title: 'Your SimpleFIN subscription has ended', action: "Renew it on SimpleFIN's site and updates start again by themselves.", ...site };
    }
    return { title: 'SimpleFIN could not update everything', action: message || 'It is tried again by itself.', ...site };
  },
});

/**
 * What kind of investment something is, and what a fund costs a year.
 *
 * Banks send a ticker and a name, rarely more. The kind is worked out from
 * those, and the person can correct it. Fees are only ever known numbers: from
 * the person, or from the short list below. Anything else stays "not known".
 *
 * No Node-only imports: this also runs on Cloudflare and in the browser demo.
 */

export const HOLDING_KINDS = {
  us_stock: 'US stock funds',
  intl_stock: 'International stock funds',
  company: 'Single companies',
  bond: 'Bonds',
  mixed: 'Mixed funds',
  real_estate: 'Real estate funds',
  crypto: 'Crypto',
  cash: 'Cash',
  other: 'Other',
};

/** When the fees below were last compared with published ones. */
export const FEES_CHECKED = '2026-12-30';

// Widely held US funds: yearly fee in percent, by kind. Update FEES_CHECKED with them.
const FUNDS = {
  us_stock: {
    VOO: 0.03, IVV: 0.03, SPY: 0.0945, VTI: 0.03, QQQ: 0.18, VUG: 0.03, VTV: 0.03, SPYM: 0.02, VGT: 0.09, IWF: 0.18, XLK: 0.08,
    IJH: 0.05, VIG: 0.04, SCHD: 0.06, QQQM: 0.15, IJR: 0.06, VO: 0.03, RSP: 0.2, ITOT: 0.03, IWD: 0.18, VYM: 0.04, IWM: 0.19,
    VB: 0.03, SCHX: 0.03, SCHG: 0.04, SPYG: 0.04, IWR: 0.18, VV: 0.03, XLF: 0.08, IWB: 0.15, JEPI: 0.35, DIA: 0.16, SCHB: 0.03,
    JEPQ: 0.35, DIVB: 0.05, BKLC: 0, VTSAX: 0.04, FXAIX: 0.015, FNILX: 0,
  },
  intl_stock: { VEA: 0.03, VWO: 0.06, VXUS: 0.05, EFA: 0.32, VEU: 0.04, VTIAX: 0.09 },
  bond: { BND: 0.03, AGG: 0.03, SGOV: 0.09, BNDX: 0.07, VCIT: 0.03, BIL: 0.1353, TLT: 0.15, MUB: 0.05 },
  mixed: { VT: 0.06 },
};
const KNOWN = new Map(Object.entries(FUNDS).flatMap(([kind, funds]) => Object.entries(funds).map(([symbol, fee]) => [symbol, { kind, fee }])));

/** "spaxx**" -> "SPAXX"; null for anything that isn't a ticker, like "Cash & Cash Investments". */
export function cleanSymbol(raw) {
  const symbol = String(raw ?? '').trim().toUpperCase().replace(/\*+$/, '');
  return /^(?=.*[A-Z0-9])[A-Z0-9][A-Z0-9./-]{0,11}$/.test(symbol) ? symbol : null;
}

/** How one investment is recognized across accounts, files and syncs. */
export const holdingKey = ({ symbol, name }) => symbol || String(name).toLowerCase();

const COINS = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'LTC', 'USDC', 'USDT']);

const CASH_NAME = /\b(cash|money market|money mkt|settlement fund|sweep|pending activity|us dollar)\b/i;
const FUND_NAME = /\b(etfs?|etn|funds?|index|idx|portfolio|admiral|adm|vanguard|ishares|spdr|target|trust units|lifestrategy|lifepath)\b/i;
// The first rule that fits wins: an international bond fund is a bond fund.
const FUND_RULES = [
  ['bond', /\b(bonds?|treasury|treasuries|t-?bills?|fixed income|muni\w*|aggregate|agg|debt|tips|inflation.protected|high yield corp\w*)\b/i],
  ['real_estate', /\b(reits?|real estate|realty)\b/i],
  ['crypto', /\b(bitcoin|ethereum|ether|crypto\w*)\b/i],
  ['mixed', /\b(target|retirement|balanced|lifestrategy|lifepath|freedom|allocation|20[2-7][05]|total world|global)\b/i],
  ['intl_stock', /\b(international|intl|int'l|ex[- ]?u\.?s\.?|emerging|developed|eafe|europe\w*|pacific|japan|china|india|foreign)\b/i],
  ['us_stock', /\b(s&p|500|total (stock|market)|stock|equity|u\.?s\.?|large|mid|small|cap|growth|value|dividend|nasdaq|russell|dow)\b/i],
];

/** Plaid's words, and the ones broker files use in a "security type" column. */
function fromBankType(type) {
  const t = String(type ?? '').toLowerCase();
  if (!t) return null;
  if (/crypto/.test(t)) return 'crypto';
  if (/etf|etn|fund|closed end/.test(t)) return /money market/.test(t) ? 'cash' : 'fund';
  if (/^cash\b|cash and|money market/.test(t)) return 'cash';
  if (/fixed income|bond|treasur|certificate/.test(t)) return 'bond';
  if (/^(equity|stock|common stock|adr)\b/.test(t)) return 'company';
  if (/option|derivative|warrant|loan/.test(t)) return 'other';
  return null;
}

/** `{ kind, fee_percent }`, each null when there is no telling. */
export function describeSecurity({ symbol, name, bank_type: type }) {
  const known = symbol && KNOWN.get(symbol);
  if (known) return { kind: known.kind, fee_percent: known.fee };
  const words = name && name !== symbol ? name : '';
  const said = fromBankType(type);
  // Every US money market fund's ticker is five letters ending in XX.
  const isCash = said === 'cash' || /^[A-Z]{3}XX$/.test(symbol ?? '') || (said !== 'company' && CASH_NAME.test(words));
  if (isCash) return { kind: 'cash', fee_percent: symbol ? null : 0 };
  if (said === 'crypto' || COINS.has(symbol)) return { kind: 'crypto', fee_percent: said === 'fund' ? null : 0 };
  if (said === 'bond') return { kind: 'bond', fee_percent: 0 };
  if (said === 'other') return { kind: 'other', fee_percent: 0 };
  // And every US mutual fund's is five letters ending in X.
  const isFund = said === 'fund' || (said !== 'company' && (/^[A-Z]{4}X$/.test(symbol ?? '') || FUND_NAME.test(words)));
  if (isFund) return { kind: FUND_RULES.find(([, rule]) => rule.test(words))?.[0] ?? null, fee_percent: null };
  if (said === 'company') return { kind: 'company', fee_percent: 0 };
  // "US TREASURY NOTE 4.25% 11/15/34"
  if (/\d%/.test(words) || /\b(treasury|bond|note)\b/i.test(words)) return { kind: 'bond', fee_percent: 0 };
  if (symbol && words) return { kind: 'company', fee_percent: 0 };
  return { kind: null, fee_percent: null };
}

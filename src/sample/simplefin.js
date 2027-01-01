/**
 * A made-up SimpleFIN for the sample data and the live demo, so people can see
 * how connecting works. Any token is accepted, and nothing leaves the app.
 */
import { SIMPLEFIN } from '../providers/simplefin.js';

const DAY_MS = 86_400_000;

// [days ago, dollars, description, shop, shop's category]
const CARD = [
  [2, -64.2, 'GREEN BASKET MARKET #12', 'Green Basket Market', 'groceries'],
  [5, -18.75, 'CORNER NOODLE BAR', 'Corner Noodle Bar', 'dining'],
  [9, -42.1, 'HILLTOP FUEL 0031', 'Hilltop Fuel', 'gas'],
  [16, -71.35, 'GREEN BASKET MARKET #12', 'Green Basket Market', 'groceries'],
  [23, -29.99, 'MAPLE STREET BOOKS', 'Maple Street Books', 'merchandise'],
];
const IRA = [
  { symbol: '', name: 'Northwind Total Stock Index Fund', shares: 71.2, price: 124.5, value_cents: 886440, cost_cents: 701000 },
  { symbol: '', name: 'Northwind Bond Index Fund', shares: 38.4, price: 97.4, value_cents: 374016, cost_cents: 380200 },
];
const SAVINGS = [[1, 250, 'TRANSFER FROM CHECKING', null, null], [31, 250, 'TRANSFER FROM CHECKING', null, null]];

export function createSampleSimpleFin({ now = () => Date.now() } = {}) {
  const account = (id, institution, name, guessedKind, balanceCents, rows = []) => ({
    id, institution, name, guessed_kind: guessedKind, currency: 'USD',
    balance_cents: balanceCents, available_cents: null, balance_time: new Date(now()), holds_investments: guessedKind === 'investment',
    holdings: guessedKind === 'investment' ? IRA : null,
    transactions: rows.map(([days, dollars, description, merchant, category], i) => {
      const date = new Date(now() - days * DAY_MS).toISOString().slice(0, 10);
      return {
        id: `${id}-${i}`, date, authorized_date: date, amount_cents: Math.round(dollars * 100), description,
        merchant_name: merchant, bank_category: category, bank_type: null, pending: false,
      };
    }),
  });
  return {
    ...SIMPLEFIN,
    claim: async () => 'sample',
    fetchAccounts: async (secret, { from, to } = {}) => ({
      problems: [],
      accounts: [
        account('sample-card', 'Lakeside Credit Union', 'Everyday Visa (4417)', 'credit_card', -22639, CARD),
        account('sample-savings', 'Lakeside Credit Union', 'Rainy day savings (9021)', 'savings', 184250, SAVINGS),
        account('sample-ira', 'Northwind Investments', 'Roth IRA', 'investment', 1260480),
      ].map((a) => ({
        ...a,
        transactions: a.transactions.filter((t) => (!from || Date.parse(t.date) >= from.getTime()) && (!to || Date.parse(t.date) < to.getTime())),
      })),
    }),
  };
}

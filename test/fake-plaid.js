import { PlaidApiError } from '../src/plaid/client.js';

/** In-memory stand-in for src/plaid/client.js. Never touches the network. */
export function createFakePlaid({ env = 'sandbox' } = {}) {
  const fake = {
    env,
    calls: [],
    accounts: [
      {
        account_id: 'acc-checking',
        name: 'Plaid Checking',
        official_name: 'Plaid Gold Standard 0% Interest Checking',
        mask: '0000',
        type: 'depository',
        subtype: 'checking',
        balances: { current: 1100.25, available: 1000.25, limit: null, iso_currency_code: 'USD' },
      },
      {
        account_id: 'acc-card',
        name: 'Plaid Credit Card',
        mask: '3333',
        type: 'credit',
        subtype: 'credit card',
        balances: { current: 410.1, available: 1589.9, limit: 2000, iso_currency_code: 'USD' },
      },
    ],
    // Pages returned by syncTransactions, keyed by the incoming cursor.
    pages: new Map(),
    // Per-method queue of outcomes for the next calls: an error to throw,
    // or null to let that call succeed.
    errors: {},

    maybeThrow(method) {
      const queue = fake.errors[method];
      const next = queue && queue.length ? queue.shift() : null;
      if (next) throw next;
    },

    async createLinkToken(opts = {}) {
      fake.calls.push(['createLinkToken', opts]);
      fake.maybeThrow('createLinkToken');
      return { linkToken: `link-${env}-${opts.accessToken ? 'update' : 'new'}`, expiration: '2099-01-01' };
    },
    async exchangePublicToken(publicToken) {
      fake.calls.push(['exchangePublicToken', publicToken]);
      return { accessToken: `access-${publicToken}`, itemId: `item-${publicToken}` };
    },
    async getInstitution(accessToken) {
      fake.calls.push(['getInstitution', accessToken]);
      fake.maybeThrow('getInstitution');
      return { institutionId: 'ins_3', institutionName: 'Chase' };
    },
    async getAccounts(accessToken) {
      fake.calls.push(['getAccounts', accessToken]);
      fake.maybeThrow('getAccounts');
      return fake.accounts;
    },
    // What getLiabilities returns (credit cards), or set errors.getLiabilities.
    liabilities: {
      credit: [
        {
          account_id: 'acc-card',
          aprs: [
            { apr_type: 'purchase_apr', apr_percentage: 24.99, balance_subject_to_apr: 400, interest_charge_amount: 8.25 },
            { apr_type: 'cash_apr', apr_percentage: 29.99, balance_subject_to_apr: 0, interest_charge_amount: 0 },
          ],
          last_statement_balance: 395.5,
          last_statement_issue_date: '2026-11-01',
          minimum_payment_amount: 35,
          next_payment_due_date: '2026-11-25',
          last_payment_amount: 100,
          last_payment_date: '2026-10-20',
          is_overdue: false,
        },
      ],
    },
    async getLiabilities(accessToken) {
      fake.calls.push(['getLiabilities', accessToken]);
      fake.maybeThrow('getLiabilities');
      return fake.liabilities;
    },
    async syncTransactions(accessToken, cursor) {
      fake.calls.push(['syncTransactions', cursor ?? null]);
      fake.maybeThrow('syncTransactions');
      const page = fake.pages.get(cursor ?? null);
      if (!page) {
        return { added: [], modified: [], removed: [], nextCursor: cursor ?? '', hasMore: false, updateStatus: 'HISTORICAL_UPDATE_COMPLETE' };
      }
      return { modified: [], removed: [], updateStatus: 'HISTORICAL_UPDATE_COMPLETE', ...page };
    },
  };
  return fake;
}

export const plaidError = (code) => new PlaidApiError(code, `fake ${code}`, 'ITEM_ERROR');

export function txn(id, overrides = {}) {
  return {
    transaction_id: id,
    account_id: 'acc-checking',
    date: '2026-10-15',
    authorized_date: '2026-10-14',
    amount: 12.5,
    iso_currency_code: 'USD',
    name: `Purchase ${id}`,
    merchant_name: 'Coffee Shop',
    personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' },
    payment_channel: 'in store',
    pending: false,
    pending_transaction_id: null,
    ...overrides,
  };
}

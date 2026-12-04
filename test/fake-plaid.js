import { PlaidApiError, createDisabledPlaidClient } from '../src/plaid/client.js';

/** In-memory stand-in for src/plaid/client.js. Never touches the network. */
export function createFakePlaid({ env = 'sandbox', enabled = true } = {}) {
  if (!enabled) return createDisabledPlaidClient(env);
  const fake = {
    env,
    enabled: true,
    calls: [],
    removedTokens: [],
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
      fake.maybeThrow('exchangePublicToken');
      return { accessToken: `access-${publicToken}`, itemId: `item-${publicToken}` };
    },
    async createSandboxPublicToken(institutionId, products = ['transactions']) {
      fake.calls.push(['createSandboxPublicToken', institutionId, products]);
      fake.maybeThrow('createSandboxPublicToken');
      return { publicToken: `public-sandbox-${institutionId}` };
    },
    async removeItem(accessToken) {
      fake.calls.push(['removeItem', accessToken]);
      fake.removedTokens.push(accessToken);
      fake.maybeThrow('removeItem');
      return { removed: true };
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

/**
 * Pretend Plaid account factory for offline wizard and setup tests (PR-06,
 * plaid-wizard.md). Holds one or more pretend Plaid accounts (client_id,
 * Sandbox secret, Production secret, productionApproved flag, enabled products)
 * plus controllable fault flags to drive every row of the key-check and
 * self-test tables.
 */
export function createFakePlaidAccount(initial = {}) {
  const defaultAccount = {
    clientId: initial.clientId ?? 'fake-client-a1b2',
    sandboxSecret: initial.sandboxSecret ?? 'fake-sandbox-secret-1111',
    productionSecret: initial.productionSecret ?? 'fake-production-secret-2222',
    productionApproved: initial.productionApproved ?? true,
    enabledProducts: initial.enabledProducts ?? ['transactions', 'liabilities'],
  };

  const state = {
    accountsList: [defaultAccount],
    unreachable: false,
    rateLimited: false,
    customError: null,
    trialLimitReached: false,
    selfTestFailure: null, // { step: 'createSandboxPublicToken'|'exchangePublicToken'|'getAccounts'|'removeItem', error }
    selfTestDelayMs: 0,
    calls: [],
    removedTokens: [],
    testBankAccounts: [
      {
        account_id: 'sb-acc-1',
        name: 'Plaid Checking',
        mask: '0000',
        type: 'depository',
        subtype: 'checking',
        balances: { current: 110, available: 100, limit: null, iso_currency_code: 'USD' },
      },
      {
        account_id: 'sb-acc-2',
        name: 'Plaid Saving',
        mask: '1111',
        type: 'depository',
        subtype: 'savings',
        balances: { current: 210, available: 200, limit: null, iso_currency_code: 'USD' },
      },
    ],
  };

  function getAccount(clientId) {
    return state.accountsList.find((a) => a.clientId === clientId) || null;
  }

  function productsFor(account, env) {
    if (Array.isArray(account.enabledProducts)) return new Set(account.enabledProducts);
    return new Set(account.enabledProducts?.[env] ?? []);
  }

  function validateCredentials({ clientId, secret, env }) {
    if (state.unreachable) {
      throw new PlaidApiError('PLAID_UNREACHABLE', 'Could not reach Plaid: ECONNREFUSED', 'NETWORK_ERROR');
    }
    if (state.rateLimited) {
      throw new PlaidApiError('RATE_LIMIT_EXCEEDED', 'Too many requests', 'RATE_LIMIT_EXCEEDED', 'req-rate-limit');
    }
    if (state.customError) {
      const e = state.customError;
      throw new PlaidApiError(e.code, e.message || e.code, e.type || 'API_ERROR', e.requestId ?? 'req-custom-1');
    }

    const acct = getAccount(clientId);
    if (!acct) {
      throw new PlaidApiError('INVALID_API_KEYS', 'invalid client_id or secret provided', 'INVALID_INPUT', 'req-bad-keys');
    }
    const expectedSecret = env === 'production' ? acct.productionSecret : acct.sandboxSecret;
    if (secret !== expectedSecret) {
      throw new PlaidApiError('INVALID_API_KEYS', 'invalid client_id or secret provided', 'INVALID_INPUT', 'req-bad-keys');
    }
    if (env === 'production' && !acct.productionApproved) {
      throw new PlaidApiError(
        'UNAUTHORIZED_ENVIRONMENT',
        'client does not have access to production environment',
        'INVALID_INPUT',
        'req-unauth-env'
      );
    }
    return acct;
  }

  function factory(cfg = {}) {
    if (cfg.enabled === false) return createDisabledPlaidClient(cfg.env || 'production');
    const env = cfg.env || 'sandbox';
    const base = createFakePlaid({ env, enabled: true });

    return {
      ...base,
      env,
      enabled: true,

      async createLinkToken(opts = {}) {
        state.calls.push(['createLinkToken', { env, clientId: cfg.clientId, opts }]);
        const acct = validateCredentials({ clientId: cfg.clientId, secret: cfg.secret, env });
        if (!opts.accessToken && env === 'production' && state.trialLimitReached) {
          throw new PlaidApiError(
            'TRIAL_CONNECTION_LIMIT',
            'You have reached the maximum number of items allowed on the Trial plan',
            'RATE_LIMIT_EXCEEDED',
            'req-trial-limit'
          );
        }
        if (!opts.accessToken) {
          const allowed = productsFor(acct, env);
          const requested = ['transactions'];
          if (opts.includeLiabilities !== false) requested.push('liabilities');
          const missing = requested.filter((p) => !allowed.has(p));
          if (missing.length) {
            throw new PlaidApiError(
              'INVALID_PRODUCT',
              `client is not authorized to access the following products: ${JSON.stringify(missing)}`,
              'INVALID_INPUT',
              'req-invalid-prod'
            );
          }
        }
        return { linkToken: `link-${env}-${opts.accessToken ? 'update' : 'new'}`, expiration: '2099-01-01' };
      },

      async createSandboxPublicToken(institutionId, products = ['transactions']) {
        state.calls.push(['createSandboxPublicToken', { env, institutionId, products }]);
        validateCredentials({ clientId: cfg.clientId, secret: cfg.secret, env });
        if (state.selfTestDelayMs > 0) await new Promise((r) => setTimeout(r, state.selfTestDelayMs));
        if (state.selfTestFailure?.step === 'createSandboxPublicToken') {
          throw state.selfTestFailure.error || new PlaidApiError('SANDBOX_ERROR', 'Sandbox token failed', 'API_ERROR', 'req-st-1');
        }
        return { publicToken: `public-sandbox-${institutionId}-tok` };
      },

      async exchangePublicToken(publicToken) {
        state.calls.push(['exchangePublicToken', { env, publicToken }]);
        validateCredentials({ clientId: cfg.clientId, secret: cfg.secret, env });
        if (env === 'production' && state.trialLimitReached) {
          throw new PlaidApiError(
            'TRIAL_CONNECTION_LIMIT',
            'You have reached the maximum number of items allowed on the Trial plan',
            'RATE_LIMIT_EXCEEDED',
            'req-trial-limit-exch'
          );
        }
        if (state.selfTestFailure?.step === 'exchangePublicToken') {
          throw state.selfTestFailure.error || new PlaidApiError('INVALID_PUBLIC_TOKEN', 'Exchange failed', 'INVALID_INPUT', 'req-st-2');
        }
        return { accessToken: `access-${env}-${publicToken}`, itemId: `item-${env}-${publicToken}` };
      },

      async getAccounts(accessToken) {
        state.calls.push(['getAccounts', { env, accessToken }]);
        validateCredentials({ clientId: cfg.clientId, secret: cfg.secret, env });
        if (state.selfTestFailure?.step === 'getAccounts') {
          throw state.selfTestFailure.error || new PlaidApiError('INSTITUTION_DOWN', 'Accounts fetch failed', 'INSTITUTION_ERROR', 'req-st-3');
        }
        return state.testBankAccounts;
      },

      async removeItem(accessToken) {
        state.calls.push(['removeItem', { env, accessToken }]);
        state.removedTokens.push(accessToken);
        if (state.selfTestFailure?.step === 'removeItem') {
          throw state.selfTestFailure.error || new PlaidApiError('INTERNAL_SERVER_ERROR', 'Remove failed', 'API_ERROR', 'req-st-4');
        }
        return { removed: true };
      },
    };
  }

  return {
    account: defaultAccount,
    state,
    addAccount(acct) {
      state.accountsList.push({
        productionApproved: true,
        enabledProducts: ['transactions', 'liabilities'],
        ...acct,
      });
    },
    factory,
  };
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

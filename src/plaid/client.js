import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';

/** A Plaid API error with Plaid's error code (e.g. ITEM_LOGIN_REQUIRED). */
export class PlaidApiError extends Error {
  constructor(code, message, type, requestId = null) {
    super(message || code);
    this.name = 'PlaidApiError';
    this.code = code;
    this.type = type;
    this.request_id = requestId ?? null;
  }
}

/** Error codes that mean the owner has to log in to the bank again (Link update mode). */
export const REAUTH_ERROR_CODES = new Set([
  'ITEM_LOGIN_REQUIRED',
  'PENDING_EXPIRATION',
  'PENDING_DISCONNECT',
  'ACCESS_NOT_GRANTED',
  'INVALID_CREDENTIALS',
  'INVALID_MFA',
  'USER_SETUP_REQUIRED',
  'NO_ACCOUNTS',
]);

const CLIENT_NAME = 'Personal Finance Dashboard';
const CLIENT_USER_ID = 'owner'; // single-user app
// Ask for 2 years of history when an account is first linked (Plaid's maximum).
const DAYS_OF_HISTORY = 730;

/**
 * A thin wrapper around the Plaid SDK. The rest of the app only talks to this
 * small interface, so tests can swap in a fake and another provider could be
 * added later without touching the sync code.
 */
export function createPlaidClient({
  enabled = true,
  clientId,
  secret,
  env,
  redirectUri,
  countryCodes = ['US'],
  language = 'en',
  timeoutMs = 30_000,
  adapter,
}) {
  if (!enabled) return createDisabledPlaidClient(env);

  const api = new PlaidApi(
    new Configuration({
      basePath: PlaidEnvironments[env],
      baseOptions: {
        timeout: timeoutMs,
        headers: {
          'PLAID-CLIENT-ID': clientId,
          'PLAID-SECRET': secret,
        },
        ...(adapter ? { adapter } : {}),
      },
    })
  );

  const reqOpts = ({ signal, timeoutMs: callTimeout } = {}) => {
    const out = {};
    if (signal) out.signal = signal;
    if (Number.isFinite(callTimeout) && callTimeout > 0) out.timeout = callTimeout;
    return Object.keys(out).length ? out : undefined;
  };

  const call = async (fn) => {
    try {
      const res = await fn();
      return res.data;
    } catch (err) {
      const data = err?.response?.data;
      if (data?.error_code) {
        throw new PlaidApiError(data.error_code, data.error_message, data.error_type, data.request_id ?? null);
      }
      // Re-throw a plain error: the original carries the request headers,
      // including the Plaid secret, and must never be printed or logged.
      if (err?.code === 'ERR_CANCELED' || err?.code === 'ECONNABORTED' || err?.name === 'CanceledError' || err?.name === 'AbortError') {
        throw new PlaidApiError('PLAID_UNREACHABLE', 'The request to Plaid timed out.', 'TIMEOUT');
      }
      const status = err?.response?.status;
      throw new PlaidApiError(
        'PLAID_UNREACHABLE',
        `Could not reach Plaid${status ? ` (HTTP ${status})` : ''}: ${err?.code || err?.message || 'unknown error'}. Check the internet connection.`,
        'NETWORK_ERROR'
      );
    }
  };

  return {
    env,
    enabled: true,

    /**
     * Creates a Link token. With `accessToken` it opens Link in "update mode"
     * to repair an existing connection, which does NOT use a new connection.
     * With `hosted` (`{ completionRedirectUri?, lifetimeSeconds }`), requests
     * a Hosted Link address on the same token (hosted-link.md H1).
     */
    async createLinkToken({
      accessToken,
      addProducts,
      includeLiabilities = true,
      hosted,
      omitRedirectUri = false,
      signal,
      timeoutMs: callTimeout,
    } = {}) {
      const request = {
        user: { client_user_id: CLIENT_USER_ID },
        client_name: CLIENT_NAME,
        country_codes: countryCodes,
        language,
      };
      if (redirectUri && !omitRedirectUri) request.redirect_uri = redirectUri;
      if (accessToken) {
        request.access_token = accessToken;
        // Update mode can also ask for permission to read more data (e.g.
        // card APRs). It does not use a new connection.
        if (addProducts?.length) request.additional_consented_products = addProducts;
      } else {
        request.products = ['transactions'];
        request.transactions = { days_requested: DAYS_OF_HISTORY };
        // Ask up front for card APRs, statements and due dates too when enabled.
        if (includeLiabilities) request.additional_consented_products = ['liabilities'];
      }
      if (hosted) {
        const hostedLink = {};
        if (hosted.completionRedirectUri) hostedLink.completion_redirect_uri = hosted.completionRedirectUri;
        if (Number.isFinite(hosted.lifetimeSeconds) && hosted.lifetimeSeconds > 0) {
          hostedLink.url_lifetime_seconds = Math.floor(hosted.lifetimeSeconds);
        }
        request.hosted_link = hostedLink;
      }
      const data = await call(() => api.linkTokenCreate(request, reqOpts({ signal, timeoutMs: callTimeout })));
      const out = { linkToken: data.link_token, expiration: data.expiration };
      if (hosted && data.hosted_link_url) out.hostedLinkUrl = data.hosted_link_url;
      return out;
    },

    /**
     * Reads every attempt listed by Plaid for a Link token (`/link/token/get`),
     * hiding Plaid's raw response shape (hosted-link.md).
     */
    async getLinkSession(linkToken, opts = {}) {
      const data = await call(() => api.linkTokenGet({ link_token: linkToken }, reqOpts(opts)));
      return parseLinkTokenGetResponse(data);
    },

    async exchangePublicToken(publicToken, opts = {}) {
      const data = await call(() => api.itemPublicTokenExchange({ public_token: publicToken }, reqOpts(opts)));
      return { accessToken: data.access_token, itemId: data.item_id };
    },

    async createSandboxPublicToken(institutionId, products = ['transactions'], opts = {}) {
      const data = await call(() =>
        api.sandboxPublicTokenCreate(
          {
            institution_id: institutionId,
            initial_products: products,
          },
          reqOpts(opts)
        )
      );
      return { publicToken: data.public_token };
    },

    async removeItem(accessToken, opts = {}) {
      await call(() => api.itemRemove({ access_token: accessToken }, reqOpts(opts)));
      return { removed: true };
    },

    async getInstitution(accessToken) {
      const item = await call(() => api.itemGet({ access_token: accessToken }));
      const institutionId = item.item.institution_id;
      if (!institutionId) return { institutionId: null, institutionName: null };
      try {
        const inst = await call(() =>
          api.institutionsGetById({ institution_id: institutionId, country_codes: countryCodes })
        );
        return { institutionId, institutionName: inst.institution.name };
      } catch {
        return { institutionId, institutionName: item.item.institution_name ?? null };
      }
    },

    /**
     * Accounts with balances. Uses /accounts/get (balances cached by Plaid,
     * refreshed several times a day) rather than the paid real-time
     * /accounts/balance/get endpoint.
     */
    async getAccounts(accessToken, opts = {}) {
      const data = await call(() => api.accountsGet({ access_token: accessToken }, reqOpts(opts)));
      return data.accounts;
    },

    /**
     * Card and loan details from Plaid Liabilities: rates, last statement,
     * payments and due dates. Needs the "liabilities" permission on
     * the bank login (see /api/link/token with addProducts).
     */
    async getLiabilities(accessToken) {
      const data = await call(() => api.liabilitiesGet({ access_token: accessToken }));
      const { credit, mortgage, student, loan } = data.liabilities ?? {};
      return { credit: credit ?? [], mortgage: mortgage ?? [], student: student ?? [], loan: loan ?? [] };
    },

    /** What investment accounts hold. Starts a monthly Plaid charge for the bank; see services/plaidInvestments.js. */
    async getHoldings(accessToken) {
      const data = await call(() => api.investmentsHoldingsGet({ access_token: accessToken }));
      return { holdings: data.holdings ?? [], securities: data.securities ?? [] };
    },

    /** One page of /transactions/sync. */
    async syncTransactions(accessToken, cursor) {
      const request = { access_token: accessToken, count: 500 };
      if (cursor) request.cursor = cursor;
      const data = await call(() => api.transactionsSync(request));
      return {
        added: data.added,
        modified: data.modified,
        removed: data.removed,
        nextCursor: data.next_cursor,
        hasMore: data.has_more,
        updateStatus: data.transactions_update_status,
      };
    },

    /** Asks Plaid to pull fresh transaction history from the bank (/transactions/refresh). */
    async refreshTransactions(accessToken, opts = {}) {
      await call(() => api.transactionsRefresh({ access_token: accessToken }, reqOpts(opts)));
      return { refreshed: true };
    },
  };
}

/**
 * Parses a raw `/link/token/get` response into `{ started, results, lastFinishedAt, lastExit }`
 * (hosted-link.md). Handles missing `link_sessions`, empty lists, multiple attempts,
 * results listed before `finished_at`, results alongside `exit`, and deprecated `on_success`
 * fallback when `results` is absent.
 */
export function parseLinkTokenGetResponse(data) {
  const sessions = Array.isArray(data?.link_sessions) ? data.link_sessions : [];
  const started = sessions.length > 0;
  const results = [];
  let bestFinishedMs = null;
  let lastFinishedAt = null;
  let lastExit = null;

  for (const attempt of sessions) {
    if (!attempt || typeof attempt !== 'object') continue;
    const attemptId = typeof attempt.link_session_id === 'string' && attempt.link_session_id
      ? attempt.link_session_id
      : null;

    const attemptResults = [];
    if (attempt.results != null) {
      const added = Array.isArray(attempt.results.item_add_results) ? attempt.results.item_add_results : [];
      for (const item of added) {
        if (typeof item?.public_token === 'string' && item.public_token) {
          attemptResults.push({ attemptId, publicToken: item.public_token });
        }
      }
    } else if (typeof attempt.on_success?.public_token === 'string' && attempt.on_success.public_token) {
      attemptResults.push({ attemptId, publicToken: attempt.on_success.public_token });
    }

    for (const r of attemptResults) results.push(r);

    const finishedAt = typeof attempt.finished_at === 'string' && attempt.finished_at ? attempt.finished_at : null;
    if (finishedAt) {
      const ms = Date.parse(finishedAt);
      if (Number.isFinite(ms) && (bestFinishedMs === null || ms >= bestFinishedMs)) {
        bestFinishedMs = ms;
        lastFinishedAt = finishedAt;
        // A result wins over an exit: an attempt that lists a result records no exit (H2).
        if (attemptResults.length > 0) {
          lastExit = null;
        } else {
          const ex = attempt.exit ?? (attempt.results == null ? attempt.on_exit : null);
          if (ex && typeof ex === 'object') {
            lastExit = {
              at: finishedAt,
              code: typeof ex.error?.error_code === 'string' && ex.error.error_code ? ex.error.error_code : null,
              status: typeof ex.status === 'string' && ex.status ? ex.status : null,
            };
          } else {
            lastExit = null;
          }
        }
      }
    }
  }

  return { started, results, lastFinishedAt, lastExit };
}

/**
 * Stands in for Plaid when no keys are set. The app then works from bank
 * files only; anything that needs Plaid explains how to turn it on.
 */
export function createDisabledPlaidClient(env = 'production') {
  const off = async () => {
    throw new PlaidApiError(
      'PLAID_NOT_CONFIGURED',
      'Bank linking is not set up. Open Banks & sync and follow the steps (see docs/PLAID.md).',
      'CONFIGURATION'
    );
  };
  return {
    env,
    enabled: false,
    createLinkToken: off,
    getLinkSession: off,
    exchangePublicToken: off,
    createSandboxPublicToken: off,
    removeItem: off,
    getInstitution: off,
    getAccounts: off,
    getLiabilities: off,
    getHoldings: off,
    syncTransactions: off,
    refreshTransactions: off,
  };
}

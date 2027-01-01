// Native fetch() implementation of the Plaid client interface in `src/plaid/client.js`.
// Swapped in at bundle time for Cloudflare Workers so `plaid` / `axios` are never bundled.

const PLAID_BASE_URLS = {
  sandbox: 'https://sandbox.plaid.com',
  development: 'https://development.plaid.com',
  production: 'https://production.plaid.com',
};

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
const CLIENT_USER_ID = 'owner';
const DAYS_OF_HISTORY = 730;

export function createPlaidClient({
  enabled = true,
  clientId,
  secret,
  env = 'production',
  redirectUri,
  countryCodes = ['US'],
  language = 'en',
  timeoutMs = 30_000,
  fetchImpl = globalThis.fetch,
}) {
  if (!enabled) return createDisabledPlaidClient(env);

  const baseUrl = PLAID_BASE_URLS[env];
  if (!baseUrl) {
    throw new PlaidApiError('INVALID_ENV', `Unsupported Plaid environment: ${env}`, 'CONFIGURATION');
  }

  async function call(endpoint, body = {}, { signal, timeoutMs: callTimeout } = {}) {
    const effectiveTimeout = Number.isFinite(callTimeout) && callTimeout > 0 ? callTimeout : timeoutMs;
    const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
    const combinedSignal = signal
      ? (typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeoutSignal]) : signal)
      : timeoutSignal;

    let res;
    try {
      res = await fetchImpl(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'PLAID-CLIENT-ID': clientId,
          'PLAID-SECRET': secret,
        },
        body: JSON.stringify(body),
        signal: combinedSignal,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || err?.code === 'ERR_CANCELED') {
        throw new PlaidApiError('PLAID_UNREACHABLE', 'The request to Plaid timed out.', 'TIMEOUT');
      }
      throw new PlaidApiError(
        'PLAID_UNREACHABLE',
        `Could not reach Plaid: ${err?.code || err?.message || 'unknown error'}. Check the internet connection.`,
        'NETWORK_ERROR'
      );
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok || data?.error_code) {
      if (data?.error_code) {
        throw new PlaidApiError(data.error_code, data.error_message, data.error_type, data.request_id ?? null);
      }
      throw new PlaidApiError(
        'PLAID_UNREACHABLE',
        `Could not reach Plaid (HTTP ${res.status}). Check the internet connection.`,
        'NETWORK_ERROR'
      );
    }

    return data;
  }

  return {
    env,
    enabled: true,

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
        if (addProducts?.length) request.additional_consented_products = addProducts;
      } else {
        request.products = ['transactions'];
        request.transactions = { days_requested: DAYS_OF_HISTORY };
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
      const data = await call('/link/token/create', request, { signal, timeoutMs: callTimeout });
      const out = { linkToken: data.link_token, expiration: data.expiration };
      if (hosted && data.hosted_link_url) out.hostedLinkUrl = data.hosted_link_url;
      return out;
    },

    async getLinkSession(linkToken, opts = {}) {
      const data = await call('/link/token/get', { link_token: linkToken }, opts);
      return parseLinkTokenGetResponse(data);
    },

    async exchangePublicToken(publicToken, opts = {}) {
      const data = await call('/item/public_token/exchange', { public_token: publicToken }, opts);
      return { accessToken: data.access_token, itemId: data.item_id };
    },

    async createSandboxPublicToken(institutionId, products = ['transactions'], opts = {}) {
      const data = await call(
        '/sandbox/public_token/create',
        { institution_id: institutionId, initial_products: products },
        opts
      );
      return { publicToken: data.public_token };
    },

    async removeItem(accessToken, opts = {}) {
      await call('/item/remove', { access_token: accessToken }, opts);
      return { removed: true };
    },

    async getInstitution(accessToken) {
      const item = await call('/item/get', { access_token: accessToken });
      const institutionId = item.item?.institution_id;
      if (!institutionId) return { institutionId: null, institutionName: null };
      try {
        const inst = await call('/institutions/get_by_id', {
          institution_id: institutionId,
          country_codes: countryCodes,
        });
        return { institutionId, institutionName: inst.institution?.name ?? null };
      } catch {
        return { institutionId, institutionName: item.item?.institution_name ?? null };
      }
    },

    async getAccounts(accessToken, opts = {}) {
      const data = await call('/accounts/get', { access_token: accessToken }, opts);
      return data.accounts;
    },

    async getLiabilities(accessToken) {
      const data = await call('/liabilities/get', { access_token: accessToken });
      const { credit, mortgage, student, loan } = data.liabilities ?? {};
      return { credit: credit ?? [], mortgage: mortgage ?? [], student: student ?? [], loan: loan ?? [] };
    },

    async getHoldings(accessToken) {
      const data = await call('/investments/holdings/get', { access_token: accessToken });
      return { holdings: data.holdings ?? [], securities: data.securities ?? [] };
    },

    async syncTransactions(accessToken, cursor) {
      const request = { access_token: accessToken, count: 500 };
      if (cursor) request.cursor = cursor;
      const data = await call('/transactions/sync', request);
      return {
        added: data.added,
        modified: data.modified,
        removed: data.removed,
        nextCursor: data.next_cursor,
        hasMore: data.has_more,
        updateStatus: data.transactions_update_status,
      };
    },

    async refreshTransactions(accessToken, opts = {}) {
      await call('/transactions/refresh', { access_token: accessToken }, opts);
      return { refreshed: true };
    },
  };
}

/**
 * Parses a raw `/link/token/get` response into `{ started, results, lastFinishedAt, lastExit }`.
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
    const attemptId =
      typeof attempt.link_session_id === 'string' && attempt.link_session_id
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
 * Stands in for Plaid when no keys are set.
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

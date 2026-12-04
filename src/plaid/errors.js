/**
 * Plain-language Plaid error explanations and Plaid Dashboard deep links
 * (plaid-wizard.md, PR-06).
 *
 * Pure module with no Node-only imports so it can also be bundled into the
 * in-browser live demo (architecture D12).
 */

export const PLAID_LINKS = Object.freeze({
  signup: 'https://dashboard.plaid.com/signup',
  keys: 'https://dashboard.plaid.com/developers/keys',
  trial: 'https://dashboard.plaid.com/trial-plan',
  overview: 'https://dashboard.plaid.com/overview',
  oauthStatus: 'https://dashboard.plaid.com/activity/status/oauth-institutions',
  compliance: 'https://dashboard.plaid.com/settings/company/compliance?tab=companyProfile',
  api: 'https://dashboard.plaid.com/developers/api',
});

/**
 * Extracts unauthorized product names from a Plaid `INVALID_PRODUCT` error
 * message, e.g. `client is not authorized to access the following products: ["liabilities"]`.
 */
export function parseInvalidProducts(message) {
  const text = String(message || '');
  const listMatch = text.match(/\[([^\]]+)\]/);
  if (listMatch) {
    const items = [];
    for (const m of listMatch[1].matchAll(/["']?([a-z0-9_]+)["']?/gi)) {
      items.push(m[1].toLowerCase());
    }
    if (items.length) return [...new Set(items)];
  }
  const found = [];
  if (/\btransactions\b/i.test(text)) found.push('transactions');
  if (/\bliabilities\b/i.test(text)) found.push('liabilities');
  return found;
}

const REAUTH_ENTRY = Object.freeze({
  title: 'The bank needs you to sign in again',
  action: 'Click Reconnect. It does not use a new connection.',
});

const BANK_UNAVAILABLE_ENTRY = Object.freeze({
  title: 'The bank is not answering right now',
  action: 'Try again later; nothing is wrong on your side.',
});

const KEY_MISMATCH_ENTRY = Object.freeze({
  title: 'This connection no longer matches your Plaid keys',
  action: 'This happens after switching to a different Plaid account. Put the original keys back, or link the bank again (uses a new connection).',
});

const ENTRIES = Object.freeze({
  INVALID_API_KEYS: {
    title: 'Plaid did not accept your keys',
    action: 'Open Banks & sync and paste them again; check you used the secret for the right environment.',
    link: PLAID_LINKS.keys,
  },
  UNAUTHORIZED_ENVIRONMENT: {
    title: 'Your Plaid account is not approved for real banks yet',
    action: 'Finish the Trial plan application on Plaid.',
    link: PLAID_LINKS.trial,
  },
  TRIAL_CONNECTION_LIMIT: {
    title: "You have used all the bank connections on Plaid's Trial plan",
    action: 'Import bank files for other banks, or upgrade your Plaid plan.',
    link: PLAID_LINKS.overview,
  },
  INSTITUTION_REGISTRATION_REQUIRED: {
    title: 'Plaid is still setting up this bank for your account',
    action: 'This usually takes 1 to 2 days after approval. Check the bank access status page on Plaid.',
    link: PLAID_LINKS.oauthStatus,
  },
  UNAUTHORIZED_INSTITUTION: {
    title: 'This bank is not available to your Plaid account yet',
    action: 'Check the bank access status page on Plaid; the bank may also be having an outage.',
    link: PLAID_LINKS.oauthStatus,
  },
  INSTITUTION_NOT_RESPONDING: BANK_UNAVAILABLE_ENTRY,
  INSTITUTION_DOWN: BANK_UNAVAILABLE_ENTRY,
  ITEM_LOGIN_REQUIRED: REAUTH_ENTRY,
  PENDING_EXPIRATION: REAUTH_ENTRY,
  PENDING_DISCONNECT: REAUTH_ENTRY,
  INVALID_CREDENTIALS: REAUTH_ENTRY,
  INVALID_MFA: REAUTH_ENTRY,
  USER_SETUP_REQUIRED: REAUTH_ENTRY,
  ACCESS_NOT_GRANTED: REAUTH_ENTRY,
  NO_ACCOUNTS: {
    title: 'The bank shared no accounts',
    action: 'Click Reconnect and select the accounts.',
  },
  ADDITIONAL_CONSENT_REQUIRED: {
    title: 'Needs a one-time OK for interest rates',
    action: 'Click Turn on interest rates. It does not use a new connection.',
  },
  INVALID_ACCESS_TOKEN: KEY_MISMATCH_ENTRY,
  ITEM_NOT_FOUND: KEY_MISMATCH_ENTRY,
  PRODUCT_NOT_READY: {
    title: 'Plaid is still gathering your history',
    action: 'Wait a few minutes; it syncs again by itself.',
  },
  INVALID_LINK_TOKEN: {
    title: 'That took too long',
    action: 'Start again; nothing was used.',
  },
  RATE_LIMIT_EXCEEDED: {
    title: 'Too many requests',
    action: 'Wait a minute and try again.',
  },
  PLAID_UNREACHABLE: {
    title: 'Could not reach Plaid',
    action: 'Check the internet connection and try again.',
  },
  PLAID_NOT_CONFIGURED: {
    title: 'Bank linking is not set up',
    action: 'Open Banks & sync and follow the steps.',
  },
});

const PRODUCT_LABELS = Object.freeze({
  transactions: 'Transactions',
  liabilities: 'Liabilities',
});

/**
 * Returns `{ title, action, link? }` for a Plaid error code. Unknown codes get
 * a generic entry that includes the code.
 */
export function explainPlaidError(code, { message, products } = {}) {
  const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';

  if (normalized === 'INVALID_PRODUCT') {
    const missing = Array.isArray(products) && products.length
      ? products.map((p) => String(p).toLowerCase())
      : parseInvalidProducts(message);
    const names = missing.map((p) => PRODUCT_LABELS[p] || p);
    const label = names.length ? names.join(' and ') : 'the requested product';
    return {
      title: 'A Plaid feature is not turned on for your account',
      action: `Turn on ${label} in your Plaid Dashboard.`,
      link: PLAID_LINKS.overview,
    };
  }

  if (normalized === 'INVALID_FIELD') {
    if (!message || /redirect/i.test(String(message))) {
      return {
        title: 'The saved redirect address is not registered with Plaid',
        action: 'The app falls back to opening Plaid in a new tab by itself, or register the address on Plaid.',
        link: PLAID_LINKS.api,
      };
    }
  }

  const entry = ENTRIES[normalized];
  if (entry) return { ...entry };

  return {
    title: normalized ? `Plaid returned an error (${normalized})` : 'Plaid returned an error',
    action: 'Try again in a few minutes. If it keeps happening, check your Plaid Dashboard.',
    link: PLAID_LINKS.overview,
  };
}

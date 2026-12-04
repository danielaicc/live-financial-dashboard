import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const VALID_ENVS = ['sandbox', 'production'];

/**
 * Reads settings from `.env` (in the project folder) and the process
 * environment. Plaid keys are only ever read from here, never stored in the
 * database or sent to the browser.
 */
export function loadConfig(env = process.env, { loadDotenv = true } = {}) {
  if (loadDotenv) {
    dotenv.config({ path: path.join(ROOT_DIR, '.env'), quiet: true });
  }

  const clientId = (env.PLAID_CLIENT_ID || '').trim();
  const secret = (env.PLAID_SECRET || '').trim();
  if (Boolean(clientId) !== Boolean(secret)) {
    throw new Error('Set both PLAID_CLIENT_ID and PLAID_SECRET in .env, or leave both empty to use bank files only (see docs/PLAID.md).');
  }
  // Plaid is optional. Without keys the app works from bank files (CSV, QFX)
  // only, and that is real data, so it lives in the "production" database.
  const plaidEnabled = Boolean(clientId && secret);
  const plaidEnv = plaidEnabled ? (env.PLAID_ENV || 'sandbox').trim().toLowerCase() : 'production';
  if (!VALID_ENVS.includes(plaidEnv)) {
    throw new Error(`PLAID_ENV must be "sandbox" or "production" (got "${env.PLAID_ENV}").`);
  }

  // Plaid's free Trial plan allows a fixed number of real bank logins for
  // life. Set PLAID_CONNECTION_LIMIT=10 to have the app count and guard them;
  // 0 (the default) means no limit, for pay-as-you-go plans.
  const connectionLimit = Number(env.PLAID_CONNECTION_LIMIT || 0);
  if (!Number.isInteger(connectionLimit) || connectionLimit < 0) {
    throw new Error('PLAID_CONNECTION_LIMIT must be a whole number (0 means no limit).');
  }

  // Sandbox and production data live in separate database files so test data
  // never mixes with real data.
  const databasePath = path.resolve(
    ROOT_DIR,
    env.DATABASE_PATH || path.join('data', `finance-${plaidEnv}.db`)
  );

  const syncIntervalHours = Number(env.SYNC_INTERVAL_HOURS ?? 6);
  if (!Number.isFinite(syncIntervalHours) || syncIntervalHours < 0) {
    throw new Error('SYNC_INTERVAL_HOURS must be a number of hours (0 turns automatic sync off).');
  }

  const password = loadPassword(env);
  const host = (env.HOST || '127.0.0.1').trim();
  const mcp = loadMcpConfig(env, password);
  const web = loadWebPublicConfig(env, password);
  // Listening beyond this computer (Docker, a home network, a server): every
  // page needs the password, on the main port too.
  web.loginOnMainPort = !LOOPBACK_HOSTS.has(host) || /^(1|true|yes)$/i.test(env.REQUIRE_LOGIN || '');
  if (web.loginOnMainPort && !password) {
    throw new Error(
      `HOST=${host} makes the app reachable from other devices, so it needs a password. Run ./setup.sh, or set APP_PASSWORD in .env (12+ characters).`
    );
  }
  web.password = password || undefined;
  return {
    mcp,
    web,
    plaid: {
      enabled: plaidEnabled,
      clientId,
      secret,
      env: plaidEnv,
      redirectUri: (env.PLAID_REDIRECT_URI || '').trim() || undefined,
      connectionLimit,
      countryCodes: list(env.PLAID_COUNTRY_CODES || 'US').map((c) => c.toUpperCase()),
      language: (env.PLAID_LANGUAGE || 'en').trim(),
    },
    // Set when a known cloud host runs the app (docs/CLOUD.md); updating differs there.
    cloudHost: env.RENDER ? 'Render' : env.RAILWAY_PUBLIC_DOMAIN || env.RAILWAY_ENVIRONMENT ? 'Railway' : env.FLY_APP_NAME ? 'Fly.io' : null,
    // Look for a newer release once a day (UPDATE_CHECK=false turns it off).
    updateCheck: !/^(0|false|no|off)$/i.test((env.UPDATE_CHECK || '').trim()),
    port: Number(env.PORT || 3000),
    host,
    allowedHosts: [
      ...(env.ALLOWED_HOSTS || '').split(','),
      web.publicUrl ? new URL(web.publicUrl).hostname : '',
      // Cloud hosts say which address they gave the app (docs/CLOUD.md).
      env.RENDER_EXTERNAL_HOSTNAME || '',
      env.RAILWAY_PUBLIC_DOMAIN || '',
      env.FLY_APP_NAME ? `${env.FLY_APP_NAME}.fly.dev` : '',
    ]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    databasePath,
    syncIntervalHours,
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const list = (value) => String(value).split(',').map((x) => x.trim()).filter(Boolean);

/** The one password for this app: web sign-in and approving AI apps. */
function loadPassword(env) {
  const password = (env.APP_PASSWORD || '').trim();
  if (password && password.length < 12) {
    throw new Error('APP_PASSWORD must be at least 12 characters. Run ./setup.sh to make a strong one.');
  }
  return password;
}

/**
 * Settings for the MCP server (AI agent access). Off by default; turned on
 * by MCP_ENABLED=true, which `npm run mcp:setup` sets for you.
 */
function loadMcpConfig(env, ownerPassphrase) {
  const wanted = /^(1|true|yes)$/i.test(env.MCP_ENABLED || '');
  if (wanted && !ownerPassphrase) {
    throw new Error('MCP_ENABLED needs a password first. Run ./setup.sh, or set APP_PASSWORD in .env.');
  }
  const apiToken = (env.MCP_API_TOKEN || '').trim();
  if (apiToken && apiToken.length < 32) {
    throw new Error('MCP_API_TOKEN must be at least 32 characters. Run `npm run mcp:setup` to make one, or leave it empty.');
  }
  const publicUrl = (env.MCP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (publicUrl) {
    let url;
    try {
      url = new URL(publicUrl);
    } catch {
      throw new Error(`MCP_PUBLIC_URL is not a valid address (got "${publicUrl}").`);
    }
    if (url.protocol !== 'https:') throw new Error('MCP_PUBLIC_URL must start with https://');
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new Error('MCP_PUBLIC_URL must be just the address, like https://finance.example.com (no path).');
    }
  }
  return {
    enabled: wanted,
    ownerPassphrase,
    apiToken: apiToken || undefined,
    publicUrl: publicUrl || undefined,
    port: Number(env.MCP_PORT || 3100),
    host: (env.MCP_HOST || env.HOST || '127.0.0.1').trim(),
  };
}

/**
 * Opening the web app from other devices through an https address (a tunnel
 * or a reverse proxy; see docs/HOSTING.md). Turned on by WEB_PUBLIC_URL,
 * e.g. https://finance.example.com. Needs APP_PASSWORD.
 */
function loadWebPublicConfig(env, password) {
  const publicUrl = (env.WEB_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const port = Number(env.WEB_PUBLIC_PORT || 3200);
  if (!publicUrl) return { enabled: false, port };
  let url;
  try {
    url = new URL(publicUrl);
  } catch {
    throw new Error(`WEB_PUBLIC_URL is not a valid address (got "${publicUrl}").`);
  }
  if (url.protocol !== 'https:') throw new Error('WEB_PUBLIC_URL must start with https://');
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('WEB_PUBLIC_URL must be just the address, like https://finance.example.com (no path).');
  }
  if (!password) {
    throw new Error('WEB_PUBLIC_URL needs a password first. Run ./setup.sh, or set APP_PASSWORD in .env.');
  }
  return { enabled: true, publicUrl, port };
}

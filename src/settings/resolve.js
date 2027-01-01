/**
 * Pure configuration resolver (architecture D2, D3, D4).
 * Combines process environment variables with app-managed `settings.json`
 * following the group-by-group precedence table in D2: the environment wins
 * per group, no group is ever merged across sources, and `PLAID_ENV` and
 * `PLAID_CONNECTION_LIMIT` are ignored unless both Plaid keys are set in the
 * environment.
 */
import path from 'node:path';
import { resolveInstallContext } from '../updatesCore.js';

const VALID_ENVS = ['sandbox', 'production'];
const VALID_MODES = ['real', 'sandbox'];
const VALID_LINK_MODES = ['auto', 'hosted', 'embedded'];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const list = (value) => String(value).split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Resolves the effective application configuration from `env` and optional
 * `settings` (from `settings.json`). Pure function: never touches the disk.
 */
export function resolveConfig(env = {}, settings = null, { rootDir = process.cwd(), dataDir } = {}) {
  const s = settings || {};
  const effectiveDataDir = dataDir
    ? path.resolve(dataDir)
    : env.DATABASE_PATH
      ? path.dirname(path.resolve(rootDir, env.DATABASE_PATH))
      : path.join(rootDir, 'data');

  // --- Group 1: Plaid (keys, environment, connection limit) -----------------
  const envClientId = (env.PLAID_CLIENT_ID || '').trim();
  const envSecret = (env.PLAID_SECRET || '').trim();
  if (Boolean(envClientId) !== Boolean(envSecret)) {
    throw new Error(
      'Set both PLAID_CLIENT_ID and PLAID_SECRET in .env, or leave both empty to use bank files only (see docs/PLAID.md).'
    );
  }

  const plaidFromEnv = Boolean(envClientId && envSecret);
  let plaidEnabled;
  let plaidEnv;
  let clientId;
  let secret;
  let connectionLimit;
  let mode;

  if (plaidFromEnv) {
    plaidEnabled = true;
    clientId = envClientId;
    secret = envSecret;
    plaidEnv = (env.PLAID_ENV || 'sandbox').trim().toLowerCase();
    if (!VALID_ENVS.includes(plaidEnv)) {
      throw new Error(`PLAID_ENV must be "sandbox" or "production" (got "${env.PLAID_ENV}").`);
    }
    connectionLimit = Number(env.PLAID_CONNECTION_LIMIT || 0);
    if (!Number.isInteger(connectionLimit) || connectionLimit < 0) {
      throw new Error('PLAID_CONNECTION_LIMIT must be a whole number (0 means no limit).');
    }
    // With environment-managed keys, mode follows PLAID_ENV (D4).
    mode = plaidEnv === 'sandbox' ? 'sandbox' : 'real';
  } else {
    // D2: without both keys in the environment, PLAID_ENV and
    // PLAID_CONNECTION_LIMIT are BOTH ignored; mode and plan decide.
    const rawMode = typeof s.mode === 'string' ? s.mode.trim().toLowerCase() : 'real';
    if (!VALID_MODES.includes(rawMode)) {
      throw new Error(`Invalid mode in settings.json: "${s.mode}" (expected "real" or "sandbox").`);
    }
    // With DATABASE_PATH set there is only one database file, so in-app sandbox mode is not used (D4).
    mode = env.DATABASE_PATH && rawMode === 'sandbox' ? 'real' : rawMode;

    clientId = (s.plaid?.clientId || '').trim();
    if (mode === 'sandbox') {
      plaidEnv = 'sandbox';
      secret = (s.plaid?.secrets?.sandbox || '').trim();
      plaidEnabled = Boolean(clientId && secret);
    } else {
      // real mode (default): Production is active only once a verified Production
      // secret is saved AND the user has completed "turn on real banks" (liveSince, D4).
      plaidEnv = 'production';
      secret = (s.plaid?.secrets?.production || '').trim();
      plaidEnabled = Boolean(clientId && secret && s.plaid?.verifiedAt?.production && s.plaid?.liveSince);
    }

    // D1: plan === 'paid' means no limit in the app; 'trial' or null means 10.
    connectionLimit = s.plaid?.plan === 'paid' ? 0 : 10;
  }

  // --- Group 4: Redirect address --------------------------------------------
  const envRedirectUri = (env.PLAID_REDIRECT_URI || '').trim();
  const redirectFromEnv = Boolean(envRedirectUri);
  const redirectUri = redirectFromEnv
    ? envRedirectUri
    : (s.plaid?.redirectUri || '').trim() || undefined;

  // --- Group 5: How Plaid opens (linkMode) ----------------------------------
  const envLinkMode = (env.PLAID_LINK_MODE || '').trim().toLowerCase();
  const linkModeFromEnv = Boolean(envLinkMode);
  const linkMode = linkModeFromEnv
    ? envLinkMode
    : (s.plaid?.linkMode || 'auto').trim().toLowerCase();
  if (!VALID_LINK_MODES.includes(linkMode)) {
    const label = linkModeFromEnv ? 'PLAID_LINK_MODE' : 'plaid.linkMode in settings.json';
    const raw = linkModeFromEnv ? env.PLAID_LINK_MODE : s.plaid?.linkMode;
    throw new Error(`${label} must be "auto", "hosted" or "embedded" (got "${raw}").`);
  }

  // --- Database path --------------------------------------------------------
  const databasePath = env.DATABASE_PATH
    ? path.resolve(rootDir, env.DATABASE_PATH)
    : path.join(effectiveDataDir, `finance-${plaidEnv}.db`);

  const syncIntervalHours = Number(env.SYNC_INTERVAL_HOURS ?? 6);
  if (!Number.isFinite(syncIntervalHours) || syncIntervalHours < 0) {
    throw new Error('SYNC_INTERVAL_HOURS must be a number of hours (0 turns automatic sync off).');
  }

  // --- Group 2: Password ----------------------------------------------------
  const envPassword = loadEnvPassword(env);
  const passwordFromEnv = Boolean(envPassword);
  const passwordHash = !passwordFromEnv && s.password?.hash ? s.password : undefined;
  const passwordChangedAt =
    !passwordFromEnv && Number.isInteger(passwordHash?.changedAt) ? passwordHash.changedAt : null;
  const hasPassword = Boolean(envPassword || passwordHash);

  const host = (env.HOST || '127.0.0.1').trim();
  const cloudHost = env.RENDER
    ? 'Render'
    : env.RAILWAY_PUBLIC_DOMAIN || env.RAILWAY_ENVIRONMENT
      ? 'Railway'
      : env.FLY_APP_NAME
        ? 'Fly.io'
        : null;
  const mcp = loadMcpConfig(env, s, envPassword, hasPassword, passwordHash, passwordChangedAt, cloudHost);

  // --- Group 3: Public address ----------------------------------------------
  const envPublicUrl = (env.WEB_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const publicUrlFromEnv = Boolean(envPublicUrl);
  const rawPublicUrl = publicUrlFromEnv
    ? envPublicUrl
    : (s.web?.publicUrl || '').trim().replace(/\/+$/, '');
  const web = loadWebPublicConfig(env, rawPublicUrl, hasPassword, publicUrlFromEnv ? 'WEB_PUBLIC_URL' : 'web.publicUrl in settings.json');

  // Listening beyond this computer (Docker, a home network, a server): every
  // page needs the password, on the main port too.
  web.loginOnMainPort = !LOOPBACK_HOSTS.has(host) || /^(1|true|yes)$/i.test(env.REQUIRE_LOGIN || '');
  if (web.loginOnMainPort && !hasPassword) {
    throw new Error(
      `HOST=${host} makes the app reachable from other devices, so it needs a password. Run ./setup.sh, set APP_PASSWORD in .env (12+ characters), or set a password in Banks & sync.`
    );
  }
  web.password = envPassword || undefined;
  web.passwordHash = passwordHash;
  web.passwordChangedAt = passwordChangedAt;
  web.hasPassword = hasPassword;

  const cloudHttpsUrl = (() => {
    const renderUrl = (env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
    if (renderUrl) {
      try {
        const u = new URL(renderUrl);
        if (u.protocol === 'https:') return `${u.origin}`;
      } catch {
        // Ignore malformed cloud URL.
      }
    }
    const renderHost = (env.RENDER_EXTERNAL_HOSTNAME || '').trim();
    if (renderHost) return `https://${renderHost}`;
    const railwayDomain = (env.RAILWAY_PUBLIC_DOMAIN || '').trim();
    if (railwayDomain) return `https://${railwayDomain}`;
    const flyApp = (env.FLY_APP_NAME || '').trim();
    if (flyApp) return `https://${flyApp}.fly.dev`;
    return null;
  })();
  const knownHttpsUrl = web.publicUrl || cloudHttpsUrl || null;

  return {
    mode,
    dataDir: effectiveDataDir,
    knownHttpsUrl,
    sources: {
      plaid: plaidFromEnv ? 'environment' : 'app',
      password: passwordFromEnv ? 'environment' : 'app',
      publicUrl: publicUrlFromEnv ? 'environment' : 'app',
      redirectUri: redirectFromEnv ? 'environment' : 'app',
      linkMode: linkModeFromEnv ? 'environment' : 'app',
      mcp: mcp.enabledManagedBy,
      mcpPublicUrl: mcp.publicUrlManagedBy,
    },
    mcp,
    web,
    plaid: {
      enabled: plaidEnabled,
      clientId,
      secret,
      env: plaidEnv,
      redirectUri,
      linkMode,
      connectionLimit,
      countryCodes: list(env.PLAID_COUNTRY_CODES || 'US').map((c) => c.toUpperCase()),
      language: (env.PLAID_LANGUAGE || 'en').trim(),
    },
    // Set when a known cloud host runs the app (docs/CLOUD.md); updating differs there.
    cloudHost,
    installContext: resolveInstallContext({ env, cloudHost }),
    // Look for a newer release once a day (UPDATE_CHECK=false turns it off).
    updateCheck: !/^(0|false|no|off)$/i.test((env.UPDATE_CHECK || '').trim()),
    port: Number(env.PORT || 3000),
    host,
    allowedHosts: [
      ...(env.ALLOWED_HOSTS || '').split(','),
      web.publicUrl ? new URL(web.publicUrl).hostname : '',
      mcp.publicUrl ? new URL(mcp.publicUrl).hostname : '',
      // Cloud hosts say which address they gave the app (docs/CLOUD.md).
      env.RENDER_EXTERNAL_HOSTNAME || '',
      env.RAILWAY_PUBLIC_DOMAIN || '',
      env.FLY_APP_NAME ? `${env.FLY_APP_NAME}.fly.dev` : '',
    ]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    databasePath,
    syncIntervalHours,
    // Only for the command line sync; the running app reads it from settings when needed.
    simplefin: { accessUrl: s.simplefin?.accessUrl || null },
  };
}

function loadEnvPassword(env) {
  const password = (env.APP_PASSWORD || '').trim();
  if (password && password.length < 12) {
    throw new Error('APP_PASSWORD must be at least 12 characters. Run ./setup.sh to make a strong one.');
  }
  return password;
}

function loadMcpConfig(env, settings, ownerPassphrase, hasPassword, passwordHash, passwordChangedAt, cloudHost) {
  const envEnabledRaw = (env.MCP_ENABLED || '').trim();
  const enabledManagedBy = envEnabledRaw !== '' ? 'environment' : 'app';
  const configuredEnabled =
    enabledManagedBy === 'environment'
      ? /^(1|true|yes)$/i.test(envEnabledRaw)
      : Boolean(settings?.mcp?.enabled);
  if (enabledManagedBy === 'environment' && configuredEnabled && !hasPassword) {
    throw new Error('MCP_ENABLED needs a password first. Run ./setup.sh, set APP_PASSWORD in .env, or set a password in Banks & sync.');
  }
  const wanted = configuredEnabled && hasPassword;

  const apiToken = (env.MCP_API_TOKEN || '').trim();
  if (apiToken && apiToken.length < 32) {
    throw new Error('MCP_API_TOKEN must be at least 32 characters. Run `npm run mcp:setup` to make one, or leave it empty.');
  }

  const envPublicUrl = (env.MCP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const publicUrlManagedBy = envPublicUrl ? 'environment' : 'app';
  const publicUrl = publicUrlManagedBy === 'environment'
    ? envPublicUrl
    : (settings?.mcp?.publicUrl || '').trim().replace(/\/+$/, '');
  if (publicUrl) {
    const label = publicUrlManagedBy === 'environment' ? 'MCP_PUBLIC_URL' : 'mcp.publicUrl in settings.json';
    let url;
    try {
      url = new URL(publicUrl);
    } catch {
      throw new Error(`${label} is not a valid address (got "${publicUrl}").`);
    }
    if (url.protocol !== 'https:') throw new Error(`${label} must start with https://`);
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new Error(`${label} must be just the address, like https://finance.example.com (no path).`);
    }
  }

  const rawMcpPort = (env.MCP_PORT || '').trim();
  const portExplicitlyDisabled = /^(none|off|false)$/i.test(rawMcpPort);
  const standaloneExplicitlyDisabled = /^(0|false|no|off)$/i.test((env.MCP_STANDALONE || '').trim());
  const port = !portExplicitlyDisabled && rawMcpPort !== '' ? Number(rawMcpPort) : 3100;
  const standaloneEnabled =
    !portExplicitlyDisabled && !standaloneExplicitlyDisabled && !(cloudHost && rawMcpPort === '');

  const staticTokens = Array.isArray(settings?.mcp?.tokens)
    ? settings.mcp.tokens.map((t) => ({ id: t.id, name: t.name, hash: t.hash, createdAt: t.createdAt }))
    : [];

  return {
    enabled: wanted,
    configuredEnabled,
    enabledManagedBy,
    publicUrlManagedBy,
    ownerPassphrase,
    passwordHash,
    passwordChangedAt: Number.isInteger(passwordChangedAt) ? passwordChangedAt : null,
    apiToken: apiToken || undefined,
    staticTokens,
    publicUrl: publicUrl || undefined,
    port,
    standaloneEnabled,
    host: (env.MCP_HOST || env.HOST || '127.0.0.1').trim(),
  };
}

function loadWebPublicConfig(env, publicUrl, hasPassword, label = 'WEB_PUBLIC_URL') {
  const port = Number(env.WEB_PUBLIC_PORT || 3200);
  if (!publicUrl) return { enabled: false, port };
  let url;
  try {
    url = new URL(publicUrl);
  } catch {
    throw new Error(`${label} is not a valid address (got "${publicUrl}").`);
  }
  if (url.protocol !== 'https:') throw new Error(`${label} must start with https://`);
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${label} must be just the address, like https://finance.example.com (no path).`);
  }
  if (!hasPassword) {
    throw new Error(`${label} needs a password first. Run ./setup.sh, set APP_PASSWORD in .env, or set a password in Banks & sync.`);
  }
  return { enabled: true, publicUrl, port };
}

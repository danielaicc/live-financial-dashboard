// Core controller for `FinanceDashboardDO` (pure JS without `cloudflare:workers`
// import so it can be unit-tested directly in Node with an in-memory DO SQL fake).
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { createLoginRateLimiter, createWebLogin } from '../src/webAuth.js';
import { createPlaidClient, createDisabledPlaidClient } from './plaid-fetch.js';
import { createPlaidSetupRoutes, createPlaidSetupService } from '../src/plaid/setup.js';
import { createLinkSessionRoutes, createLinkSessionsService } from '../src/services/linkSessions.js';
import { productionConnectionsUsed, otherAccountProductionConnections, backfillConnectionPlaidClient } from '../src/services/connections.js';
import { syncAll } from '../src/services/sync.js';
import { createAddressSuggester } from '../src/properties/addressSuggest.js';
import { createRentCastClient } from '../src/properties/rentcast.js';
import { createRentCastSetupRoutes, createRentCastService } from '../src/properties/setup.js';
import { createSimpleFinClient } from '../src/providers/simplefin.js';
import { createBankFeedRoutes, createBankFeeds } from '../src/services/bankFeeds.js';
import { promptCatalog, toolCatalog } from '../src/mcp/core.js';
import { allowSuggestions, suggestionsAllowed } from '../src/services/suggestions.js';
import { createMcpSetupRoutes, createMcpSetupService } from '../src/services/mcpSetup.js';
import { createBackupRoutes } from '../src/services/backupPortable.js';
import { createCfBackupsService } from './backups.js';
import { applyMoveSetup, collectMoveSetup, planMoveSetup } from '../src/services/moveSetup.js';
import { createDiagnosticsRoutes, createDiagnosticsService } from '../src/diagnostics/core.js';
import { createDoDatabase, applyDoMigrations } from './sqlite-do-adapter.js';
import {
  clearStaticTokenUsage,
  createCfMcpMiddleware,
  deleteStaticTokenUsage,
  ensureMcpAuthTables,
  isMcpPath,
  listAuthorizedApps,
  listStaticTokenUsage,
  revokeAllAccess,
  revokeClient,
  secretsEqual,
} from './mcp-handler.js';
import { createSampleDataClient } from './sample.js';
import { createUpdateChecker, normalizeGithubRepo } from '../src/updatesCore.js';
import { createUpdateActionRoutes, createUpdateActionService } from '../src/updates/service.js';
import { APP_DEPLOY_REPO, APP_REPO, APP_VERSION } from './stubs/package-info.js';
import MIGRATIONS from 'cf:migrations';

export const MIN_PASSWORD_LENGTH = 12;
export const DEFAULT_RENTCAST_MONTHLY_CAP = 45;
export const MAX_RENTCAST_MONTHLY_CAP = 49;
export const AUTO_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SETTINGS_VERSION = 1;
const TRIAL_CONNECTION_LIMIT = 10;

export const PUBLIC_FILES = new Set([
  '/login.html',
  '/login.js',
  '/link-done.html',
  '/link-done.js',
  '/offline.html',
  '/manifest.webmanifest',
  '/sw.js',
  '/robots.txt',
  '/styles.css',
  '/theme.js',
  '/icon.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/favicon.ico',
  '/favicon.svg',
  '/fonts/geist-latin.woff2',
]);

const SETUP_STATIC_FILES = new Set([
  '/offline.html',
  '/manifest.webmanifest',
  '/sw.js',
  '/robots.txt',
  '/styles.css',
  '/theme.js',
  '/icon.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/favicon.ico',
  '/favicon.svg',
  '/fonts/geist-latin.woff2',
]);

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function currentMonthKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function clientFingerprint(clientId) {
  const clean = String(clientId || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
}

function defaultCfSettings() {
  return {
    version: SETTINGS_VERSION,
    mode: 'real',
    plaid: {
      clientId: null,
      secrets: { sandbox: null, production: null },
      verifiedAt: { sandbox: null, production: null },
      products: {
        sandbox: { transactions: 'unknown', liabilities: 'unknown' },
        production: { transactions: 'unknown', liabilities: 'unknown' },
      },
      plan: null,
      liveSince: null,
      linkMode: 'hosted',
      redirectUri: null,
    },
    rentcast: {
      apiKey: null,
      verifiedAt: null,
      monthlyCap: DEFAULT_RENTCAST_MONTHLY_CAP,
      autoRefresh: false,
    },
    simplefin: { accessUrl: null },
    updates: {
      githubToken: null,
      deployRepo: null,
      verifiedAt: null,
      lastSyncAt: null,
      lastSyncVersion: null,
    },
    mcp: {
      enabled: false,
      publicUrl: null,
      tokens: [],
    },
    counters: {
      productionConnections: {},
      rentcastCalls: {},
    },
  };
}

function parseBoolEnv(raw) {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  return null;
}

function parseAllowedHostsEnv(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, ''))
    .filter(Boolean);
}

function setupRequiredHtml(reason) {
  const detail =
    reason === 'too_short'
      ? `Your <code>APP_PASSWORD</code> is shorter than ${MIN_PASSWORD_LENGTH} characters. Choose a longer password (at least ${MIN_PASSWORD_LENGTH} characters).`
      : `Set an <code>APP_PASSWORD</code> secret (at least ${MIN_PASSWORD_LENGTH} characters) before opening your dashboard on the internet.`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>Setup required — Personal Finance Dashboard</title>
  <link rel="stylesheet" href="/styles.css">
  <link rel="icon" href="/icon.svg" type="image/svg+xml">
</head>
<body class="login-page">
  <main class="login-card" style="max-width:520px;margin:48px auto;padding:28px;">
    <h1>One quick step before signing in</h1>
    <p>${detail}</p>
    <ol style="line-height:1.6;padding-left:20px;">
      <li>Open the <strong>Cloudflare Dashboard</strong> &rarr; <strong>Workers &amp; Pages</strong>.</li>
      <li>Select your <strong>personal-finance-dashboard</strong> Worker.</li>
      <li>Open <strong>Settings</strong> &rarr; <strong>Variables and Secrets</strong>.</li>
      <li>Click <strong>Add</strong>, choose type <strong>Secret</strong>, name it <code>APP_PASSWORD</code>, and enter a strong password (12+ characters).</li>
      <li>Click <strong>Save and deploy</strong>, then reload this page.</li>
    </ol>
    <p style="font-size:13px;opacity:.8;">This protects your finances from strangers. Your dashboard refuses all sign-ins and API requests until <code>APP_PASSWORD</code> is configured.</p>
  </main>
</body>
</html>`;
}

function createDoSettingsStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS cf_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  function mergeWithDefaults(raw) {
    const base = defaultCfSettings();
    if (!raw || typeof raw !== 'object') return base;
    return {
      ...base,
      ...raw,
      plaid: {
        ...base.plaid,
        ...(raw.plaid || {}),
        secrets: { ...base.plaid.secrets, ...(raw.plaid?.secrets || {}) },
        verifiedAt: { ...base.plaid.verifiedAt, ...(raw.plaid?.verifiedAt || {}) },
        products: {
          sandbox: { ...base.plaid.products.sandbox, ...(raw.plaid?.products?.sandbox || {}) },
          production: { ...base.plaid.products.production, ...(raw.plaid?.products?.production || {}) },
        },
      },
      rentcast: { ...base.rentcast, ...(raw.rentcast || {}) },
      simplefin: { ...base.simplefin, ...(raw.simplefin || {}) },
      updates: { ...base.updates, ...(raw.updates || {}) },
      mcp: {
        ...base.mcp,
        ...(raw.mcp || {}),
        tokens: Array.isArray(raw.mcp?.tokens) ? raw.mcp.tokens : [],
      },
      counters: {
        productionConnections: { ...(raw.counters?.productionConnections || {}) },
        rentcastCalls: { ...(raw.counters?.rentcastCalls || {}) },
      },
    };
  }

  function read() {
    const row = db.prepare("SELECT value FROM cf_settings WHERE key = 'settings'").get();
    if (!row?.value) return defaultCfSettings();
    try {
      return mergeWithDefaults(JSON.parse(row.value));
    } catch {
      return defaultCfSettings();
    }
  }

  function write(next) {
    db.prepare(
      `INSERT INTO cf_settings (key, value, updated_at)
       VALUES ('settings', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    ).run(JSON.stringify(next));
    return next;
  }

  function update(mutator) {
    return db.transaction(() => {
      const current = read();
      mutator(current);
      return write(current);
    })();
  }

  return { read, write, update };
}

function addNoStore(response, pathname) {
  if (
    pathname.startsWith('/api/') ||
    isMcpPath(pathname) ||
    pathname === '/login' ||
    pathname === '/logout'
  ) {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}

function addSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function createDashboardController(
  ctx,
  env = {},
  {
    migrations = MIGRATIONS,
    fetchImpl = (...args) => globalThis.fetch(...args),
    now = () => Date.now(),
  } = {}
) {
  const db = createDoDatabase(ctx.storage);
  applyDoMigrations(db, migrations);
  ensureMcpAuthTables(db);
  const store = createDoSettingsStore(db);
  const rateLimiter = createLoginRateLimiter({ now });
  const sampleData = createSampleDataClient(env.DASHBOARD_DO);
  const addressSuggester = createAddressSuggester({ fetchImpl, now });
  const updateCheckEnabled = parseBoolEnv(env.UPDATE_CHECK) !== false;
  const effectiveDeployRepo =
    normalizeGithubRepo(env.DEPLOY_REPO) ||
    normalizeGithubRepo(env.DEPLOY_REPO_URL) ||
    normalizeGithubRepo(APP_DEPLOY_REPO) ||
    null;
  const updates = createUpdateChecker({
    currentVersion: APP_VERSION,
    repo: APP_REPO,
    enabled: updateCheckEnabled,
    cloudHost: 'Cloudflare Workers',
    installMethod: 'cloudflare',
    deployRepo: effectiveDeployRepo,
    awaitRefresh: true,
    timeoutMs: 4000,
    readCache: () => {
      const row = db.prepare("SELECT value FROM cf_settings WHERE key = 'update_check'").get();
      return row?.value ? JSON.parse(row.value) : null;
    },
    writeCache: (value) => {
      db.prepare(
        `INSERT INTO cf_settings (key, value, updated_at)
         VALUES ('update_check', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      ).run(JSON.stringify(value));
    },
    getGithubToken: () => {
      const envTok = typeof env.GITHUB_UPDATE_TOKEN === 'string' ? env.GITHUB_UPDATE_TOKEN.trim() : '';
      return envTok || store.read().updates?.githubToken || null;
    },
    fetchImpl,
    now,
  });

  let knownPublicUrl = null;
  let activeState = null;
  let activeHostname = null;
  let alarmCheckedInIsolate = false;

  function resolvePasswordState() {
    const raw = typeof env.APP_PASSWORD === 'string' ? env.APP_PASSWORD.trim() : '';
    if (!raw) return { ok: false, reason: 'missing' };
    if (raw.length < MIN_PASSWORD_LENGTH) return { ok: false, reason: 'too_short' };
    return { ok: true, password: raw };
  }

  function resolvePlaidConfig(settings) {
    const envClientId = typeof env.PLAID_CLIENT_ID === 'string' ? env.PLAID_CLIENT_ID.trim() : '';
    const envSecret = typeof env.PLAID_SECRET === 'string' ? env.PLAID_SECRET.trim() : '';
    const envEnv = typeof env.PLAID_ENV === 'string' ? env.PLAID_ENV.trim().toLowerCase() : '';
    const envRedirect = typeof env.PLAID_REDIRECT_URI === 'string' ? env.PLAID_REDIRECT_URI.trim() : '';
    const envLinkMode = typeof env.PLAID_LINK_MODE === 'string' ? env.PLAID_LINK_MODE.trim().toLowerCase() : '';

    const envManaged = Boolean(envClientId && envSecret);
    const mode = envManaged
      ? envEnv === 'sandbox'
        ? 'sandbox'
        : 'real'
      : settings.mode === 'sandbox'
        ? 'sandbox'
        : 'real';
    const plaidEnv = mode === 'sandbox' ? 'sandbox' : 'production';
    const clientId = envManaged ? envClientId : settings.plaid.clientId;
    const secret = envManaged ? envSecret : settings.plaid.secrets[plaidEnv];
    const redirectUri = envRedirect || settings.plaid.redirectUri || null;
    const linkMode = envLinkMode || settings.plaid.linkMode || 'hosted';
    const plan = envManaged ? null : settings.plaid.plan;
    const connectionLimit =
      env.PLAID_CONNECTION_LIMIT !== undefined && env.PLAID_CONNECTION_LIMIT !== ''
        ? Math.max(0, Number.parseInt(env.PLAID_CONNECTION_LIMIT, 10) || 0)
        : plan === 'paid'
          ? 0
          : TRIAL_CONNECTION_LIMIT;

    const enabled = Boolean(clientId && secret && (envManaged || mode === 'sandbox' || settings.plaid.liveSince));
    const fp = clientFingerprint(clientId);

    return {
      envManaged,
      lockedReason: envManaged
        ? 'Your Plaid keys are set in Cloudflare Worker secrets (PLAID_CLIENT_ID / PLAID_SECRET).'
        : null,
      mode,
      plaidEnv,
      clientId,
      secret,
      redirectUri,
      redirectUriManagedBy: envRedirect ? 'environment' : 'app',
      linkMode,
      linkModeManagedBy: envLinkMode ? 'environment' : 'app',
      plan,
      connectionLimit,
      enabled,
      fingerprint: fp,
    };
  }

  function buildPlaidClient(cfg) {
    if (!cfg.enabled) return createDisabledPlaidClient(cfg.plaidEnv);
    return createPlaidClient({
      enabled: true,
      clientId: cfg.clientId,
      secret: cfg.secret,
      env: cfg.plaidEnv,
      redirectUri: cfg.redirectUri || undefined,
      fetchImpl,
    });
  }

  function getProductionUsed(cfg) {
    const dbCount = productionConnectionsUsed(db, cfg.fingerprint);
    if (!cfg.fingerprint) return dbCount;
    const stored = store.read().counters.productionConnections[cfg.fingerprint] ?? 0;
    return Math.max(dbCount, stored);
  }

  function raiseProductionCounter(fp, minVal) {
    if (!fp) return;
    store.update((s) => {
      const prev = s.counters.productionConnections[fp] ?? 0;
      if (minVal > prev) s.counters.productionConnections[fp] = minVal;
    });
  }

  function effectivePublicUrl() {
    const envUrl = typeof env.PUBLIC_URL === 'string' && env.PUBLIC_URL.trim()
      ? env.PUBLIC_URL.trim().replace(/\/+$/, '')
      : typeof env.MCP_PUBLIC_URL === 'string' && env.MCP_PUBLIC_URL.trim()
        ? env.MCP_PUBLIC_URL.trim().replace(/\/+$/, '')
        : null;
    return envUrl || store.read().mcp.publicUrl || knownPublicUrl || null;
  }

  function readRentCastPublicView(monthKey) {
    const s = store.read();
    const envKey = typeof env.RENTCAST_API_KEY === 'string' ? env.RENTCAST_API_KEY.trim() : '';
    const cap = s.rentcast.monthlyCap ?? DEFAULT_RENTCAST_MONTHLY_CAP;
    const mk = monthKey && MONTH_KEY_RE.test(monthKey) ? monthKey : currentMonthKey(now());
    const used = s.counters.rentcastCalls[mk] ?? 0;
    return {
      configured: Boolean(s.rentcast.apiKey || envKey),
      verifiedAt: s.rentcast.verifiedAt ?? (envKey ? 'environment' : null),
      monthlyCap: cap,
      callsUsedThisMonth: used,
      callsRemaining: Math.max(0, cap - used),
      autoRefresh: Boolean(s.rentcast.autoRefresh),
    };
  }

  const simplefin = createSimpleFinClient({ fetchImpl });
  const buildBankFeeds = (cfg) =>
    createBankFeeds({
      db,
      provider: simplefin,
      environment: cfg.plaidEnv,
      mode: cfg.mode,
      now,
      readSecret: () => store.read().simplefin.accessUrl,
      saveSecret(accessUrl) {
        store.update((s) => {
          s.simplefin.accessUrl = accessUrl;
        });
      },
    });
  const hasBankFeed = () => Boolean(store.read().simplefin.accessUrl);

  function buildState(reqHostname) {
    const pwdState = resolvePasswordState();
    if (!pwdState.ok) return null;

    const settings = store.read();
    const cfg = resolvePlaidConfig(settings);
    const plaid = buildPlaidClient(cfg);

    if (cfg.enabled && cfg.fingerprint) {
      backfillConnectionPlaidClient(db, cfg.plaidEnv, cfg.fingerprint);
    }

    const verifyPassword = (candidate) => secretsEqual(candidate, pwdState.password);

    const webLogin = createWebLogin({
      db,
      getDb: () => db,
      verifyPassword,
      always: true,
      now,
      rateLimiter,
    });

    const isRemoteReq = (req) => Boolean(webLogin.isRemote(req));
    const isRecentReq = (req) => Boolean(webLogin.checkRecentSignIn(req));

    const envMcpEnabled = parseBoolEnv(env.MCP_ENABLED);
    const envMcpPublicUrl = typeof env.MCP_PUBLIC_URL === 'string' && env.MCP_PUBLIC_URL.trim()
      ? env.MCP_PUBLIC_URL.trim().replace(/\/+$/, '')
      : null;
    const envMcpToken = typeof env.MCP_API_TOKEN === 'string' && env.MCP_API_TOKEN.trim()
      ? env.MCP_API_TOKEN.trim()
      : null;

    const mcpIsEnabled = () => (envMcpEnabled !== null ? envMcpEnabled : Boolean(store.read().mcp.enabled));

    const plaidSetup = createPlaidSetupService({
      now,
      getSnapshot() {
        const s = store.read();
        const c = resolvePlaidConfig(s);
        return {
          managedBy: c.envManaged ? 'environment' : 'app',
          lockedReason: c.lockedReason,
          mode: c.mode,
          plaidEnabled: c.enabled,
          clientIdHint: c.clientId ? c.clientId.slice(-4) : null,
          databasePathForced: false,
          keys: {
            sandbox: {
              saved: c.envManaged
                ? Boolean(c.plaidEnv === 'sandbox' && c.secret)
                : Boolean(s.plaid.secrets.sandbox),
              verifiedAt: c.envManaged ? null : s.plaid.verifiedAt.sandbox,
            },
            production: {
              saved: c.envManaged
                ? Boolean(c.plaidEnv === 'production' && c.secret)
                : Boolean(s.plaid.secrets.production),
              verifiedAt: c.envManaged ? null : s.plaid.verifiedAt.production,
            },
          },
          products: s.plaid.products,
          plan: c.plan,
          liveSince: c.envManaged ? null : s.plaid.liveSince,
          connectionsUsed: getProductionUsed(c),
          connectionLimit: c.connectionLimit,
          connectionsPending: 0,
          advanced: {
            linkMode: c.linkMode,
            linkModeManagedBy: c.linkModeManagedBy,
            redirectUri: c.redirectUri,
            redirectUriManagedBy: c.redirectUriManagedBy,
            redirectUriToRegister: effectivePublicUrl() ? `${effectivePublicUrl()}/link-done.html` : null,
          },
        };
      },
      inspectKeysState({ candidateClientId, expect }) {
        const s = store.read();
        const prevClientId = s.plaid.clientId;
        const slotOccupied = Boolean(s.plaid.secrets[expect]);
        const clientChanged = Boolean(prevClientId && candidateClientId && prevClientId !== candidateClientId);
        const candFp = clientFingerprint(candidateClientId || prevClientId);
        const otherConns = candFp
          ? otherAccountProductionConnections(db, candFp, { includeUnassigned: false })
          : 0;
        return {
          slotOccupied,
          clientChanged,
          hasOtherAccountProductionConnections: clientChanged && otherConns > 0,
        };
      },
      resolveEffectiveClientId() {
        return store.read().plaid.clientId;
      },
      createTempPlaidClient({ clientId, secret, env: targetEnv }) {
        return createPlaidClient({
          enabled: true,
          clientId,
          secret,
          env: targetEnv,
          redirectUri: resolvePlaidConfig(store.read()).redirectUri || undefined,
          fetchImpl,
        });
      },
      createSavedSandboxClient() {
        const s = store.read();
        if (!s.plaid.clientId || !s.plaid.secrets.sandbox) return null;
        return createPlaidClient({
          enabled: true,
          clientId: s.plaid.clientId,
          secret: s.plaid.secrets.sandbox,
          env: 'sandbox',
          fetchImpl,
        });
      },
      async mutatePlaidAndReload(mutator) {
        const prev = store.read();
        store.update((draft) => {
          mutator(draft);
        });
        try {
          activeState = buildState(activeHostname);
        } catch (err) {
          try {
            store.write(prev);
          } catch {
            err.rollbackFailed = true;
          }
          throw err;
        }
      },
      markSandboxVerified(iso) {
        store.update((draft) => {
          draft.plaid.verifiedAt.sandbox = iso;
        });
      },
      createManualBackup() {
        return {
          ok: false,
          statusCode: 501,
          body: {
            ok: false,
            code: 'BACKUPS_MANAGED_BY_CLOUDFLARE',
            error: 'Use Settings → Backups & restore to download a portable encrypted backup.',
          },
        };
      },
    });

    const linkSessions = createLinkSessionsService({
      db,
      plaid,
      environment: cfg.plaidEnv,
      clientFingerprint: cfg.fingerprint,
      connectionLimit: cfg.connectionLimit,
      publicUrl: effectivePublicUrl(),
      hasRedirectUri: Boolean(cfg.redirectUri),
      getProductionConnectionsUsed: () => getProductionUsed(cfg),
      onProductionConnectionStored: ({ isNew }) => {
        if (!cfg.fingerprint) return;
        const dbCount = productionConnectionsUsed(db, cfg.fingerprint);
        const prev = store.read().counters.productionConnections[cfg.fingerprint] ?? 0;
        raiseProductionCounter(cfg.fingerprint, Math.max(isNew ? prev + 1 : prev, dbCount));
      },
      onProductionResultLost: () => {
        if (!cfg.fingerprint) return;
        raiseProductionCounter(cfg.fingerprint, getProductionUsed(cfg) + 1);
      },
      onTrialLimitReached: () => {
        if (!cfg.fingerprint || cfg.connectionLimit <= 0) return;
        raiseProductionCounter(cfg.fingerprint, cfg.connectionLimit);
      },
      onLiabilitiesProductStatus: (envName, state) => {
        if (cfg.envManaged) return;
        if (envName !== 'sandbox' && envName !== 'production') return;
        store.update((s) => {
          s.plaid.products[envName].liabilities = state;
        });
      },
      autoPoll: false,
      now,
    });

    const rentcastProvider = createRentCastClient({ fetchImpl });
    const rentcastService = createRentCastService({
      provider: rentcastProvider,
      now,
      getPublicView: readRentCastPublicView,
      readRentCastSecret() {
        const s = store.read();
        if (s.rentcast.apiKey) return s.rentcast.apiKey;
        const envKey = typeof env.RENTCAST_API_KEY === 'string' ? env.RENTCAST_API_KEY.trim() : '';
        return envKey || null;
      },
      saveApiKey({ apiKey, verifiedAt }) {
        store.update((s) => {
          s.rentcast.apiKey = apiKey;
          s.rentcast.verifiedAt = verifiedAt;
        });
      },
      saveSettings(patch) {
        store.update((s) => {
          if (patch.monthlyCap !== undefined) s.rentcast.monthlyCap = patch.monthlyCap;
          if (patch.autoRefresh !== undefined) s.rentcast.autoRefresh = patch.autoRefresh;
        });
      },
      removeApiKey() {
        store.update((s) => {
          s.rentcast.apiKey = null;
          s.rentcast.verifiedAt = null;
        });
      },
      reserveMonthlyCall(monthKey) {
        let result = { allowed: false, used: 0, cap: DEFAULT_RENTCAST_MONTHLY_CAP };
        store.update((s) => {
          const cap = s.rentcast.monthlyCap ?? DEFAULT_RENTCAST_MONTHLY_CAP;
          const used = s.counters.rentcastCalls[monthKey] ?? 0;
          if (used >= cap) {
            result = { allowed: false, used, cap };
            return;
          }
          s.counters.rentcastCalls[monthKey] = used + 1;
          result = { allowed: true, used: used + 1, cap };
        });
        return result;
      },
      isRemoteRequest: isRemoteReq,
      isRecentSignIn: isRecentReq,
    });

    const mcpSetupService = createMcpSetupService({
      now,
      getCatalog: () => ({ tools: toolCatalog(db), prompts: promptCatalog(db) }),
      allowSuggestions: (on) => allowSuggestions(db, on),
      getSnapshot() {
        const s = store.read();
        const usage = listStaticTokenUsage(db);
        const effUrl = effectivePublicUrl();
        const enabledVal = mcpIsEnabled();
        return {
          enabledManagedBy: envMcpEnabled !== null ? 'environment' : 'app',
          publicUrlManagedBy: envMcpPublicUrl ? 'environment' : 'app',
          lockedReason:
            envMcpEnabled !== null || envMcpPublicUrl
              ? 'Some AI agent settings are pinned by Cloudflare Worker environment variables.'
              : null,
          enabled: enabledVal,
          configuredEnabled: enabledVal,
          hasPassword: true,
          suggestions: suggestionsAllowed(db),
          publicUrl: envMcpPublicUrl || s.mcp.publicUrl || null,
          knownHttpsUrl: effUrl,
          localStdioPath: null,
          standalonePort: null,
          envTokenSet: Boolean(envMcpToken),
          clients: listAuthorizedApps(db, Math.floor(now() / 1000)),
          tokens: s.mcp.tokens.map((t) => ({
            id: t.id,
            name: t.name,
            createdAt: t.createdAt,
            lastUsedAt: usage.get(t.id) ?? null,
          })),
        };
      },
      async saveSettingsAndReload(patch) {
        store.update((s) => {
          if (patch.enabled !== undefined) s.mcp.enabled = patch.enabled;
          if (patch.publicUrl !== undefined) s.mcp.publicUrl = patch.publicUrl;
        });
        activeState = buildState(activeHostname);
      },
      addToken(tokenRecord) {
        store.update((s) => {
          s.mcp.tokens.push(tokenRecord);
        });
      },
      revokeToken(tokenId) {
        let removed = false;
        store.update((s) => {
          const before = s.mcp.tokens.length;
          s.mcp.tokens = s.mcp.tokens.filter((t) => t.id !== tokenId);
          removed = s.mcp.tokens.length < before;
        });
        if (removed) deleteStaticTokenUsage(db, tokenId);
        return removed;
      },
      revokeClient(clientId) {
        return revokeClient(db, clientId);
      },
      revokeAllClients({ includeTokens } = {}) {
        const res = revokeAllAccess(db);
        let removedTokens = 0;
        if (includeTokens) {
          store.update((s) => {
            removedTokens = s.mcp.tokens.length;
            s.mcp.tokens = [];
          });
          clearStaticTokenUsage(db);
        }
        return { ...res, staticTokens: removedTokens };
      },
      isRemoteRequest: isRemoteReq,
      isRecentSignIn: isRecentReq,
    });

    const mcpMiddleware = createCfMcpMiddleware({
      db,
      environment: () => resolvePlaidConfig(store.read()).plaidEnv,
      isEnabled: mcpIsEnabled,
      getPublicUrl: effectivePublicUrl,
      verifyPassword,
      apiToken: envMcpToken,
      getStaticTokens: () => store.read().mcp.tokens,
      rateLimiter,
      now,
    });

    const knownMigrationSet = new Set(migrations.map((m) => m.name));
    // The password here is always the APP_PASSWORD secret, so it is never replaced.
    const hostRentcastKey = typeof env.RENTCAST_API_KEY === 'string' ? env.RENTCAST_API_KEY.trim() : '';
    const planCfSetup = (setup) =>
      planMoveSetup(setup, {
        plaidLocked: resolvePlaidConfig(store.read()).envManaged,
        rentcastLocked: Boolean(hostRentcastKey),
        passwordKept: true,
      });
    const backupsService = createCfBackupsService({
      db,
      getMode: () => resolvePlaidConfig(store.read()).mode,
      getCurrentVersion: () => APP_VERSION,
      knownMigrations: knownMigrationSet,
      getLinkGuardConfig: () => {
        const c = resolvePlaidConfig(store.read());
        return {
          mode: c.mode,
          databasePath: 'cloudflare-do',
          plaid: {
            enabled: c.enabled,
            env: c.plaidEnv,
            clientId: c.clientId,
          },
        };
      },
      getMoveSetup: () => {
        const settings = store.read();
        const c = resolvePlaidConfig(settings);
        return collectMoveSetup(settings, {
          plaidFromEnv: c.envManaged
            ? { clientId: c.clientId, secret: c.secret, env: c.plaidEnv, unlimited: c.connectionLimit === 0 }
            : null,
          rentcastFromEnv: hostRentcastKey || null,
          nowIso: new Date(now()).toISOString(),
        });
      },
      planSetup: planCfSetup,
      afterRestore: async (restored, setup) => {
        if (setup) store.update((s) => applyMoveSetup(s, setup, planCfSetup(setup)));
        const rows = Array.isArray(restored?.prodCountsByClient) ? restored.prodCountsByClient : [];
        if (rows.length > 0) {
          store.update((s) => {
            for (const row of rows) {
              if (!row?.plaid_client) continue;
              const prev = s.counters.productionConnections[row.plaid_client] ?? 0;
              const cnt = Number(row.cnt) || 0;
              if (cnt > prev) s.counters.productionConnections[row.plaid_client] = cnt;
            }
          });
        }
        const c = resolvePlaidConfig(store.read());
        if (c.enabled && c.fingerprint) {
          backfillConnectionPlaidClient(db, c.plaidEnv, c.fingerprint);
          raiseProductionCounter(c.fingerprint, productionConnectionsUsed(db, c.fingerprint));
        }
        activeState = buildState(activeHostname);
      },
      isRemoteRequest: isRemoteReq,
      isRecentSignIn: isRecentReq,
      now,
    });

    const diagnosticsService = createDiagnosticsService(() => {
      const s = store.read();
      const c = resolvePlaidConfig(s);
      const keysSummary = c.envManaged
        ? {
            clientIdSaved: Boolean(c.clientId),
            sandboxSaved: Boolean(c.enabled && c.plaidEnv === 'sandbox'),
            sandboxVerified: false,
            productionSaved: Boolean(c.enabled && c.plaidEnv === 'production'),
            productionVerified: false,
            realBanksActive: Boolean(c.enabled && c.plaidEnv === 'production'),
          }
        : {
            clientIdSaved: Boolean(s.plaid.clientId),
            sandboxSaved: Boolean(s.plaid.secrets.sandbox),
            sandboxVerified: Boolean(s.plaid.verifiedAt.sandbox),
            productionSaved: Boolean(s.plaid.secrets.production),
            productionVerified: Boolean(s.plaid.verifiedAt.production),
            realBanksActive: Boolean(
              s.plaid.liveSince && s.plaid.secrets.production && s.plaid.verifiedAt.production
            ),
          };
      return {
        version: APP_VERSION,
        nodeVersion: typeof process !== 'undefined' && process.version ? process.version : 'unknown',
        platform: 'cloudflare',
        cloudHost: 'Cloudflare Workers',
        inDocker: false,
        database: { locationKind: 'cloudflare_do', customPath: false },
        mode: c.mode,
        environment: c.plaidEnv,
        plaidEnabled: c.enabled,
        linkMode: c.linkMode,
        plan: c.plan,
        sources: {
          plaid: c.envManaged ? 'environment' : 'app',
          password: 'environment',
          publicUrl: env.PUBLIC_URL || env.MCP_PUBLIC_URL ? 'environment' : 'app',
          redirectUri: c.redirectUriManagedBy,
          linkMode: c.linkModeManagedBy,
        },
        keys: keysSummary,
        passwordSet: true,
        remoteAccessConfigured: true,
        redirectUriConfigured: Boolean(c.redirectUri),
        mcpEnabled: mcpIsEnabled(),
        db,
        now,
      };
    });

    const envHosts = parseAllowedHostsEnv(env.ALLOWED_HOSTS);
    const allowedHosts = [...new Set([...(reqHostname ? [reqHostname] : []), ...envHosts])];

    const envGithubUpdateToken =
      typeof env.GITHUB_UPDATE_TOKEN === 'string' && env.GITHUB_UPDATE_TOKEN.trim()
        ? env.GITHUB_UPDATE_TOKEN.trim()
        : null;
    const updateActionService = createUpdateActionService({
      now,
      fetchImpl,
      getVersionStatus: () => {
        const base = updates.status();
        const storedRepo = normalizeGithubRepo(store.read().updates?.deployRepo);
        if (storedRepo && !base.deployRepo) {
          const isDistinct = !APP_REPO || storedRepo.toLowerCase() !== APP_REPO.toLowerCase();
          return {
            ...base,
            deployRepo: storedRepo,
            deployRepoUrl: `https://github.com/${storedRepo}`,
            syncActionsUrl: isDistinct ? `https://github.com/${storedRepo}/actions` : null,
            syncWorkflowUrl: isDistinct ? `https://github.com/${storedRepo}/actions/workflows/sync-upstream-pr.yml` : null,
          };
        }
        return base;
      },
      refreshVersion: () => updates.refresh({ force: true }),
      getPublicView() {
        const s = store.read();
        return {
          githubTokenSaved: Boolean(s.updates?.githubToken),
          deployRepo: s.updates?.deployRepo ?? null,
          verifiedAt: s.updates?.verifiedAt ?? null,
          lastSyncAt: s.updates?.lastSyncAt ?? null,
          lastSyncVersion: s.updates?.lastSyncVersion ?? null,
        };
      },
      readGithubToken() {
        return envGithubUpdateToken || store.read().updates?.githubToken || null;
      },
      isGithubTokenManagedByEnv: () => Boolean(envGithubUpdateToken),
      getDefaultDeployRepo: () => effectiveDeployRepo,
      getUpstreamRepo: () => APP_REPO,
      saveGithubConfig({ githubToken, deployRepo, verifiedAt }) {
        store.update((s) => {
          s.updates.githubToken = githubToken;
          s.updates.deployRepo = deployRepo;
          s.updates.verifiedAt = verifiedAt;
        });
      },
      removeGithubToken() {
        store.update((s) => {
          s.updates.githubToken = null;
          s.updates.verifiedAt = null;
        });
      },
      recordUpdateTrigger({ version, at }) {
        store.update((s) => {
          s.updates.lastSyncAt = at;
          s.updates.lastSyncVersion = version;
        });
      },
      inspectLocal: () => ({
        supported: false,
        eligible: false,
        reason: null,
        canAutoRestart: false,
      }),
      isRemoteRequest: isRemoteReq,
      isRecentSignIn: isRecentReq,
    });

    const bankFeeds = buildBankFeeds(cfg);
    const app = createApp({
      db,
      bankFeeds,
      plaid,
      allowedHosts,
      webLogin,
      connectionLimit: cfg.connectionLimit,
      mode: cfg.mode,
      linkMode: cfg.linkMode,
      clientFingerprint: cfg.fingerprint,
      getProductionConnectionsUsed: () => getProductionUsed(cfg),
      onBeforeConnectionRemoved: (conn, { usedFp } = {}) => {
        if (conn?.environment === 'production') {
          const targetFp = conn.plaid_client || cfg.fingerprint;
          if (targetFp) raiseProductionCounter(targetFp, Math.max(usedFp || 0, getProductionUsed(cfg)));
        }
      },
      refreshProperty: (id, opts) => rentcastService.refreshProperty(db, cfg.plaidEnv, id, opts),
      addressSuggest: (q, opts) => addressSuggester.suggest(q, opts),
      updates,
      sampleData,
      version: APP_VERSION,
      preAuthRoutes: [(targetApp) => targetApp.use(mcpMiddleware)],
      routes: [
        createPlaidSetupRoutes({ plaidSetup, webLogin }),
        createLinkSessionRoutes({
          linkSessions,
          getCurrentLinkSessions: () => activeState?.linkSessions ?? linkSessions,
        }),
        createRentCastSetupRoutes({ rentcastService }),
        createBankFeedRoutes({ bankFeeds, isRemoteRequest: isRemoteReq, isRecentSignIn: isRecentReq }),
        createMcpSetupRoutes({ mcpSetupService }),
        createBackupRoutes({ backupsService }),
        createDiagnosticsRoutes({ diagnosticsService }),
        createUpdateActionRoutes({ updateService: updateActionService }),
      ],
      capabilities: {
        plaidSetup: true,
        linkSessions: true,
        password: false,
        diagnostics: true,
        backups: true,
        mcpSetup: true,
        realEstateSetup: true,
        inAppUpdates: true,
      },
    });

    return { app, plaid, webLogin, linkSessions, cfg, bankFeeds };
  }

  function ensureState(hostname) {
    if (!activeState || (hostname && activeHostname !== hostname)) {
      activeHostname = hostname || activeHostname;
      activeState = buildState(activeHostname);
    }
    return activeState;
  }

  async function serveAsset(request) {
    if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') {
      return new Response('Static assets binding missing.', { status: 500 });
    }
    const url = new URL(request.url);
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404 && url.pathname === '/') {
      const indexUrl = new URL('/index.html', url.origin);
      return env.ASSETS.fetch(new Request(indexUrl.toString(), request));
    }
    return res;
  }

  async function handleFetch(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    if (url.protocol === 'https:' && !knownPublicUrl) {
      knownPublicUrl = url.origin;
    }

    // 1. Refuse everything sensitive until APP_PASSWORD (>= 12 chars) is configured.
    const pwdState = resolvePasswordState();
    if (!pwdState.ok) {
      if (pathname === '/healthz' && (method === 'GET' || method === 'HEAD')) {
        return addNoStore(
          Response.json({ ok: true, app: 'personal-finance-dashboard', version: APP_VERSION, configured: false }),
          '/api/'
        );
      }
      if ((method === 'GET' || method === 'HEAD') && SETUP_STATIC_FILES.has(pathname)) {
        return addSecurityHeaders(await serveAsset(request));
      }
      if (pathname.startsWith('/api/') || isMcpPath(pathname) || pathname === '/login' || pathname === '/logout') {
        return addSecurityHeaders(
          new Response(
            JSON.stringify({
              code: 'PASSWORD_NOT_CONFIGURED',
              error: `Set APP_PASSWORD (at least ${MIN_PASSWORD_LENGTH} characters) in Cloudflare Worker Settings -> Variables and Secrets.`,
            }),
            {
              status: 503,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
              },
            }
          )
        );
      }
      return addSecurityHeaders(
        new Response(setupRequiredHtml(pwdState.reason), {
          status: 503,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        })
      );
    }

    const hostname = url.hostname.toLowerCase();
    const state = ensureState(hostname);
    if (!state) {
      return new Response('Configuration unavailable.', { status: 503 });
    }

    // 2. Allow unauthenticated access ONLY to explicit login/link-return static assets.
    if ((method === 'GET' || method === 'HEAD') && PUBLIC_FILES.has(pathname)) {
      const host = (request.headers.get('host') || hostname).toLowerCase().replace(/:\d+$/, '');
      const envHosts = new Set(['localhost', '127.0.0.1', '[::1]', hostname, ...parseAllowedHostsEnv(env.ALLOWED_HOSTS)]);
      if (!envHosts.has('*') && !envHosts.has(host)) {
        return new Response('Host not allowed.', { status: 403 });
      }
      return addSecurityHeaders(await serveAsset(request));
    }

    // 3. Dispatch through Express app (runs Host check, CSRF, JSON parser, MCP/OAuth, webLogin.guard, and API routes).
    const response = await state.app.handle(request);

    if ((response.status >= 200 && response.status < 300) || response.status === 404) {
      try {
        await ensureSyncAlarm();
      } catch {
        // Never fail a user request if alarm scheduling transiently errors.
      }
    }

    // 4. If a GET/HEAD non-API non-MCP request passed auth (did not 302/401/403) and hit 404, serve static asset.
    if (
      response.status === 404 &&
      (method === 'GET' || method === 'HEAD') &&
      !pathname.startsWith('/api/') &&
      !isMcpPath(pathname)
    ) {
      const assetRes = await serveAsset(request);
      if (assetRes.status !== 404) {
        return addSecurityHeaders(assetRes);
      }
    }

    return addNoStore(response, pathname);
  }

  async function ensureSyncAlarm() {
    if (alarmCheckedInIsolate) return false;
    if (
      !ctx?.storage ||
      typeof ctx.storage.getAlarm !== 'function' ||
      typeof ctx.storage.setAlarm !== 'function'
    ) {
      return false;
    }
    if (!resolvePasswordState().ok) return false;
    const cfg = resolvePlaidConfig(store.read());
    if (!cfg.enabled && !hasBankFeed()) return false;
    const existing = await ctx.storage.getAlarm();
    if (existing == null) {
      await ctx.storage.setAlarm(now() + AUTO_SYNC_INTERVAL_MS);
      alarmCheckedInIsolate = true;
      return true;
    }
    alarmCheckedInIsolate = true;
    return false;
  }

  async function syncBanks(cfg) {
    // The running app's own feed, when there is one, so two syncs never overlap.
    const bankFeeds = activeState?.bankFeeds ?? buildBankFeeds(cfg);
    return [...(await syncAll(db, buildPlaidClient(cfg), { now: new Date(now()) })), ...(await bankFeeds.sync())];
  }

  async function runScheduledSync() {
    const settings = store.read();
    const cfg = resolvePlaidConfig(settings);
    if (!cfg.enabled && !hasBankFeed()) {
      return { ok: true, skipped: true, reason: 'plaid_not_configured', results: [] };
    }
    const results = await syncBanks(cfg);
    return { ok: true, skipped: false, results };
  }

  async function handleAlarm() {
    alarmCheckedInIsolate = false;
    if (!resolvePasswordState().ok) {
      return { ok: true, skipped: true, reason: 'password_not_configured', results: [] };
    }
    const settings = store.read();
    const cfg = resolvePlaidConfig(settings);
    if (!cfg.enabled && !hasBankFeed()) {
      return { ok: true, skipped: true, reason: 'plaid_not_configured', results: [] };
    }
    if (ctx?.storage && typeof ctx.storage.setAlarm === 'function') {
      await ctx.storage.setAlarm(now() + AUTO_SYNC_INTERVAL_MS);
      alarmCheckedInIsolate = true;
    }
    try {
      const results = await syncBanks(cfg);
      return { ok: true, skipped: false, results };
    } catch (err) {
      console.error('[personal-finance-dashboard] scheduled sync alarm failed:', err?.message || err);
      return { ok: false, error: err?.message || 'Scheduled sync failed', results: [] };
    }
  }

  return {
    db,
    store,
    fetch: handleFetch,
    alarm: handleAlarm,
    ensureSyncAlarm,
    runScheduledSync,
  };
}

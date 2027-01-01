/**
 * In-process runtime for Personal Finance Dashboard (architecture D4, D5, D12).
 *
 * Owns the settings store, the long-lived sign-in rate limiter, the stable
 * HTTP listeners (main port, optional public web port, optional MCP port),
 * and generation-scoped resources (resolved config, SQLite handle, Plaid
 * client, Express web app, optional MCP app, sync schedule, follow-up timers).
 *
 * `reload()` applies settings changes without restarting the process (D5):
 *   1. Runs one at a time; concurrent callers queue.
 *   2. Skips work if nothing effective changed.
 *   3. Runs the optional link-session guard in exact D5 order (pause -> wait -> check).
 *   4. Pauses the sync schedule and waits for any sync in progress to finish.
 *   5. Builds the entire next generation first (all-or-nothing: any failure leaves
 *      the current generation serving untouched).
 *   6. Opens any new ports (public / MCP) BEFORE staging sessions or swapping;
 *      a port failure leaves both databases and the current generation untouched.
 *   7. Swaps synchronously with no `await` inside: moves unexpired web sessions
 *      (preserving `created_at`) and copies `ui_settings` when switching DB files,
 *      switches `current`, deletes moved sessions from the old DB, and cancels
 *      every timer on the old generation.
 *   8. Retires unwanted old listeners without waiting for open connections,
 *      keeps the sync schedule's due time without triggering a fresh 10-second
 *      sync, re-arms follow-up syncs, and notifies the link-session service.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import Database from 'better-sqlite3';
import { backupDatabase, openDatabase } from './db/index.js';
import { createPlaidClient } from './plaid/client.js';
import { createPlaidSetupRoutes, createPlaidSetupService } from './plaid/setup.js';
import {
  backfillConnectionPlaidClient,
  otherAccountProductionConnections,
  productionConnectionsUsed,
} from './services/connections.js';
import { createApp } from './app.js';
import { createLocalSampleData } from './sample/local.js';
import { promptCatalog, toolCatalog } from './mcp/core.js';
import { allowSuggestions, suggestionsAllowed } from './services/suggestions.js';
import { createMcpHttpApp, createMcpRouter, isMcpPath } from './mcp/http.js';
import {
  clearStaticTokenUsage,
  deleteStaticTokenUsage,
  listAuthorizedApps,
  listStaticTokenUsage,
  purgeOlderMcpAuthRows,
  revokeAllAccess,
  revokeClient as revokeMcpOAuthClient,
} from './mcp/auth.js';
import { createLoginRateLimiter, createWebLogin, purgeOlderWebSessions } from './webAuth.js';
import { createUpdateChecker, readPackageInfo } from './updates.js';
import { clientFingerprint, createSettingsStore } from './settings/store.js';
import { resolveConfig } from './settings/resolve.js';
import { applyMoveSetup, collectMoveSetup, planMoveSetup } from './services/moveSetup.js';
import { createPasswordVerifier, hashPassword, validatePassword } from './settings/password.js';
import { createPasswordRoutes, createPasswordService } from './services/password.js';
import { createMcpSetupRoutes, createMcpSetupService } from './services/mcpSetup.js';
import {
  classifyDatabaseLocation,
  createDiagnosticsRoutes,
  createDiagnosticsService,
  detectInDocker,
} from './diagnostics/index.js';
import {
  checkReloadAllowedForLinkSessions,
  countPendingNewProductionSessions,
  createLinkSessionRoutes,
  createLinkSessionsService,
} from './services/linkSessions.js';
import {
  createBackupRoutes,
  createBackupsService,
  createCleanSnapshotBytes,
  prepareRestoredStagingDb,
} from './services/backups.js';
import { createAutoBackup } from './services/autoBackup.js';
import { browseFolders, createFolderRoutes } from './services/folders.js';
import { createWatchedFolder } from './services/watchedFolder.js';
import { createAddressSuggester } from './properties/addressSuggest.js';
import { createRentCastClient } from './properties/rentcast.js';
import { createRentCastService, createRentCastSetupRoutes } from './properties/setup.js';
import { createSimpleFinClient } from './providers/simplefin.js';
import { createBankFeedRoutes, createBankFeeds } from './services/bankFeeds.js';
import { createUpdateActionRoutes, createUpdateActionService } from './updates/service.js';
import { applyLocalGitUpdate, detectGitOriginRepo, inspectLocalGitUpdate } from './updates/localApply.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FOLLOW_UP_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_FOLLOW_UP_DELAYS_MS = [60_000, 5 * 60_000];
const DEFAULT_OLD_DB_CLOSE_GRACE_MS = 30_000;
const DEFAULT_SYNC_INITIAL_DELAY_MS = 10_000;
const DEFAULT_LISTENER_CLOSE_GRACE_MS = 2_000;
const DEFAULT_STOP_CONNECTION_GRACE_MS = 250;
const DEFAULT_STOP_SYNC_WAIT_MS = 1_000;
const DEFAULT_STOP_EXCHANGE_WAIT_MS = 1_600;
const DEFAULT_RELOAD_LINK_WAIT_MS = 35_000;

function normalizeDbKey(databasePath) {
  return databasePath === ':memory:' ? ':memory:' : path.resolve(databasePath);
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function ensureWebSessionsTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash  TEXT PRIMARY KEY,
    expires_at  INTEGER NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

function ensureUiSettingsTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ui_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

/**
 * Stages unexpired web sessions into `nextDb` (preserving exact `created_at`
 * and `expires_at`) and copies `ui_settings` only if `nextDb` has none.
 * Returns the list of staged session `token_hash` values so they can be deleted
 * from `oldDb` once the swap succeeds (move semantics, D5 + Invariant I6).
 */
function stageCrossDbState(oldDb, nextDb, nowSeconds, minCreatedAt = null) {
  const sessionRows = tableExists(oldDb, 'web_sessions')
    ? Number.isInteger(minCreatedAt)
      ? oldDb
          .prepare(
            "SELECT token_hash, expires_at, created_at FROM web_sessions WHERE expires_at > ? AND CAST(strftime('%s', created_at) AS INTEGER) >= ?"
          )
          .all(nowSeconds, minCreatedAt)
      : oldDb
          .prepare('SELECT token_hash, expires_at, created_at FROM web_sessions WHERE expires_at > ?')
          .all(nowSeconds)
    : [];
  const targetHasSessionsTable = tableExists(nextDb, 'web_sessions');

  let uiRows = [];
  if (tableExists(oldDb, 'ui_settings')) {
    const rows = oldDb.prepare('SELECT key, value_json, updated_at FROM ui_settings').all();
    if (rows.length > 0) {
      const targetHasRows =
        tableExists(nextDb, 'ui_settings') &&
        nextDb.prepare('SELECT COUNT(*) FROM ui_settings').pluck().get() > 0;
      if (!targetHasRows) uiRows = rows;
    }
  }

  if (!targetHasSessionsTable && sessionRows.length === 0 && uiRows.length === 0) return [];

  // Make nextDb.web_sessions match oldDb's unexpired sessions exactly (all or
  // nothing), so even if a previous post-swap delete from oldDb failed, a
  // signed-out session can never come back when switching modes again (I6).
  const copyAll = nextDb.transaction(() => {
    if (targetHasSessionsTable || sessionRows.length > 0) {
      ensureWebSessionsTable(nextDb);
      nextDb.prepare('DELETE FROM web_sessions').run();
      if (sessionRows.length > 0) {
        const insertSession = nextDb.prepare(
          'INSERT OR REPLACE INTO web_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)'
        );
        for (const r of sessionRows) {
          insertSession.run(r.token_hash, r.expires_at, r.created_at);
        }
      }
    }

    if (uiRows.length > 0) {
      ensureUiSettingsTable(nextDb);
      const insertUi = nextDb.prepare(
        'INSERT OR REPLACE INTO ui_settings (key, value_json, updated_at) VALUES (?, ?, ?)'
      );
      for (const r of uiRows) {
        insertUi.run(r.key, r.value_json, r.updated_at);
      }
    }
  });
  copyAll();

  return sessionRows.map((r) => r.token_hash);
}

/** Removes moved sessions from a database (after a swap succeeds, or on rollback). */
function deleteSessionsByHash(targetDb, tokenHashes) {
  if (!tokenHashes.length || !tableExists(targetDb, 'web_sessions')) return;
  const del = targetDb.prepare('DELETE FROM web_sessions WHERE token_hash = ?');
  const tx = targetDb.transaction((hashes) => {
    for (const h of hashes) del.run(h);
  });
  tx(tokenHashes);
}

/**
 * Deterministic SHA-256 fingerprint of all effective settings that require a
 * generation swap. Stores only the hash digest so no plain-text secrets are
 * kept together in memory (D6).
 */
function configFingerprint(cfg) {
  const payload = JSON.stringify({
    mode: cfg.mode,
    databasePath: cfg.databasePath,
    port: cfg.port,
    host: cfg.host,
    allowedHosts: cfg.allowedHosts,
    syncIntervalHours: cfg.syncIntervalHours,
    updateCheck: cfg.updateCheck,
    plaid: {
      enabled: cfg.plaid.enabled,
      clientId: cfg.plaid.clientId ?? null,
      secret: cfg.plaid.secret ?? null,
      env: cfg.plaid.env,
      redirectUri: cfg.plaid.redirectUri ?? null,
      linkMode: cfg.plaid.linkMode,
      connectionLimit: cfg.plaid.connectionLimit,
      countryCodes: cfg.plaid.countryCodes,
      language: cfg.plaid.language,
    },
    web: {
      enabled: cfg.web.enabled,
      publicUrl: cfg.web.publicUrl ?? null,
      port: cfg.web.port,
      loginOnMainPort: cfg.web.loginOnMainPort,
      hasPassword: cfg.web.hasPassword,
      password: cfg.web.password ?? null,
      passwordHash: cfg.web.passwordHash ?? null,
    },
    mcp: {
      enabled: cfg.mcp.enabled,
      ownerPassphrase: cfg.mcp.ownerPassphrase ?? null,
      passwordHash: cfg.mcp.passwordHash ?? null,
      apiToken: cfg.mcp.apiToken ?? null,
      publicUrl: cfg.mcp.publicUrl ?? null,
      port: cfg.mcp.port,
      host: cfg.mcp.host,
      standaloneEnabled: Boolean(cfg.mcp.standaloneEnabled),
    },
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function logResults(label, results, { log, warn }) {
  for (const r of results) {
    if (r.ok) {
      log(`[${label}] connection ${r.connectionId}: +${r.added} new, ${r.modified} updated, ${r.removed} removed`);
    } else {
      warn(`[${label}] connection ${r.connectionId}: ${r.status} (${r.errorCode ?? r.error})`);
    }
  }
}

function listenServer(server, port, host, label) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      reject(new Error(`Could not start ${label} on ${host}:${port}: ${err?.message || err}`));
    };
    server.once('error', onError);
    server.listen(port, host, (err) => {
      server.off('error', onError);
      if (err) {
        return reject(new Error(`Could not start ${label} on ${host}:${port}: ${err?.message || err}`));
      }
      resolve(server.address());
    });
  });
}

function closeServerForce(server, graceMs = DEFAULT_STOP_CONNECTION_GRACE_MS) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let forceTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (forceTimer) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
      resolve();
    };
    try {
      server.close(finish);
      server.closeIdleConnections?.();
    } catch {
      finish();
      return;
    }
    forceTimer = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {
        // Ignore close errors.
      }
      finish();
    }, graceMs);
    forceTimer.unref?.();
  });
}

function parseSqliteUtcMs(timestamp) {
  if (!timestamp || typeof timestamp !== 'string') return NaN;
  const iso = timestamp.includes('T') ? timestamp : `${timestamp.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

/**
 * Creates the application runtime (architecture D4, D5, D12).
 * Call `await runtime.start()` to open listeners and start schedules,
 * `await runtime.reload()` to apply updated settings without a restart,
 * and `await runtime.stop()` to shut down cleanly.
 */
export function createRuntime({
  env = process.env,
  loadDotenv = env === process.env,
  rootDir = ROOT_DIR,
  dataDir,
  openDb = openDatabase,
  createPlaid = createPlaidClient,
  plaidFactory = createPlaid,
  createPlaidSetup = createPlaidSetupService,
  propertyProvider = createRentCastClient(),
  bankFeedProvider = createSimpleFinClient(),
  addressSuggester = createAddressSuggester(),
  createMcpApp = createMcpHttpApp,
  createRouteGroups,
  linkGuard,
  updates: updatesOverride,
  updateFetch = globalThis.fetch,
  localUpdateOps = null,
  pkg = readPackageInfo(),
  inDocker = detectInDocker({ env }),
  now = () => Date.now(),
  followUpDelaysMs = DEFAULT_FOLLOW_UP_DELAYS_MS,
  oldDbCloseGraceMs = DEFAULT_OLD_DB_CLOSE_GRACE_MS,
  syncInitialDelayMs = DEFAULT_SYNC_INITIAL_DELAY_MS,
  listenerCloseGraceMs = DEFAULT_LISTENER_CLOSE_GRACE_MS,
  stopConnectionGraceMs = DEFAULT_STOP_CONNECTION_GRACE_MS,
  stopSyncWaitMs = DEFAULT_STOP_SYNC_WAIT_MS,
  stopExchangeWaitMs = DEFAULT_STOP_EXCHANGE_WAIT_MS,
  reloadLinkWaitMs = DEFAULT_RELOAD_LINK_WAIT_MS,
  selfTestTimeoutMs,
  autoPollLinkSessions = true,
  autoBackupDelayMs = 60_000,
  log = console.log,
  warn = console.warn,
  error = console.error,
} = {}) {
  if (loadDotenv) {
    dotenv.config({ path: path.join(rootDir, '.env'), quiet: true });
  }

  const resolvedDataDir = dataDir
    ? path.resolve(dataDir)
    : env.DATABASE_PATH && env.DATABASE_PATH !== ':memory:'
      ? path.dirname(path.resolve(rootDir, env.DATABASE_PATH))
      : path.join(rootDir, 'data');

  const store = createSettingsStore(resolvedDataDir);
  const rateLimiter = createLoginRateLimiter({ now });
  const envObservedProducts = {
    sandbox: { transactions: 'unknown', liabilities: 'unknown' },
    production: { transactions: 'unknown', liabilities: 'unknown' },
  };
  let redirectUriRejectedFor = null;

  let nextGenId = 1;
  let current = null;
  let started = false;
  let stopping = false;
  let stopped = false;

  let mainServer = null;
  let publicServer = null;
  let publicListenKey = null;
  let activePublicPort = null;

  let mcpServer = null;
  let mcpListenKey = null;

  // Old listeners closing asynchronously after a reload; tracked so stop() can force-close them.
  const retiringServers = new Set();
  // Retired generations waiting for in-flight requests to drain; tracked so stop() closes them too.
  const retiredGenerations = new Set();

  // Cached update checker so reloads that do not change updateCheck keep the daily cache.
  let cachedUpdates = null;
  let cachedUpdatesKey = null;
  let cachedGitOriginRepo;
  function getGitOriginRepo() {
    if (cachedGitOriginRepo === undefined) {
      try {
        cachedGitOriginRepo = localUpdateOps?.detectGitOriginRepo
          ? localUpdateOps.detectGitOriginRepo(rootDir)
          : detectGitOriginRepo(rootDir);
      } catch {
        cachedGitOriginRepo = null;
      }
    }
    return cachedGitOriginRepo;
  }

  // Next scheduled sync due timestamp (ms); preserved across reloads so reloads never trigger a 10s sync.
  let nextSyncDueAt = null;

  // Follow-up sync deadlines armed via afterLink, so a reload re-arms them on the new generation.
  const pendingFollowUps = new Set();

  // Serializes reload() and stop() calls so they run strictly one at a time (D5 step 1).
  let reloadQueue = Promise.resolve();

  // D5 step 3: holds link-session creation/completion HTTP requests during reload swap.
  let linkWorkPaused = false;
  let linkWorkResumeWaiters = [];
  function pauseLinkDispatch() {
    linkWorkPaused = true;
  }
  function resumeLinkDispatch() {
    linkWorkPaused = false;
    const waiters = linkWorkResumeWaiters;
    linkWorkResumeWaiters = [];
    for (const resolve of waiters) resolve();
  }
  function waitForLinkDispatchResume() {
    if (!linkWorkPaused) return Promise.resolve();
    return new Promise((resolve) => {
      linkWorkResumeWaiters.push(resolve);
    });
  }

  function getUpdateChecker(config) {
    if (updatesOverride !== undefined) return updatesOverride;
    const ic = config.installContext || {};
    const storedDeployRepo = store.read().updates?.deployRepo ?? null;
    const effectiveDeployRepo = ic.deployRepo || storedDeployRepo || getGitOriginRepo() || null;
    const key = `${config.updateCheck}:${config.cloudHost ?? ''}:${ic.installMethod ?? ''}:${effectiveDeployRepo ?? ''}:${ic.manageUrl ?? ''}`;
    if (!cachedUpdates || cachedUpdatesKey !== key) {
      cachedUpdates = createUpdateChecker({
        currentVersion: pkg.version,
        repo: pkg.repo,
        enabled: config.updateCheck,
        cloudHost: config.cloudHost,
        installMethod: ic.installMethod ?? null,
        deployRepo: effectiveDeployRepo,
        manageUrl: ic.manageUrl ?? null,
        getGithubToken: () => {
          const envTok = typeof env.GITHUB_UPDATE_TOKEN === 'string' ? env.GITHUB_UPDATE_TOKEN.trim() : '';
          return envTok || store.read().updates?.githubToken || null;
        },
        fetchImpl: updateFetch,
        now,
      });
      cachedUpdatesKey = key;
    }
    return cachedUpdates;
  }

  function retireServer(server) {
    if (!server) return;
    retiringServers.add(server);
    let forceTimer = null;
    const done = () => {
      if (forceTimer) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
      retiringServers.delete(server);
    };
    try {
      server.close(done);
      server.closeIdleConnections?.();
    } catch {
      done();
      return;
    }
    forceTimer = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {
        // Ignore close errors.
      }
      done();
    }, listenerCloseGraceMs);
    forceTimer.unref?.();
  }

  // Lives outside the generations: a settings change must not end someone's visit.
  const sampleData = createLocalSampleData();

  // In-memory high-water fallback when settings.json is unreadable/damaged (Item 3).
  const memProductionCounters = new Map();
  // Serializes Plaid setup mutations + reload so concurrent saves cannot clobber each other (Items 1, 9).
  let settingsMutationQueue = Promise.resolve();
  // Read-only cache for Production DB counts while in practice mode (Item 4: zero per-request open/migrate).
  let prodDbReadCache = { path: null, statKey: null, countsByFp: new Map() };

  function resolveCurrentConfig() {
    const settings = store.read();
    return resolveConfig(env, settings, { rootDir, dataDir: resolvedDataDir });
  }

  function productionDbPath() {
    return env.DATABASE_PATH
      ? path.resolve(rootDir, env.DATABASE_PATH)
      : path.join(resolvedDataDir, 'finance-production.db');
  }

  function statKeyForDb(dbPath) {
    try {
      const mainSt = fs.statSync(dbPath);
      let walPart = '';
      try {
        const walSt = fs.statSync(`${dbPath}-wal`);
        walPart = `|${walSt.mtimeMs}:${walSt.size}`;
      } catch {
        // No WAL file.
      }
      return `${mainSt.mtimeMs}:${mainSt.size}${walPart}`;
    } catch {
      return null;
    }
  }

  function withReadOnlyProductionDb(fn, fallback) {
    const prodPath = productionDbPath();
    if (current && !current.closed && normalizeDbKey(current.config.databasePath) === normalizeDbKey(prodPath)) {
      return fn(current.db);
    }
    if (prodPath === ':memory:' || !fs.existsSync(prodPath)) return fallback;
    let roDb = null;
    try {
      roDb = new Database(prodPath, { readonly: true, fileMustExist: true });
      return fn(roDb);
    } catch {
      return fallback;
    } finally {
      try {
        roDb?.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  function readProductionDbCountCached(fp, targetConfig, targetDb = null) {
    const prodPath = productionDbPath();
    const normProd = normalizeDbKey(prodPath);
    const liveDb =
      targetDb && normalizeDbKey(targetConfig.databasePath) === normProd
        ? targetDb
        : current && !current.closed && normalizeDbKey(current.config.databasePath) === normProd
          ? current.db
          : null;

    const cacheKey = fp || '';
    if (liveDb) {
      const count = productionConnectionsUsed(liveDb, fp);
      const statKey = prodPath !== ':memory:' ? statKeyForDb(prodPath) : null;
      if (statKey) {
        if (prodDbReadCache.path !== normProd || prodDbReadCache.statKey !== statKey) {
          prodDbReadCache = { path: normProd, statKey, countsByFp: new Map() };
        }
        prodDbReadCache.countsByFp.set(cacheKey, count);
      }
      return count;
    }

    if (prodPath === ':memory:') return 0;
    const statKey = statKeyForDb(prodPath);
    if (!statKey) return 0;

    if (
      prodDbReadCache.path === normProd &&
      prodDbReadCache.statKey === statKey &&
      prodDbReadCache.countsByFp.has(cacheKey)
    ) {
      return prodDbReadCache.countsByFp.get(cacheKey);
    }

    const count = withReadOnlyProductionDb((pdb) => productionConnectionsUsed(pdb, fp), 0);
    if (prodDbReadCache.path !== normProd || prodDbReadCache.statKey !== statKey) {
      prodDbReadCache = { path: normProd, statKey, countsByFp: new Map() };
    }
    prodDbReadCache.countsByFp.set(cacheKey, count);
    return count;
  }

  function readStoredCounterSafe(fp) {
    if (!fp) return 0;
    const memVal = memProductionCounters.get(fp) ?? 0;
    try {
      const storedVal = store.read().counters.productionConnections[fp] ?? 0;
      const best = Math.max(storedVal, memVal);
      memProductionCounters.set(fp, best);
      return best;
    } catch (err) {
      error('[runtime] settings counter read failed:', err instanceof Error ? err.name : 'Error');
      return memVal;
    }
  }

  function raiseProductionCounterSafe(fp, minValue) {
    if (!fp || !Number.isInteger(minValue) || minValue <= 0) return;
    const prevMem = memProductionCounters.get(fp) ?? 0;
    const target = Math.max(prevMem, minValue);
    memProductionCounters.set(fp, target);
    try {
      const currentStored = store.read().counters.productionConnections[fp] ?? 0;
      if (currentStored >= target) return;
      store.update((s) => {
        const prev = s.counters.productionConnections[fp] ?? 0;
        s.counters.productionConnections[fp] = Math.max(prev, target);
      });
    } catch (err) {
      // Never fail a bank link or status check if settings.json is damaged (Item 3).
      error('[runtime] settings counter write failed:', err instanceof Error ? err.name : 'Error');
    }
  }

  function getProductionConnectionsUsedFor(targetConfig, targetDb = null) {
    const fp = clientFingerprint(targetConfig.plaid.clientId);
    const counterVal = readStoredCounterSafe(fp);
    const dbCount = readProductionDbCountCached(fp, targetConfig, targetDb);
    return Math.max(counterVal, dbCount);
  }

  async function doMutatePlaidAndReload(mutateFn, reloadOpts = {}) {
    const existedBefore = fs.existsSync(store.path);
    const before = store.read();
    const beforeMode = before.mode;
    const beforePlaid = structuredClone(before.plaid);

    // D6: hand src/plaid/setup.js ONLY the Plaid group and mode (never password or counters).
    store.update((s) => {
      const draft = { mode: s.mode, plaid: s.plaid };
      mutateFn(draft);
      s.mode = draft.mode;
      s.plaid = draft.plaid;
    });

    try {
      const res = await reload(reloadOpts);
      const afterRedirectUri = store.read().plaid.redirectUri ?? null;
      if (afterRedirectUri !== (beforePlaid.redirectUri ?? null)) {
        redirectUriRejectedFor = null;
      }
      return res;
    } catch (err) {
      // Roll back ONLY mode & plaid atomically via store.update (temp file + fsync + rename),
      // so concurrent counter bumps (e.g. a bank linked during a running sync) are preserved!
      try {
        if (!existedBefore) {
          const cur = store.read();
          const hasOtherData =
            Object.keys(cur.counters.productionConnections).length > 0 ||
            Object.keys(cur.counters.rentcastCalls || {}).length > 0 ||
            Boolean(cur.rentcast?.apiKey) ||
            Boolean(cur.simplefin?.accessUrl) ||
            Boolean(cur.updates?.githubToken || cur.updates?.deployRepo) ||
            Boolean(cur.password) ||
            Boolean(cur.web.publicUrl) ||
            Boolean(cur.mcp?.enabled || cur.mcp?.publicUrl || cur.mcp?.tokens?.length) ||
            Boolean(cur.onboarding.completedAt);
          if (!hasOtherData) {
            fs.rmSync(store.path, { force: true });
          } else {
            store.update((s) => {
              s.mode = beforeMode;
              s.plaid = structuredClone(beforePlaid);
            });
          }
        } else {
          store.update((s) => {
            s.mode = beforeMode;
            s.plaid = structuredClone(beforePlaid);
          });
        }
      } catch (rbErr) {
        // Log only the error type (D6: never log settings contents) and signal failed rollback.
        error('[reload] rollback failed:', rbErr instanceof Error ? rbErr.name : 'Error');
        if (err && typeof err === 'object') {
          err.rollbackFailed = true;
        }
      }
      throw err;
    }
  }

  function mutatePlaidAndReload(mutateFn, reloadOpts = {}) {
    const run = settingsMutationQueue.then(
      () => doMutatePlaidAndReload(mutateFn, reloadOpts),
      () => doMutatePlaidAndReload(mutateFn, reloadOpts)
    );
    settingsMutationQueue = run.catch(() => {});
    return run;
  }

  async function doMutatePasswordAndReload(record) {
    const existedBefore = fs.existsSync(store.path);
    const before = store.read();
    const beforePassword = structuredClone(before.password);

    store.update((s) => {
      s.password = record;
    });

    try {
      return await reload();
    } catch (err) {
      try {
        if (!existedBefore) {
          const cur = store.read();
          const hasOtherData =
            Object.keys(cur.counters.productionConnections).length > 0 ||
            Object.keys(cur.counters.rentcastCalls || {}).length > 0 ||
            Boolean(cur.rentcast?.apiKey) ||
            Boolean(cur.simplefin?.accessUrl) ||
            Boolean(cur.updates?.githubToken || cur.updates?.deployRepo) ||
            Boolean(cur.plaid.clientId) ||
            Boolean(cur.plaid.secrets.sandbox) ||
            Boolean(cur.plaid.secrets.production) ||
            Boolean(cur.web.publicUrl) ||
            Boolean(cur.mcp?.enabled || cur.mcp?.publicUrl || cur.mcp?.tokens?.length) ||
            Boolean(cur.onboarding.completedAt);
          if (!hasOtherData) {
            fs.rmSync(store.path, { force: true });
          } else {
            store.update((s) => {
              s.password = structuredClone(beforePassword);
            });
          }
        } else {
          store.update((s) => {
            s.password = structuredClone(beforePassword);
          });
        }
      } catch (rbErr) {
        error('[reload] password rollback failed:', rbErr instanceof Error ? rbErr.name : 'Error');
        if (err && typeof err === 'object') {
          err.rollbackFailed = true;
        }
      }
      throw err;
    }
  }

  function mutatePasswordAndReload(record) {
    const run = settingsMutationQueue.then(
      () => doMutatePasswordAndReload(record),
      () => doMutatePasswordAndReload(record)
    );
    settingsMutationQueue = run.catch(() => {});
    return run;
  }

  /** Everything besides the data that a move to another copy takes along. */
  async function collectSetupToMove() {
    const cfg = current ? current.config : resolveCurrentConfig();
    const settings = store.read();
    return collectMoveSetup(settings, {
      plaidFromEnv:
        cfg.sources.plaid === 'environment'
          ? {
              clientId: cfg.plaid.clientId,
              secret: cfg.plaid.secret,
              env: cfg.plaid.env,
              unlimited: cfg.plaid.connectionLimit === 0,
            }
          : null,
      password: cfg.web.password ? await hashPassword(cfg.web.password) : settings.password,
      nowIso: new Date(now()).toISOString(),
    });
  }

  function planSetupHere(setup) {
    const cfg = current ? current.config : resolveCurrentConfig();
    return planMoveSetup(setup, {
      plaidLocked: cfg.sources.plaid === 'environment',
      passwordKept: Boolean(cfg.web.hasPassword),
    });
  }

  /** Restores a backup and, when it came from a move, the keys and password in it. All or nothing. */
  function restoreAndReload({ sqliteBytes, setup = null }) {
    const work = async () => {
      const plan = planSetupHere(setup);
      const existedBefore = fs.existsSync(store.path);
      const before = store.read();
      if (plan?.take.length) store.update((s) => applyMoveSetup(s, setup, plan));
      try {
        const result = await reload({
          force: true,
          restoringBackup: true,
          restoreSqliteBytes: sqliteBytes,
        });
        return { ...result, setup: plan };
      } catch (err) {
        if (plan?.take.length) {
          try {
            if (!existedBefore) fs.rmSync(store.path, { force: true });
            else {
              store.update((s) => {
                for (const part of ['plaid', 'simplefin', 'rentcast', 'password']) s[part] = before[part];
              });
            }
          } catch (rbErr) {
            error('[reload] restoring the previous settings failed:', rbErr instanceof Error ? rbErr.name : 'Error');
          }
        }
        throw err;
      }
    };
    const run = settingsMutationQueue.then(work, work);
    settingsMutationQueue = run.catch(() => {});
    return run;
  }

  async function doMutateMcpAndReload(patch) {
    const existedBefore = fs.existsSync(store.path);
    const before = store.read();
    const beforeEnabled = before.mcp.enabled;
    const beforePublicUrl = before.mcp.publicUrl;

    store.update((s) => {
      if (patch.enabled !== undefined) s.mcp.enabled = patch.enabled;
      if (patch.publicUrl !== undefined) s.mcp.publicUrl = patch.publicUrl;
    });

    try {
      return await reload();
    } catch (err) {
      try {
        if (!existedBefore) {
          const cur = store.read();
          const hasOtherData =
            Object.keys(cur.counters.productionConnections).length > 0 ||
            Boolean(cur.plaid.clientId) ||
            Boolean(cur.plaid.secrets.sandbox) ||
            Boolean(cur.plaid.secrets.production) ||
            Boolean(cur.password) ||
            Boolean(cur.web.publicUrl) ||
            Boolean(cur.mcp?.tokens?.length) ||
            Boolean(cur.onboarding.completedAt);
          if (!hasOtherData) {
            fs.rmSync(store.path, { force: true });
          } else {
            store.update((s) => {
              s.mcp.enabled = beforeEnabled;
              s.mcp.publicUrl = beforePublicUrl;
            });
          }
        } else {
          store.update((s) => {
            s.mcp.enabled = beforeEnabled;
            s.mcp.publicUrl = beforePublicUrl;
          });
        }
      } catch (rbErr) {
        error('[reload] mcp rollback failed:', rbErr instanceof Error ? rbErr.name : 'Error');
        if (err && typeof err === 'object') {
          err.rollbackFailed = true;
        }
      }
      throw err;
    }
  }

  function mutateMcpAndReload(patch) {
    const run = settingsMutationQueue.then(
      () => doMutateMcpAndReload(patch),
      () => doMutateMcpAndReload(patch)
    );
    settingsMutationQueue = run.catch(() => {});
    return run;
  }

  function readLiveStaticTokens() {
    try {
      return store.read().mcp.tokens ?? [];
    } catch {
      return [];
    }
  }

  const LOOPBACK_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
  const passwordService = createPasswordService({
    now,
    validatePassword,
    hashPassword,
    getSnapshot() {
      const cfg = current ? current.config : resolveCurrentConfig();
      const envManaged = cfg.sources.password === 'environment';
      const hasPassword = Boolean(cfg.web.hasPassword);
      const managedBy = envManaged ? 'environment' : hasPassword ? 'app' : 'none';
      const lockedReason = envManaged
        ? cfg.cloudHost
          ? `Your password is set by APP_PASSWORD in ${cfg.cloudHost}'s environment settings. Change it there and restart the app.`
          : 'Your password is set by APP_PASSWORD in your .env file. Change it there and restart the app.'
        : null;
      return {
        managedBy,
        lockedReason,
        hasPassword,
        changedAt: envManaged ? null : cfg.web.passwordChangedAt ?? null,
        mcpApiTokenSet: Boolean(cfg.mcp.apiToken),
      };
    },
    async verifyCurrentPassword(candidate) {
      const cfg = current ? current.config : resolveCurrentConfig();
      const verify = createPasswordVerifier({
        password: cfg.web.password,
        passwordHash: cfg.web.passwordHash,
      });
      return verify(candidate);
    },
    savePasswordAndReload: mutatePasswordAndReload,
    isRemoteRequest(req) {
      if (req?.isPublicListener) return true;
      if (current?.webLogin) return current.webLogin.isRemote(req);
      const remoteAddr = req?.socket?.remoteAddress;
      if (remoteAddr && !LOOPBACK_REMOTE_ADDRS.has(remoteAddr)) return true;
      return false;
    },
    isRecentSignIn(req) {
      if (!current?.webLogin) return true;
      return current.webLogin.checkRecentSignIn(req);
    },
    tooManyFailures(who) {
      return rateLimiter.tooMany(who);
    },
    recordFailure(who) {
      return rateLimiter.recordFailure(who);
    },
    reserveAttempt(who) {
      return rateLimiter.reserveAttempt(who);
    },
    issueFreshSession(req, res, opts) {
      if (current?.webLogin) {
        return current.webLogin.issueSession(req, res, opts);
      }
      return null;
    },
  });

  const mcpSetupService = createMcpSetupService({
    now,
    getSnapshot() {
      const cfg = current ? current.config : resolveCurrentConfig();
      const pub = store.publicView();
      const activeDb = current && !current.closed ? current.db : null;
      const clients = activeDb ? listAuthorizedApps(activeDb) : [];
      const usageMap = activeDb ? listStaticTokenUsage(activeDb) : new Map();
      const tokens = (pub.mcp?.tokens ?? []).map((t) => ({
        id: t.id,
        name: t.name,
        createdAt: t.createdAt,
        lastUsedAt: usageMap.get(t.id) ?? null,
      }));
      const envLocked = cfg.mcp.enabledManagedBy === 'environment' || cfg.mcp.publicUrlManagedBy === 'environment';
      const lockedReason = envLocked
        ? cfg.cloudHost
          ? `Managed by environment variables in ${cfg.cloudHost}'s settings. Change them there and restart the app.`
          : 'Managed by MCP_ENABLED / MCP_PUBLIC_URL in your .env file. Change them there and restart the app.'
        : null;
      return {
        enabledManagedBy: cfg.mcp.enabledManagedBy,
        publicUrlManagedBy: cfg.mcp.publicUrlManagedBy,
        lockedReason,
        enabled: Boolean(cfg.mcp.enabled),
        configuredEnabled: Boolean(cfg.mcp.configuredEnabled),
        hasPassword: Boolean(cfg.web.hasPassword),
        suggestions: Boolean(activeDb && suggestionsAllowed(activeDb)),
        publicUrl: cfg.mcp.publicUrl ?? null,
        knownHttpsUrl: cfg.knownHttpsUrl ?? null,
        mainPort: mainServer?.address()?.port ?? cfg.port,
        localStdioPath: path.join(rootDir, 'src', 'mcp', 'stdio.js'),
        standalonePort: cfg.mcp.standaloneEnabled ? (mcpServer?.address()?.port ?? cfg.mcp.port) : null,
        envTokenSet: Boolean(cfg.mcp.apiToken),
        clients,
        tokens,
      };
    },
    getCatalog() {
      const activeDb = current && !current.closed ? current.db : null;
      return { tools: toolCatalog(activeDb), prompts: promptCatalog(activeDb) };
    },
    allowSuggestions(on) {
      if (current && !current.closed) allowSuggestions(current.db, on);
    },
    saveSettingsAndReload: mutateMcpAndReload,
    addToken(record) {
      store.update((s) => {
        s.mcp.tokens.push(record);
      });
    },
    revokeToken(tokenId) {
      let removed = false;
      store.update((s) => {
        const before = s.mcp.tokens.length;
        s.mcp.tokens = s.mcp.tokens.filter((t) => t.id !== tokenId);
        removed = s.mcp.tokens.length < before;
      });
      if (removed && current && !current.closed) {
        deleteStaticTokenUsage(current.db, tokenId);
      }
      return removed;
    },
    revokeClient(clientId) {
      if (!current || current.closed) return { clients: 0, tokens: 0, codes: 0 };
      return revokeMcpOAuthClient(current.db, clientId);
    },
    revokeAllClients({ includeTokens = false } = {}) {
      const res = current && !current.closed ? revokeAllAccess(current.db) : { tokens: 0, clients: 0 };
      let staticTokensRemoved = 0;
      if (includeTokens) {
        store.update((s) => {
          staticTokensRemoved = s.mcp.tokens.length;
          s.mcp.tokens = [];
        });
        if (current && !current.closed) {
          clearStaticTokenUsage(current.db);
        }
      }
      return { ...res, staticTokensRemoved };
    },
    isRemoteRequest(req) {
      if (req?.isPublicListener) return true;
      if (current?.webLogin) return current.webLogin.isRemote(req);
      const remoteAddr = req?.socket?.remoteAddress;
      if (remoteAddr && !LOOPBACK_REMOTE_ADDRS.has(remoteAddr)) return true;
      return false;
    },
    isRecentSignIn(req) {
      if (!current?.webLogin) return true;
      return current.webLogin.checkRecentSignIn(req);
    },
  });

  const plaidSetup = createPlaidSetup({
    now,
    selfTestTimeoutMs,
    getSnapshot() {
      const cfg = current ? current.config : resolveCurrentConfig();
      const pub = store.publicView();
      const envManaged = cfg.sources.plaid === 'environment';
      const hasAnyAppKey = Boolean(
        pub.plaid.hasClientId || pub.plaid.keys.sandbox.saved || pub.plaid.keys.production.saved
      );
      const managedBy = envManaged ? 'environment' : hasAnyAppKey ? 'app' : 'none';
      const lockedReason = envManaged
        ? cfg.cloudHost
          ? `Your keys are set in ${cfg.cloudHost}'s environment settings.`
          : 'Your keys are set in your .env file.'
        : null;
      return {
        managedBy,
        lockedReason,
        mode: cfg.mode,
        plaidEnabled: cfg.plaid.enabled,
        clientIdHint: envManaged
          ? cfg.plaid.clientId
            ? cfg.plaid.clientId.slice(-4)
            : null
          : pub.plaid.clientIdHint,
        keys: envManaged
          ? {
              sandbox: { saved: cfg.plaid.env === 'sandbox', verifiedAt: null },
              production: { saved: cfg.plaid.env === 'production', verifiedAt: null },
            }
          : pub.plaid.keys,
        products: envManaged
          ? {
              sandbox: { ...envObservedProducts.sandbox },
              production: { ...envObservedProducts.production },
            }
          : pub.plaid.products,
        plan: envManaged ? null : pub.plaid.plan,
        liveSince: envManaged ? null : pub.plaid.liveSince,
        connectionsUsed: getProductionConnectionsUsedFor(cfg, current && !current.closed ? current.db : null),
        connectionsPending:
          current && !current.closed && normalizeDbKey(current.config.databasePath) === normalizeDbKey(productionDbPath())
            ? countPendingNewProductionSessions(current.db)
            : withReadOnlyProductionDb((pdb) => countPendingNewProductionSessions(pdb), 0),
        connectionLimit: cfg.plaid.connectionLimit,
        databasePathForced: Boolean(env.DATABASE_PATH),
        advanced: {
          linkMode: cfg.plaid.linkMode,
          linkModeManagedBy: cfg.sources.linkMode,
          redirectUri: cfg.plaid.redirectUri ?? null,
          redirectUriManagedBy: cfg.sources.redirectUri,
          redirectUriToRegister: cfg.knownHttpsUrl ? `${cfg.knownHttpsUrl}/` : null,
          redirectUriRejected: Boolean(cfg.plaid.redirectUri && redirectUriRejectedFor === cfg.plaid.redirectUri),
        },
      };
    },
    inspectKeysState({ candidateClientId, expect }) {
      const s = store.read();
      const savedClientId = s.plaid.clientId;
      const slotOccupied = Boolean(s.plaid.secrets[expect]);
      const clientChanged = Boolean(savedClientId && candidateClientId && savedClientId !== candidateClientId);
      const newFp = candidateClientId ? clientFingerprint(candidateClientId) : null;
      const sameAsSaved = Boolean(savedClientId && candidateClientId && savedClientId === candidateClientId);
      const hasOtherAccountProductionConnections =
        !sameAsSaved && newFp
          ? withReadOnlyProductionDb(
              (pdb) => otherAccountProductionConnections(pdb, newFp, { includeUnassigned: clientChanged }) > 0,
              false
            )
          : false;
      return {
        hasSavedClientId: Boolean(savedClientId),
        slotOccupied,
        clientChanged,
        hasOtherAccountProductionConnections,
      };
    },
    resolveEffectiveClientId() {
      return store.read().plaid.clientId || null;
    },
    createTempPlaidClient({ clientId, secret, env: plaidEnv }) {
      const cfg = current ? current.config : resolveCurrentConfig();
      return plaidFactory({
        enabled: true,
        clientId,
        secret,
        env: plaidEnv,
        countryCodes: cfg.plaid.countryCodes,
        language: cfg.plaid.language,
        timeoutMs: selfTestTimeoutMs,
      });
    },
    createSavedSandboxClient() {
      const s = store.read();
      if (!s.plaid.clientId || !s.plaid.secrets.sandbox) return null;
      const cfg = current ? current.config : resolveCurrentConfig();
      return plaidFactory({
        enabled: true,
        clientId: s.plaid.clientId,
        secret: s.plaid.secrets.sandbox,
        env: 'sandbox',
        countryCodes: cfg.plaid.countryCodes,
        language: cfg.plaid.language,
        timeoutMs: selfTestTimeoutMs,
      });
    },
    mutatePlaidAndReload,
    markSandboxVerified(iso) {
      store.update((s) => {
        s.plaid.verifiedAt.sandbox = iso;
      });
    },
    createManualBackup() {
      const prodPath = productionDbPath();
      if (!current || current.closed || prodPath === ':memory:') {
        return {
          ok: false,
          statusCode: 400,
          body: { ok: false, error: 'Cannot back up an in-memory database.' },
        };
      }
      // Always back up the real-data database, even when currently viewing practice mode (Item 5).
      let file;
      if (normalizeDbKey(current.config.databasePath) === normalizeDbKey(prodPath)) {
        file = backupDatabase(current.db, prodPath, 'manual', { manual: true });
      } else {
        const prodDb = openDb(prodPath);
        try {
          file = backupDatabase(prodDb, prodPath, 'manual', { manual: true });
        } finally {
          prodDb.close();
        }
      }
      return {
        ok: true,
        body: {
          ok: true,
          filename: path.basename(file),
          createdAt: new Date(now()).toISOString(),
        },
      };
    },
  });

  // The weekly backup and the watched folder belong to this installation, not to
  // one generation: a settings reload must not restart or lose them.
  const autoBackup = createAutoBackup({
    read: () => store.read().folders.backup,
    save: (value) => store.update((s) => {
      s.folders.backup = value;
    }),
    /** Always the real data, even while practice mode is on screen. */
    async snapshot() {
      await reloadQueue.catch(() => {});
      const prodPath = productionDbPath();
      if (!current || current.closed || prodPath === ':memory:' || !fs.existsSync(prodPath)) return null;
      const tempDir = path.join(path.dirname(prodPath), 'backups');
      if (normalizeDbKey(current.config.databasePath) === normalizeDbKey(prodPath)) {
        return createCleanSnapshotBytes(current.db, tempDir);
      }
      const prodDb = openDb(prodPath);
      try {
        return createCleanSnapshotBytes(prodDb, tempDir);
      } finally {
        prodDb.close();
      }
    },
    dataDir: resolvedDataDir,
    appVersion: pkg.version,
    inDocker,
    now,
    onError: (code) => warn('[weekly backup] not saved:', code),
  });
  const watchedFolder = createWatchedFolder({
    read: () => store.read().folders.watch,
    save: (folder) => store.update((s) => {
      s.folders.watch = folder;
    }),
    inDocker,
  });
  let autoBackupTimer = null;
  /** Looks every hour rather than in a week, so sleep and shutdowns only delay a backup. */
  function armAutoBackup(delayMs) {
    clearTimeout(autoBackupTimer);
    autoBackupTimer = setTimeout(() => {
      autoBackup
        .tick()
        .catch((err) => error('[weekly backup] failed:', err instanceof Error ? err.name : 'Error'))
        .finally(() => {
          if (!stopping) armAutoBackup(60 * 60 * 1000);
        });
    }, delayMs);
    autoBackupTimer.unref?.();
  }

  function isPausedLinkRequest(req) {
    if (req.method !== 'POST') return false;
    const rawPath = (req.url || '').split('?')[0];
    return rawPath === '/api/link/sessions' || rawPath.startsWith('/api/link/sessions/');
  }

  function dispatchWeb(req, res, { isPublicListener = false } = {}) {
    if (linkWorkPaused && isPausedLinkRequest(req)) {
      waitForLinkDispatchResume().then(() => {
        if (!res.writableEnded && !res.destroyed) {
          dispatchWeb(req, res, { isPublicListener });
        }
      });
      return;
    }
    req.isPublicListener = isPublicListener;
    const gen = current;
    if (!gen) {
      res.statusCode = 503;
      res.setHeader('Connection', 'close');
      res.end('Personal Finance Dashboard is starting up.');
      return;
    }
    // D5: a request arriving on the public listener is ALWAYS refused unless
    // the generation in charge has the public address enabled and its sign-in
    // guard active.
    if (isPublicListener && (!gen.config.web.enabled || !gen.webLogin)) {
      res.statusCode = 503;
      res.setHeader('Connection', 'close');
      res.end('Public web access is turned off.');
      return;
    }
    gen.inFlight += 1;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      gen.inFlight -= 1;
      gen.maybeClose();
    };
    res.once('finish', finish);
    res.once('close', finish);
    gen.app(req, res);
  }

  function dispatchMcp(req, res) {
    const gen = current;
    if (!gen || !gen.mcpApp) {
      res.statusCode = 503;
      res.setHeader('Connection', 'close');
      res.end('MCP server is unavailable.');
      return;
    }
    gen.inFlight += 1;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      gen.inFlight -= 1;
      gen.maybeClose();
    };
    res.once('finish', finish);
    res.once('close', finish);
    gen.mcpApp(req, res);
  }

  function buildGeneration(config, { dbPathOverride = null, prebuiltPlaid = null, dryRun = false } = {}) {
    const id = nextGenId++;
    const db = openDb(dbPathOverride || config.databasePath);
    let plaid;
    let webLogin;
    let app;
    let mcpApp = null;
    let mcpUrl = null;

    const timers = new Set();
    const scheduleTimers = new Set();
    const activeSyncs = new Set();
    let closeGraceTimer = null;

    const gen = {
      id,
      config,
      fingerprint: configFingerprint(config),
      db,
      plaid: null,
      linkSessions: null,
      webLogin: null,
      app: null,
      mcpApp: null,
      mcpUrl: null,
      retired: false,
      closed: false,
      inFlight: 0,

      scheduleTimeout(fn, delayMs, { isSchedule = false } = {}) {
        if (gen.retired) return null;
        const handle = setTimeout(() => {
          timers.delete(handle);
          scheduleTimers.delete(handle);
          if (gen.retired) return;
          fn();
        }, delayMs);
        handle.unref?.();
        timers.add(handle);
        if (isSchedule) scheduleTimers.add(handle);
        return handle;
      },

      pauseSchedule() {
        for (const h of scheduleTimers) {
          clearTimeout(h);
          timers.delete(h);
        }
        scheduleTimers.clear();
      },

      cancelAllTimers() {
        for (const h of timers) clearTimeout(h);
        timers.clear();
        scheduleTimers.clear();
      },

      trackSync(promise) {
        const tracked = Promise.resolve(promise).finally(() => {
          activeSyncs.delete(tracked);
          gen.maybeClose();
        });
        activeSyncs.add(tracked);
        tracked.catch(() => {});
        return tracked;
      },

      hasActiveWork() {
        return (
          gen.inFlight > 0 ||
          activeSyncs.size > 0 ||
          Boolean(gen.app?.locals?.getSyncInFlight?.()) ||
          Boolean(gen.linkSessions?.hasActiveWork?.())
        );
      },

      async waitForActiveSyncs(maxWaitMs = Infinity) {
        const deadline = Number.isFinite(maxWaitMs) ? Date.now() + maxWaitMs : Infinity;
        while (true) {
          const pending = [...activeSyncs];
          const httpSync = gen.app?.locals?.getSyncInFlight?.();
          if (httpSync && !activeSyncs.has(httpSync)) pending.push(httpSync);
          if (!pending.length) break;
          if (!Number.isFinite(deadline)) {
            await Promise.allSettled(pending);
          } else {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await Promise.race([
              Promise.allSettled(pending),
              new Promise((resolve) => {
                const t = setTimeout(resolve, remaining);
                t.unref?.();
              }),
            ]);
            if (Date.now() >= deadline) break;
          }
        }
      },

      runBackgroundSync(label) {
        if (gen.retired) return Promise.resolve();
        const p = Promise.resolve()
          .then(() => {
            if (gen.retired) return null;
            return gen.app.locals.runSyncAll();
          })
          .then((results) => {
            if (results && !gen.retired) logResults(label, results, { log, warn });
          })
          .catch((err) => {
            // D5 + D6: every background promise ends in .catch logging error type only.
            error(`[${label}] failed:`, err instanceof Error ? err.name : 'Error');
          });
        return gen.trackSync(p);
      },

      /**
       * Arms the recurring sync schedule using a single next-due timestamp so
       * reloads preserve the existing cadence instead of triggering a fresh
       * 10-second sync on every save.
       */
      startSchedule(dueAtMs) {
        gen.pauseSchedule();
        if (gen.retired || gen.config.syncIntervalHours <= 0 || !Number.isFinite(dueAtMs)) return;
        const intervalMs = gen.config.syncIntervalHours * 60 * 60 * 1000;
        const armNext = (targetMs) => {
          if (gen.retired) return;
          const delay = Math.max(0, targetMs - now());
          gen.scheduleTimeout(
            () => {
              if (gen.retired) return;
              const nextDue = now() + intervalMs;
              nextSyncDueAt = nextDue;
              armNext(nextDue);
              gen.runBackgroundSync('scheduled sync');
            },
            delay,
            { isSchedule: true }
          );
        };
        armNext(dueAtMs);
      },

      armFollowUps() {
        if (gen.retired) return;
        const myDbKey = normalizeDbKey(gen.config.databasePath);
        const myEnv = gen.config.plaid.env;
        const nowMs = now();
        const armedConnectionIds = new Set();

        // 1. Re-arm exact in-memory follow-up entries targeting this database + environment.
        for (const entry of [...pendingFollowUps]) {
          if (entry.dueAt <= nowMs - 60_000) {
            pendingFollowUps.delete(entry);
            continue;
          }
          if (entry.dbKey !== myDbKey || entry.env !== myEnv) continue;
          armedConnectionIds.add(entry.connectionId);
          const delay = Math.max(0, entry.dueAt - nowMs);
          gen.scheduleTimeout(() => {
            pendingFollowUps.delete(entry);
            gen.runBackgroundSync('follow-up sync');
          }, delay);
        }

        // 2. Also arm follow-up syncs for connections created in the last 10 minutes
        //    (covers process restarts or switching back to a mode after linking).
        if (!gen.config.plaid.enabled) return;
        let recent = [];
        try {
          recent = gen.db
            .prepare('SELECT id, created_at FROM connections WHERE environment = ?')
            .all(myEnv);
        } catch {
          return;
        }
        for (const row of recent) {
          if (armedConnectionIds.has(row.id)) continue;
          const createdMs = parseSqliteUtcMs(row.created_at);
          if (!Number.isFinite(createdMs)) continue;
          const elapsed = nowMs - createdMs;
          if (elapsed < 0 || elapsed >= FOLLOW_UP_WINDOW_MS) continue;
          for (const delayMs of followUpDelaysMs) {
            const remaining = delayMs - elapsed;
            if (remaining > 0) {
              gen.scheduleTimeout(() => {
                gen.runBackgroundSync('follow-up sync');
              }, remaining);
            }
          }
        }
      },

      closeDbNow() {
        if (gen.closed) return;
        gen.closed = true;
        retiredGenerations.delete(gen);
        if (closeGraceTimer) {
          clearTimeout(closeGraceTimer);
          closeGraceTimer = null;
        }
        try {
          gen.db.close();
        } catch {
          // Ignore close errors if already closed.
        }
      },

      maybeClose() {
        if (!gen.retired || gen.closed) return;
        if (!gen.hasActiveWork()) {
          gen.closeDbNow();
        }
      },

      retire() {
        if (gen.retired) return;
        gen.retired = true;
        gen.linkSessions?.retire?.();
        gen.cancelAllTimers();
        if (!gen.hasActiveWork()) {
          gen.closeDbNow();
        } else {
          retiredGenerations.add(gen);
          const httpSync = gen.app?.locals?.getSyncInFlight?.();
          if (httpSync && !activeSyncs.has(httpSync)) {
            httpSync.catch(() => {}).finally(() => gen.maybeClose());
          }
          closeGraceTimer = setTimeout(() => {
            gen.closeDbNow();
          }, oldDbCloseGraceMs);
          closeGraceTimer.unref?.();
        }
      },
    };

    try {
      const fp = clientFingerprint(config.plaid.clientId);
      if (config.plaid.enabled && fp) {
        backfillConnectionPlaidClient(db, config.plaid.env, fp);
      }
      // D7 (Item 2): persist the high-water Production connection count from
      // pre-existing rows (e.g. upgraded from main) so deleting a row never lowers "used".
      if (!dryRun && fp && normalizeDbKey(config.databasePath) === normalizeDbKey(productionDbPath())) {
        const existingProdCount = readProductionDbCountCached(fp, config, db);
        if (existingProdCount > 0) {
          raiseProductionCounterSafe(fp, existingProdCount);
        }
      }

      plaid = prebuiltPlaid || plaidFactory(config.plaid);
      gen.plaid = plaid;

      const verifyPassword = createPasswordVerifier({
        password: config.web.password,
        passwordHash: config.web.passwordHash,
      });
      const getActivePasswordChangedAt = () =>
        current && !current.closed ? current.config.web.passwordChangedAt : config.web.passwordChangedAt;

      if (config.web.enabled || config.web.loginOnMainPort) {
        webLogin = createWebLogin({
          db,
          // Invariant I6: signing in, signing out, and checking a session act
          // on the database in charge at that moment, never an outdated DB.
          getDb: () => (current && !current.closed ? current.db : db),
          password: config.web.password,
          verifyPassword,
          passwordChangedAt: config.web.passwordChangedAt,
          getPasswordChangedAt: getActivePasswordChangedAt,
          publicPort: config.web.enabled ? () => activePublicPort ?? config.web.port : undefined,
          always: config.web.loginOnMainPort,
          now,
          rateLimiter,
        });
        gen.webLogin = webLogin;
      }

      const updates = getUpdateChecker(config);
      const databaseLocation = classifyDatabaseLocation(config.databasePath, {
        rootDir,
        env,
        hasCustomDatabasePath: Boolean(env.DATABASE_PATH),
      });
      const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
      const readPublicSettingsSafe = () => {
        try {
          return store.publicView();
        } catch (err) {
          error('[diagnostics] settings read failed:', err instanceof Error ? err.name : 'Error');
          return null;
        }
      };
      const diagnosticsService = createDiagnosticsService(() => {
        const livePublic = readPublicSettingsSafe();
        const plaidKeysSummary =
          config.sources.plaid === 'environment'
            ? {
                clientIdSaved: Boolean(config.plaid.clientId),
                sandboxSaved: Boolean(config.plaid.enabled && config.plaid.env === 'sandbox'),
                sandboxVerified: false,
                productionSaved: Boolean(config.plaid.enabled && config.plaid.env === 'production'),
                productionVerified: false,
                realBanksActive: Boolean(config.plaid.enabled && config.plaid.env === 'production'),
              }
            : livePublic
              ? {
                  clientIdSaved: Boolean(livePublic.plaid.hasClientId),
                  sandboxSaved: Boolean(livePublic.plaid.keys.sandbox.saved),
                  sandboxVerified: Boolean(livePublic.plaid.keys.sandbox.verifiedAt),
                  productionSaved: Boolean(livePublic.plaid.keys.production.saved),
                  productionVerified: Boolean(livePublic.plaid.keys.production.verifiedAt),
                  realBanksActive: Boolean(
                    livePublic.plaid.liveSince &&
                      livePublic.plaid.keys.production.saved &&
                      livePublic.plaid.keys.production.verifiedAt
                  ),
                }
              : {
                  clientIdSaved: Boolean(config.plaid.clientId),
                  sandboxSaved: Boolean(config.plaid.enabled && config.plaid.env === 'sandbox'),
                  sandboxVerified: false,
                  productionSaved: Boolean(config.plaid.enabled && config.plaid.env === 'production'),
                  productionVerified: false,
                  realBanksActive: Boolean(config.plaid.enabled && config.plaid.env === 'production'),
                };
        return {
          version: pkg.version,
          cloudHost: config.cloudHost,
          inDocker,
          database: databaseLocation,
          mode: config.mode,
          environment: config.plaid.env,
          plaidEnabled: config.plaid.enabled,
          linkMode: config.plaid.linkMode,
          plan: config.sources.plaid === 'app' ? livePublic?.plaid.plan ?? null : null,
          sources: config.sources,
          keys: plaidKeysSummary,
          passwordSet: config.web.hasPassword,
          remoteAccessConfigured: Boolean(config.web.enabled || !LOOPBACK_HOSTS.has(config.host)),
          redirectUriConfigured: Boolean(config.plaid.redirectUri),
          mcpEnabled: Boolean(config.mcp.enabled),
          db,
          now,
        };
      });
      const diagnosticsRoutes = createDiagnosticsRoutes({ diagnosticsService });

      const onProductionConnectionStored = ({ isNew }) => {
        if (!fp) return;
        const dbCount = readProductionDbCountCached(fp, config, db);
        const prev = readStoredCounterSafe(fp);
        raiseProductionCounterSafe(fp, Math.max(isNew ? prev + 1 : prev, dbCount));
      };
      const onProductionResultLost = () => {
        if (!fp) return;
        const curUsed = getProductionConnectionsUsedFor(config, db);
        raiseProductionCounterSafe(fp, curUsed + 1);
      };
      const onTrialLimitReached = () => {
        if (!fp || config.plaid.connectionLimit <= 0) return;
        raiseProductionCounterSafe(fp, config.plaid.connectionLimit);
      };
      const onLiabilitiesProductStatus = (envName, state) => {
        if (envName !== 'sandbox' && envName !== 'production') return;
        if (config.sources.plaid === 'environment') {
          envObservedProducts[envName].liabilities = state;
          return;
        }
        try {
          const cur = store.read();
          if (cur.plaid.products[envName].liabilities === state) return;
          store.update((s) => {
            s.plaid.products[envName].liabilities = state;
          });
        } catch (err) {
          error('[runtime] liabilities status write failed:', err instanceof Error ? err.name : 'Error');
        }
      };
      const scheduleAfterLink = (connectionId) => {
        if (gen.retired) return;
        const dbKey = normalizeDbKey(gen.config.databasePath);
        const envName = gen.config.plaid.env;
        const baseMs = now();
        for (const delayMs of followUpDelaysMs) {
          const entry = { dbKey, env: envName, connectionId, dueAt: baseMs + delayMs };
          pendingFollowUps.add(entry);
          gen.scheduleTimeout(() => {
            pendingFollowUps.delete(entry);
            gen.runBackgroundSync('follow-up sync');
          }, delayMs);
        }
      };

      const linkSessions = createLinkSessionsService({
        db,
        plaid,
        environment: config.plaid.env,
        clientFingerprint: fp,
        connectionLimit: config.plaid.connectionLimit,
        publicUrl: config.knownHttpsUrl,
        hasRedirectUri: Boolean(config.plaid.redirectUri),
        getProductionConnectionsUsed: () => getProductionConnectionsUsedFor(config, db),
        onProductionConnectionStored,
        onProductionResultLost,
        onTrialLimitReached,
        onLiabilitiesProductStatus,
        onRedirectUriRejected: () => {
          if (config.plaid.redirectUri) redirectUriRejectedFor = config.plaid.redirectUri;
        },
        afterLink: scheduleAfterLink,
        trackSync: (p) => gen.trackSync(p),
        now,
        setTimer: (fn, delayMs) => gen.scheduleTimeout(fn, delayMs),
        clearTimer: (h) => {
          if (h != null) clearTimeout(h);
        },
        autoPoll: autoPollLinkSessions,
        error,
      });
      gen.linkSessions = linkSessions;
      const linkSessionRoutes = createLinkSessionRoutes({
        linkSessions,
        getCurrentLinkSessions: () => (current && !current.closed ? current.linkSessions : null),
      });
      const passwordRoutes = createPasswordRoutes({ passwordService });

      const backupsService = createBackupsService({
        getActiveDbInfo: () => {
          const genNow = current && !current.closed ? current : gen;
          return {
            db: genNow.db,
            databasePath: genNow.config.databasePath,
            mode: genNow.config.mode,
          };
        },
        getCurrentVersion: () => pkg.version,
        executeRestore: restoreAndReload,
        getMoveSetup: collectSetupToMove,
        planSetup: planSetupHere,
        waitForIdle: () => reloadQueue.catch(() => {}),
        isRemoteRequest: (req) => Boolean(webLogin?.isRemote?.(req)),
        isRecentSignIn: (req) => {
          if (!webLogin) return true;
          return Boolean(webLogin.checkRecentSignIn(req));
        },
        now,
      });
      const backupRoutes = createBackupRoutes({ backupsService });
      const folderRoutes = createFolderRoutes({
        db,
        browse: (folder) => browseFolders(folder, { inDocker }),
        autoBackup,
        watchedFolder,
        needsStepUp: (req) =>
          Boolean(webLogin && (req?.isPublicListener || webLogin.isRemote?.(req)) && !webLogin.checkRecentSignIn(req)),
      });
      const mcpSetupRoutes = createMcpSetupRoutes({ mcpSetupService });

      const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
      const publicHostnames = new Set(
        config.allowedHosts
          .map((h) => h.trim().toLowerCase())
          .filter((h) => h && h !== '*' && !LOCAL_HOSTS.has(h))
      );

      let mcpMainMiddleware;
      if (config.mcp.enabled && config.web.hasPassword) {
        const mcpMainRouter = createMcpRouter({
          db,
          environment: config.plaid.env,
          publicUrl: config.mcp.publicUrl || config.knownHttpsUrl || undefined,
          getBaseUrl: () => {
            const addr = mainServer?.address?.();
            return addr && typeof addr === 'object' && addr.port ? `http://localhost:${addr.port}` : null;
          },
          ownerPassphrase: config.mcp.ownerPassphrase,
          verifyPassword,
          passwordChangedAt: config.mcp.passwordChangedAt,
          getPasswordChangedAt: getActivePasswordChangedAt,
          rateLimiter,
          now,
          apiToken: config.mcp.apiToken,
          getStaticTokens: readLiveStaticTokens,
          publicHostnames,
          port: config.port,
        });
        mcpMainMiddleware = mcpMainRouter.middleware;
        gen.refreshMcpBaseUrl = () => mcpMainRouter.refresh();
      } else {
        const disabledMsg = !config.web.hasPassword
          ? 'AI agent (MCP) access requires a dashboard password first.'
          : 'AI agent (MCP) access is turned off.';
        mcpMainMiddleware = (req, res, next) => {
          if (!isMcpPath(req.path)) return next();
          return res.status(403).json({ error: disabledMsg });
        };
      }

      const preAuthRoutes = [(targetApp) => targetApp.use(mcpMainMiddleware)];

      const rentcastService = createRentCastService({
        provider: propertyProvider,
        now,
        getPublicView(monthKey) {
          return buildPublicViewFromStore(monthKey);
        },
        readRentCastSecret() {
          return store.read().rentcast?.apiKey ?? null;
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
          let result = { allowed: false, used: 0, cap: 45 };
          store.update((s) => {
            const cap = s.rentcast.monthlyCap ?? 45;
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
        isRemoteRequest: (req) => Boolean(req?.isPublicListener || webLogin?.isRemote?.(req)),
        isRecentSignIn: (req) => {
          if (!webLogin) return true;
          return Boolean(webLogin.checkRecentSignIn(req));
        },
      });
      function buildPublicViewFromStore(monthKey) {
        const s = store.read();
        const cap = s.rentcast?.monthlyCap ?? 45;
        const used = s.counters?.rentcastCalls?.[monthKey] ?? 0;
        return {
          configured: Boolean(s.rentcast?.apiKey),
          verifiedAt: s.rentcast?.verifiedAt ?? null,
          monthlyCap: cap,
          callsUsedThisMonth: used,
          callsRemaining: Math.max(0, cap - used),
          autoRefresh: Boolean(s.rentcast?.autoRefresh),
        };
      }
      const rentcastRoutes = createRentCastSetupRoutes({ rentcastService });

      const bankFeeds = createBankFeeds({
        db,
        provider: bankFeedProvider,
        environment: config.plaid.env,
        mode: config.mode,
        now,
        readSecret: () => store.read().simplefin.accessUrl,
        saveSecret(accessUrl) {
          store.update((s) => {
            s.simplefin.accessUrl = accessUrl;
          });
        },
      });
      const bankFeedRoutes = createBankFeedRoutes({
        bankFeeds,
        isRemoteRequest: (req) => Boolean(req?.isPublicListener || webLogin?.isRemote?.(req)),
        isRecentSignIn: (req) => !webLogin || Boolean(webLogin.checkRecentSignIn(req)),
      });

      const envGithubUpdateToken =
        typeof env.GITHUB_UPDATE_TOKEN === 'string' && env.GITHUB_UPDATE_TOKEN.trim()
          ? env.GITHUB_UPDATE_TOKEN.trim()
          : null;
      const updateActionService = createUpdateActionService({
        now,
        fetchImpl: updateFetch,
        getVersionStatus: () => (updates ? updates.status() : { current: pkg.version, repo: pkg.repo, updateAvailable: false }),
        refreshVersion: () => (updates && typeof updates.refresh === 'function' ? updates.refresh({ force: true }) : Promise.resolve()),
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
        getDefaultDeployRepo: () => config.installContext?.deployRepo || getGitOriginRepo() || null,
        getUpstreamRepo: () => pkg.repo,
        saveGithubConfig({ githubToken, deployRepo, verifiedAt }) {
          store.update((s) => {
            s.updates.githubToken = githubToken;
            s.updates.deployRepo = deployRepo;
            s.updates.verifiedAt = verifiedAt;
          });
          cachedUpdatesKey = null;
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
        inspectLocal: () =>
          localUpdateOps?.inspectLocal
            ? localUpdateOps.inspectLocal({ rootDir, installMethod: config.installContext?.installMethod })
            : inspectLocalGitUpdate({
                rootDir,
                installMethod: config.installContext?.installMethod || (inDocker ? 'docker' : 'local'),
                env,
              }),
        applyLocal: ({ targetVersion, upstreamRepo }) => {
          const backupFn =
            config.databasePath && config.databasePath !== ':memory:'
              ? (label) => backupDatabase(db, config.databasePath, label)
              : null;
          if (localUpdateOps?.applyLocal) {
            return localUpdateOps.applyLocal({
              rootDir,
              upstreamRepo,
              targetVersion,
              backupDb: backupFn,
              installMethod: config.installContext?.installMethod || (inDocker ? 'docker' : 'local'),
            });
          }
          return applyLocalGitUpdate({
            rootDir,
            upstreamRepo,
            targetVersion,
            backupDb: backupFn,
            installMethod: config.installContext?.installMethod || (inDocker ? 'docker' : 'local'),
            env,
          });
        },
        isRemoteRequest: (req) => Boolean(req?.isPublicListener || webLogin?.isRemote?.(req)),
        isRecentSignIn: (req) => {
          if (!webLogin) return true;
          return Boolean(webLogin.checkRecentSignIn(req));
        },
      });
      const updateActionRoutes = createUpdateActionRoutes({ updateService: updateActionService });

      // D6 rule 2: route groups receive ONLY narrow, secret-free objects —
      // never the settings store, the resolved configuration, or the runtime.
      const builtInRoutes = [
        createPlaidSetupRoutes({ plaidSetup, webLogin }),
        diagnosticsRoutes,
        linkSessionRoutes,
        passwordRoutes,
        backupRoutes,
        folderRoutes,
        mcpSetupRoutes,
        rentcastRoutes,
        bankFeedRoutes,
        updateActionRoutes,
      ];
      const extra = createRouteGroups
        ? createRouteGroups({
            db,
            plaid,
            webLogin,
            mode: config.mode,
            reload: (opts) => reload(opts),
            services: { plaidSetup },
          }) || {}
        : {};

      app = createApp({
        db,
        updates,
        sampleData,
        folderAlerts: async () => ({ backup: autoBackup.problem(), bank_files: await watchedFolder.waiting(db) }),
        bankFeeds,
        version: pkg.version,
        instanceId: (env.DASHBOARD_INSTANCE_ID || '').trim() || undefined,
        plaid,
        webLogin,
        mode: config.mode,
        linkMode: config.plaid.linkMode,
        clientFingerprint: fp,
        connectionLimit: config.plaid.connectionLimit,
        getProductionConnectionsUsed: () => getProductionConnectionsUsedFor(config, db),
        onBeforeConnectionRemoved: (conn, { usedFp } = {}) => {
          if (conn?.environment === 'production') {
            const targetFp = conn.plaid_client || fp;
            if (targetFp) {
              raiseProductionCounterSafe(targetFp, Math.max(usedFp || 0, getProductionConnectionsUsedFor(config, db)));
            }
          }
        },
        refreshProperty: (id, opts) => rentcastService.refreshProperty(db, config.plaid.env, id, opts),
        addressSuggest: addressSuggester ? (q, opts) => addressSuggester.suggest(q, opts) : undefined,
        allowedHosts: config.allowedHosts,
        preAuthRoutes,
        routes: [...builtInRoutes, ...(extra.routes || [])],
        capabilities: {
          plaidSetup: true,
          diagnostics: true,
          linkSessions: true,
          password: true,
          backups: true,
          folders: true,
          mcpSetup: true,
          realEstateSetup: true,
          inAppUpdates: true,
          ...(extra.capabilities || {}),
        },
      });
      gen.app = app;

      if (config.mcp.enabled && config.mcp.standaloneEnabled) {
        const mcp = createMcpApp({
          db,
          environment: config.plaid.env,
          ...config.mcp,
          verifyPassword,
          passwordChangedAt: config.mcp.passwordChangedAt,
          getPasswordChangedAt: getActivePasswordChangedAt,
          rateLimiter,
          now,
          getStaticTokens: readLiveStaticTokens,
          publicHostnames,
        });
        mcpApp = mcp.app;
        mcpUrl = mcp.mcpUrl;
        gen.mcpApp = mcpApp;
        gen.mcpUrl = mcpUrl;
      }

      return gen;
    } catch (err) {
      gen.cancelAllTimers();
      gen.closeDbNow();
      throw err;
    }
  }

  async function start() {
    if (started) return api.addresses();
    const config = resolveCurrentConfig();
    const initialGen = buildGeneration(config);
    current = initialGen;

    const srv = http.createServer((req, res) => dispatchWeb(req, res, { isPublicListener: false }));
    try {
      const mainAddr = await listenServer(srv, config.port, config.host, 'Personal Finance Dashboard');
      mainServer = srv;
      started = true;
      initialGen.refreshMcpBaseUrl?.();

      if (config.web.enabled) {
        const pubSrv = http.createServer((req, res) => dispatchWeb(req, res, { isPublicListener: true }));
        const pubAddr = await listenServer(pubSrv, config.web.port, config.host, 'web public port');
        publicServer = pubSrv;
        publicListenKey = `${config.host}:${config.web.port}`;
        activePublicPort = pubAddr?.port ?? config.web.port;
      }

      if (config.mcp.enabled && config.mcp.standaloneEnabled) {
        const mSrv = http.createServer(dispatchMcp);
        await listenServer(mSrv, config.mcp.port, config.mcp.host, 'AI agent (MCP) server');
        mcpServer = mSrv;
        mcpListenKey = `${config.mcp.host}:${config.mcp.port}`;
      }

      const banner = !config.plaid.enabled
        ? 'off (bank files only; open Banks & sync to set up Plaid, see docs/PLAID.md)'
        : config.plaid.env === 'sandbox'
          ? 'SANDBOX (test data only)'
          : 'PRODUCTION (real accounts)';
      log(`Personal Finance Dashboard ${pkg.version} running at http://localhost:${mainAddr?.port ?? config.port}`);
      log(`Plaid: ${banner}`);
      if (config.web.loginOnMainPort) {
        log(
          config.sources.password === 'app'
            ? 'Sign-in: password required (set in Banks & sync).'
            : 'Sign-in: password required (APP_PASSWORD in .env).'
        );
      }
      log(`Database: ${config.databasePath}`);
      if (config.web.enabled) {
        log(`Web app from other devices (password required): ${config.web.publicUrl}`);
      }
      if (config.mcp.enabled) {
        const mainMcpUrl = `${config.mcp.publicUrl || config.knownHttpsUrl || `http://localhost:${mainAddr?.port ?? config.port}`}/mcp`;
        log(`AI agent (MCP) endpoint: ${mainMcpUrl}`);
        if (config.mcp.standaloneEnabled) {
          log(`AI agent (MCP) standalone port: ${initialGen.mcpUrl?.href ?? `http://${config.mcp.host}:${config.mcp.port}/mcp`}`);
        }
        if (!config.mcp.publicUrl && !config.knownHttpsUrl) {
          log('  (this computer only; set a public https URL in Banks & sync or MCP_PUBLIC_URL to use it from anywhere, see docs/MCP.md)');
        }
      } else {
        log('AI agent (MCP) server is off. Turn it on in Banks & sync (see docs/MCP.md).');
      }

      if (Number.isInteger(config.web.passwordChangedAt)) {
        purgeOlderMcpAuthRows(initialGen.db, config.web.passwordChangedAt);
        purgeOlderWebSessions(initialGen.db, config.web.passwordChangedAt);
      }

      if (config.syncIntervalHours > 0) {
        nextSyncDueAt = now() + syncInitialDelayMs;
        initialGen.startSchedule(nextSyncDueAt);
        log(`Automatic sync every ${config.syncIntervalHours} hour(s).`);
      }
      armAutoBackup(autoBackupDelayMs);
      initialGen.armFollowUps();
      await initialGen.linkSessions?.onEnterMode?.();
      await linkGuard?.onEnterGeneration?.(initialGen);

      return api.addresses();
    } catch (err) {
      started = false;
      await Promise.all([
        closeServerForce(mcpServer, 0),
        closeServerForce(publicServer, 0),
        closeServerForce(mainServer, 0),
      ]);
      mcpServer = null;
      mcpListenKey = null;
      publicServer = null;
      publicListenKey = null;
      activePublicPort = null;
      mainServer = null;
      initialGen.retire();
      current = null;
      throw err;
    }
  }

  async function doReload(opts = {}) {
    if (stopped || stopping) throw new Error('Runtime has been stopped.');
    if (!current) throw new Error('Runtime has not been started.');

    const oldGen = current;
    const nextConfig = resolveCurrentConfig();
    const nextFp = configFingerprint(nextConfig);

    // Step 2: if nothing effective changed, do nothing.
    if (!opts.force && nextFp === oldGen.fingerprint) {
      return { reloaded: false, reason: 'unchanged', generation: oldGen.id };
    }

    // Step 3: protect bank links (D5 step 3.1 -> 3.2 -> 3.3).
    pauseLinkDispatch();
    oldGen.linkSessions?.pauseLinkWork();
    let linkGuardPaused = false;

    let schedulePaused = false;
    let swapped = false;
    let nextGen = null;
    let openedPublicServer = null;
    let openedPublicAddr = null;
    let openedMcpServer = null;
    let safetyBackupPath = null;
    let dbReplacedOnDisk = false;
    let rolledBackGen = null;
    const targetDbPath = oldGen.config.databasePath;

    try {
      if (linkGuard) {
        await linkGuard.pauseLinkWork?.();
        linkGuardPaused = true;
      }
      await oldGen.linkSessions?.waitForInFlightExchange(reloadLinkWaitMs);
      if (oldGen.linkSessions?.hasActiveWork?.()) {
        const err = new Error('Timed out waiting for a bank link operation to finish. Try again in a moment.');
        err.statusCode = 503;
        err.code = 'LINK_WAIT_TIMEOUT';
        throw err;
      }
      if (linkGuard) {
        await linkGuard.waitForInFlightExchange?.();
      }
      checkReloadAllowedForLinkSessions(oldGen.db, oldGen.config, nextConfig, opts);
      if (linkGuard) {
        await linkGuard.checkReloadAllowed?.(oldGen.config, nextConfig, opts);
      }

      // Step 4: pause schedule and wait for any sync in progress on the old generation.
      oldGen.pauseSchedule();
      schedulePaused = true;
      await oldGen.waitForActiveSyncs();

      // Open any new ports BEFORE staging/closing/replacing DB files on disk.
      // A taken port fails here with nothing swapped and nothing closed or written.
      const wantPublicKey = nextConfig.web.enabled ? `${nextConfig.host}:${nextConfig.web.port}` : null;
      const wantMcpKey =
        nextConfig.mcp.enabled && nextConfig.mcp.standaloneEnabled ? `${nextConfig.mcp.host}:${nextConfig.mcp.port}` : null;

      if (wantPublicKey && wantPublicKey !== publicListenKey) {
        openedPublicServer = http.createServer((req, res) => dispatchWeb(req, res, { isPublicListener: true }));
        openedPublicAddr = await listenServer(openedPublicServer, nextConfig.web.port, nextConfig.host, 'web public port');
      }
      if (wantMcpKey && wantMcpKey !== mcpListenKey) {
        openedMcpServer = http.createServer(dispatchMcp);
        await listenServer(openedMcpServer, nextConfig.mcp.port, nextConfig.mcp.host, 'AI agent (MCP) server');
      }

      // PR-12: when restoring a backup, take an automatic safety backup first,
      // stage the restored DB, preflight-build the next generation against the
      // staged copy while `oldGen` and its DB remain completely open, and ONLY
      // then close `oldGen.db`, swap the file on disk (Windows-safe), and open
      // the live generation on `targetDbPath`. If anything still fails after
      // the file swap, `catch` rolls back the safety copy and activates the
      // rebuilt generation through every start step.
      let restoreResult = null;
      if (opts.restoreSqliteBytes) {
        if (!targetDbPath || targetDbPath === ':memory:') {
          throw new Error('Cannot restore into an in-memory database.');
        }
        safetyBackupPath = backupDatabase(oldGen.db, targetDbPath, 'before-restore');
        const stagingPath = path.join(
          path.dirname(targetDbPath),
          `.restore.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
        );
        let prebuiltPlaid = null;
        try {
          restoreResult = prepareRestoredStagingDb({
            sqliteBytes: opts.restoreSqliteBytes,
            stagingPath,
            liveDb: oldGen.db,
            passwordChangedAt: oldGen.config.web.passwordChangedAt ?? null,
            nowMs: now(),
          });

          // Preflight: verify Plaid client + full generation build succeed on
          // the staged DB while `oldGen` and `targetDbPath` are still untouched.
          prebuiltPlaid = plaidFactory(nextConfig.plaid);
          const preflightGen = buildGeneration(nextConfig, {
            dbPathOverride: stagingPath,
            prebuiltPlaid,
            dryRun: true,
          });
          try {
            preflightGen.db.pragma('wal_checkpoint(TRUNCATE)');
            preflightGen.db.pragma('journal_mode = DELETE');
          } catch {
            // Ignore pragma errors during preflight teardown.
          } finally {
            preflightGen.cancelAllTimers();
            preflightGen.closeDbNow();
          }
          for (const suffix of ['-wal', '-shm']) {
            try {
              fs.rmSync(stagingPath + suffix, { force: true });
            } catch {
              // Ignore missing sidecar files.
            }
          }

          oldGen.closeDbNow();
          for (const suffix of ['-wal', '-shm']) {
            try {
              fs.rmSync(targetDbPath + suffix, { force: true });
            } catch {
              // Ignore missing sidecar files.
            }
          }
          fs.renameSync(stagingPath, targetDbPath);
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(targetDbPath, 0o600);
            } catch {
              // Ignore chmod errors.
            }
          }
          dbReplacedOnDisk = true;
        } catch (stageErr) {
          for (const suffix of ['', '-wal', '-shm']) {
            try {
              fs.rmSync(stagingPath + suffix, { force: true });
            } catch {
              // Ignore cleanup errors.
            }
          }
          throw stageErr;
        }

        // Step 5 (restore): open the final generation on `targetDbPath`.
        nextGen = buildGeneration(nextConfig, { prebuiltPlaid });
      } else {
        // Step 5 (normal reload): build the entire next generation first (all or nothing).
        nextGen = buildGeneration(nextConfig);
      }

      if (restoreResult?.prodCountsByClient?.length) {
        for (const row of restoreResult.prodCountsByClient) {
          raiseProductionCounterSafe(row.plaid_client, row.cnt);
        }
      }

      // Step 7: swap in one synchronous step with no `await` inside: copy
      // sessions and ui_settings atomically in one transaction, switch `current`,
      // swap listener pointers, delete moved sessions from the old DB, and retire
      // the old generation. Once `current = nextGen` runs, nothing after the swap
      // may fail `reload()`.
      const dbChanged = normalizeDbKey(oldGen.config.databasePath) !== normalizeDbKey(nextConfig.databasePath);
      const passwordChanged = oldGen.config.web.passwordChangedAt !== nextConfig.web.passwordChangedAt;
      let movedTokenHashes = [];
      if (dbChanged && !dbReplacedOnDisk) {
        movedTokenHashes = stageCrossDbState(
          oldGen.db,
          nextGen.db,
          Math.floor(now() / 1000),
          nextConfig.web.passwordChangedAt
        );
      }

      let oldPublicToRetire = null;
      let oldMcpToRetire = null;
      let publicOpened = false;
      let mcpOpened = false;

      current = nextGen;
      swapped = true;

      if (!wantPublicKey) {
        oldPublicToRetire = publicServer;
        publicServer = null;
        publicListenKey = null;
        activePublicPort = null;
      } else if (openedPublicServer) {
        oldPublicToRetire = publicServer;
        publicServer = openedPublicServer;
        publicListenKey = wantPublicKey;
        activePublicPort = openedPublicAddr?.port ?? nextConfig.web.port;
        openedPublicServer = null;
        publicOpened = true;
      }

      if (!wantMcpKey) {
        oldMcpToRetire = mcpServer;
        mcpServer = null;
        mcpListenKey = null;
      } else if (openedMcpServer) {
        oldMcpToRetire = mcpServer;
        mcpServer = openedMcpServer;
        mcpListenKey = wantMcpKey;
        openedMcpServer = null;
        mcpOpened = true;
      }

      if (oldPublicToRetire) retiringServers.add(oldPublicToRetire);
      if (oldMcpToRetire) retiringServers.add(oldMcpToRetire);

      const logPostSwapError = (step, postErr) => {
        try {
          error(`[reload] ${step} failed:`, postErr instanceof Error ? postErr.name : 'Error');
        } catch {
          // Ignore logger failure after swap.
        }
      };

      if ((dbChanged || passwordChanged || opts.force) && Number.isInteger(nextConfig.web.passwordChangedAt)) {
        try {
          purgeOlderMcpAuthRows(nextGen.db, nextConfig.web.passwordChangedAt);
          purgeOlderWebSessions(nextGen.db, nextConfig.web.passwordChangedAt);
        } catch (postErr) {
          logPostSwapError('stale auth cleanup', postErr);
        }
      }

      if (publicOpened) {
        try {
          log(`Web app from other devices (password required): ${nextConfig.web.publicUrl}`);
        } catch (postErr) {
          logPostSwapError('public banner log', postErr);
        }
      }
      if (mcpOpened) {
        try {
          log(`AI agent (MCP) server: ${nextGen.mcpUrl?.href ?? `http://${nextConfig.mcp.host}:${nextConfig.mcp.port}/mcp`}`);
          if (!nextConfig.mcp.publicUrl) {
            log('  (this computer only; set MCP_PUBLIC_URL to use it from anywhere, see docs/MCP.md)');
          }
        } catch (postErr) {
          logPostSwapError('MCP banner log', postErr);
        }
      }

      if (movedTokenHashes.length > 0) {
        try {
          deleteSessionsByHash(oldGen.db, movedTokenHashes);
        } catch (postErr) {
          logPostSwapError('old session cleanup', postErr);
        }
      }

      retiredGenerations.add(oldGen);
      try {
        oldGen.retire();
      } catch (postErr) {
        logPostSwapError('old generation retire', postErr);
      }

      // Step 8: retire unwanted listeners WITHOUT waiting for open connections,
      // keep the sync schedule's due time without triggering a fresh 10s sync,
      // re-arm follow-up syncs, and notify the link guard.
      if (oldPublicToRetire) {
        try {
          retireServer(oldPublicToRetire);
        } catch (postErr) {
          logPostSwapError('public listener retire', postErr);
        }
      }
      if (oldMcpToRetire) {
        try {
          retireServer(oldMcpToRetire);
        } catch (postErr) {
          logPostSwapError('MCP listener retire', postErr);
        }
      }

      try {
        if (nextConfig.syncIntervalHours <= 0) {
          nextSyncDueAt = null;
        } else {
          const intervalMs = nextConfig.syncIntervalHours * 60 * 60 * 1000;
          if (nextSyncDueAt === null) {
            nextSyncDueAt = now() + intervalMs;
          } else {
            nextSyncDueAt = Math.min(nextSyncDueAt, now() + intervalMs);
          }
          nextGen.startSchedule(nextSyncDueAt);
        }
      } catch (postErr) {
        logPostSwapError('sync schedule restart', postErr);
      }

      try {
        nextGen.armFollowUps();
      } catch (postErr) {
        logPostSwapError('follow-up re-arm', postErr);
      }

      try {
        await nextGen.linkSessions?.onEnterMode?.();
        await linkGuard?.onEnterGeneration?.(nextGen);
      } catch (postErr) {
        logPostSwapError('link guard notify', postErr);
      }

      return {
        reloaded: true,
        generation: nextGen.id,
        mode: nextConfig.mode,
        databasePath: nextConfig.databasePath,
        ...(restoreResult
          ? {
              safetyBackupFilename: safetyBackupPath ? path.basename(safetyBackupPath) : null,
              restored: {
                accountsCount: restoreResult.accountsCount,
                transactionsCount: restoreResult.transactionsCount,
                connectionsCount: restoreResult.connectionsCount,
                preservedConnectionsCount: restoreResult.preservedConnectionsCount,
              },
            }
          : {}),
      };
    } catch (err) {
      if (openedPublicServer) await closeServerForce(openedPublicServer, 0);
      if (openedMcpServer) await closeServerForce(openedMcpServer, 0);
      if (nextGen && current !== nextGen) {
        nextGen.retire();
      }
      if (dbReplacedOnDisk && !swapped && safetyBackupPath && fs.existsSync(safetyBackupPath)) {
        try {
          for (const suffix of ['-wal', '-shm']) {
            try {
              fs.rmSync(targetDbPath + suffix, { force: true });
            } catch {
              // Ignore.
            }
          }
          fs.copyFileSync(safetyBackupPath, targetDbPath);
          if (process.platform !== 'win32') {
            try {
              fs.chmodSync(targetDbPath, 0o600);
            } catch {
              // Ignore.
            }
          }
          const rb = buildGeneration(oldGen.config, { prebuiltPlaid: oldGen.plaid });
          current = rb;
          rolledBackGen = rb;
          retiredGenerations.add(oldGen);
          try {
            oldGen.retire();
          } catch {
            // Ignore.
          }
          if (oldGen.config.syncIntervalHours > 0 && nextSyncDueAt !== null) {
            rb.startSchedule(nextSyncDueAt);
          }
          rb.armFollowUps();
          try {
            await rb.linkSessions?.onEnterMode?.();
            await linkGuard?.onEnterGeneration?.(rb);
          } catch {
            // Ignore.
          }
        } catch (rbErr) {
          error('[reload] restore rollback failed:', rbErr instanceof Error ? rbErr.name : 'Error');
        }
      } else if (schedulePaused && current === oldGen && !oldGen.retired && nextSyncDueAt !== null) {
        oldGen.startSchedule(nextSyncDueAt);
      }
      throw err;
    } finally {
      if (swapped || rolledBackGen) {
        resumeLinkDispatch();
        if (linkGuardPaused) {
          try {
            await linkGuard?.resumeLinkWork?.();
          } catch (postErr) {
            try {
              error('[reload] resume link work failed:', postErr instanceof Error ? postErr.name : 'Error');
            } catch {
              // Ignore logger failure after swap.
            }
          }
        }
      } else {
        oldGen.linkSessions?.resumeLinkWork();
        resumeLinkDispatch();
        if (linkGuardPaused) {
          await linkGuard?.resumeLinkWork?.();
        }
      }
    }
  }

  /** Serialized reload (D5 step 1): concurrent calls run strictly in order. */
  function reload(opts = {}) {
    const run = reloadQueue.then(
      () => doReload(opts),
      () => doReload(opts)
    );
    reloadQueue = run.catch(() => {});
    return run;
  }

  async function doStop() {
    if (stopped) return;
    stopped = true;
    started = false;
    nextSyncDueAt = null;
    clearTimeout(autoBackupTimer);
    pendingFollowUps.clear();
    const stopStartedAt = Date.now();
    // Pause link work immediately so no new poll ticks or exchanges start during socket close.
    current?.linkSessions?.pauseLinkWork?.({ forStop: true });
    resumeLinkDispatch();

    const serversToClose = [mainServer, publicServer, mcpServer, ...retiringServers].filter(Boolean);
    mainServer = null;
    publicServer = null;
    publicListenKey = null;
    activePublicPort = null;
    mcpServer = null;
    mcpListenKey = null;
    retiringServers.clear();

    await Promise.all(serversToClose.map((srv) => closeServerForce(srv, stopConnectionGraceMs)));

    if (current) {
      const gen = current;
      current = null;
      gen.linkSessions?.pauseLinkWork?.({ forStop: true });
      gen.cancelAllTimers();
      await Promise.all([
        gen.linkSessions?.waitForInFlightExchange?.(stopSyncWaitMs),
        gen.waitForActiveSyncs(stopSyncWaitMs),
      ]);
      // Keep the DB open for an in-flight exchange up to stopExchangeWaitMs (inside D5's 2s
      // hard shutdown limit) so a slightly slow Plaid answer still saves its access token.
      if (gen.linkSessions?.hasInFlightExchange?.()) {
        const remainingExchangeMs = Math.max(0, stopExchangeWaitMs - (Date.now() - stopStartedAt));
        if (remainingExchangeMs > 0) {
          await gen.linkSessions.waitForOnlyExchanges(remainingExchangeMs);
        }
      }
      gen.linkSessions?.retire?.();
      gen.closeDbNow();
    }
    for (const old of [...retiredGenerations]) {
      old.linkSessions?.retire?.();
      old.cancelAllTimers();
      old.closeDbNow();
    }
  }

  /** Queues shutdown behind any in-progress reload so no generation is left open. */
  function stop() {
    stopping = true;
    const run = reloadQueue.then(
      () => doStop(),
      () => doStop()
    );
    reloadQueue = run.catch(() => {});
    return run;
  }

  const api = {
    store,
    rateLimiter,
    start,
    reload,
    stop,
    get current() {
      return current;
    },
    addresses() {
      return {
        main: mainServer?.address() ?? null,
        public: publicServer?.address() ?? null,
        mcp: mcpServer?.address() ?? null,
      };
    },
  };

  return api;
}

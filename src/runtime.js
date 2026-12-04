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
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { openDatabase } from './db/index.js';
import { createPlaidClient } from './plaid/client.js';
import { createApp } from './app.js';
import { createMcpHttpApp } from './mcp/http.js';
import { createLoginRateLimiter, createWebLogin } from './webAuth.js';
import { createUpdateChecker, readPackageInfo } from './updates.js';
import { createSettingsStore } from './settings/store.js';
import { resolveConfig } from './settings/resolve.js';
import {
  classifyDatabaseLocation,
  createDiagnosticsRoutes,
  createDiagnosticsService,
  detectInDocker,
} from './diagnostics/index.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FOLLOW_UP_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_FOLLOW_UP_DELAYS_MS = [60_000, 5 * 60_000];
const DEFAULT_OLD_DB_CLOSE_GRACE_MS = 30_000;
const DEFAULT_SYNC_INITIAL_DELAY_MS = 10_000;
const DEFAULT_LISTENER_CLOSE_GRACE_MS = 2_000;
const DEFAULT_STOP_CONNECTION_GRACE_MS = 250;
const DEFAULT_STOP_SYNC_WAIT_MS = 1_000;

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
function stageCrossDbState(oldDb, nextDb, nowSeconds) {
  const movedTokenHashes = [];

  if (tableExists(oldDb, 'web_sessions')) {
    const rows = oldDb
      .prepare('SELECT token_hash, expires_at, created_at FROM web_sessions WHERE expires_at > ?')
      .all(nowSeconds);
    if (rows.length > 0) {
      ensureWebSessionsTable(nextDb);
      const insert = nextDb.prepare(
        'INSERT OR REPLACE INTO web_sessions (token_hash, expires_at, created_at) VALUES (?, ?, ?)'
      );
      const tx = nextDb.transaction((items) => {
        for (const r of items) {
          insert.run(r.token_hash, r.expires_at, r.created_at);
        }
      });
      tx(rows);
      for (const r of rows) movedTokenHashes.push(r.token_hash);
    }
  }

  if (tableExists(oldDb, 'ui_settings')) {
    const rows = oldDb.prepare('SELECT key, value_json, updated_at FROM ui_settings').all();
    if (rows.length > 0) {
      const targetHasRows =
        tableExists(nextDb, 'ui_settings') &&
        nextDb.prepare('SELECT COUNT(*) FROM ui_settings').pluck().get() > 0;
      if (!targetHasRows) {
        ensureUiSettingsTable(nextDb);
        const insert = nextDb.prepare(
          'INSERT OR REPLACE INTO ui_settings (key, value_json, updated_at) VALUES (?, ?, ?)'
        );
        const tx = nextDb.transaction((items) => {
          for (const r of items) {
            insert.run(r.key, r.value_json, r.updated_at);
          }
        });
        tx(rows);
      }
    }
  }

  return movedTokenHashes;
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
      apiToken: cfg.mcp.apiToken ?? null,
      publicUrl: cfg.mcp.publicUrl ?? null,
      port: cfg.mcp.port,
      host: cfg.mcp.host,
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
  createMcpApp = createMcpHttpApp,
  createRouteGroups,
  linkGuard,
  updates: updatesOverride,
  pkg = readPackageInfo(),
  inDocker = detectInDocker({ env }),
  now = () => Date.now(),
  followUpDelaysMs = DEFAULT_FOLLOW_UP_DELAYS_MS,
  oldDbCloseGraceMs = DEFAULT_OLD_DB_CLOSE_GRACE_MS,
  syncInitialDelayMs = DEFAULT_SYNC_INITIAL_DELAY_MS,
  listenerCloseGraceMs = DEFAULT_LISTENER_CLOSE_GRACE_MS,
  stopConnectionGraceMs = DEFAULT_STOP_CONNECTION_GRACE_MS,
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

  // Next scheduled sync due timestamp (ms); preserved across reloads so reloads never trigger a 10s sync.
  let nextSyncDueAt = null;

  // Follow-up sync deadlines armed via afterLink, so a reload re-arms them on the new generation.
  const pendingFollowUps = new Set();

  // Serializes reload() and stop() calls so they run strictly one at a time (D5 step 1).
  let reloadQueue = Promise.resolve();

  function getUpdateChecker(config) {
    if (updatesOverride !== undefined) return updatesOverride;
    const key = `${config.updateCheck}:${config.cloudHost ?? ''}`;
    if (!cachedUpdates || cachedUpdatesKey !== key) {
      cachedUpdates = createUpdateChecker({
        currentVersion: pkg.version,
        repo: pkg.repo,
        enabled: config.updateCheck,
        cloudHost: config.cloudHost,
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

  function resolveCurrentConfig() {
    const settings = store.read();
    return resolveConfig(env, settings, { rootDir, dataDir: resolvedDataDir });
  }

  function dispatchWeb(req, res, { isPublicListener = false } = {}) {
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

  function buildGeneration(config) {
    const id = nextGenId++;
    const db = openDb(config.databasePath);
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
        activeSyncs.add(promise);
        promise
          .catch(() => {})
          .finally(() => {
            activeSyncs.delete(promise);
          });
        return promise;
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
        if (gen.inFlight <= 0) {
          gen.closeDbNow();
        }
      },

      retire() {
        if (gen.retired) return;
        gen.retired = true;
        gen.cancelAllTimers();
        if (gen.inFlight <= 0) {
          gen.closeDbNow();
        } else {
          retiredGenerations.add(gen);
          closeGraceTimer = setTimeout(() => {
            gen.closeDbNow();
          }, oldDbCloseGraceMs);
          closeGraceTimer.unref?.();
        }
      },
    };

    try {
      plaid = createPlaid(config.plaid);
      gen.plaid = plaid;

      if (config.web.enabled || config.web.loginOnMainPort) {
        webLogin = createWebLogin({
          db,
          // Invariant I6: signing in, signing out, and checking a session act
          // on the database in charge at that moment, never an outdated DB.
          getDb: () => (current && !current.closed ? current.db : db),
          password: config.web.password,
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

      // D6 rule 2: route groups receive ONLY narrow, secret-free objects —
      // never the settings store, the resolved configuration, or the runtime.
      const extra = createRouteGroups
        ? createRouteGroups({
            db,
            plaid,
            webLogin,
            mode: config.mode,
            reload: (opts) => reload(opts),
            services: {},
          }) || {}
        : {};

      app = createApp({
        db,
        updates,
        version: pkg.version,
        instanceId: (env.DASHBOARD_INSTANCE_ID || '').trim() || undefined,
        plaid,
        webLogin,
        connectionLimit: config.plaid.connectionLimit,
        allowedHosts: config.allowedHosts,
        routes: [diagnosticsRoutes, ...(extra.routes || [])],
        capabilities: { diagnostics: true, ...(extra.capabilities || {}) },
        afterLink: (connectionId) => {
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
        },
      });
      gen.app = app;

      if (config.mcp.enabled) {
        const mcp = createMcpApp({ db, environment: config.plaid.env, ...config.mcp });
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

      if (config.web.enabled) {
        const pubSrv = http.createServer((req, res) => dispatchWeb(req, res, { isPublicListener: true }));
        const pubAddr = await listenServer(pubSrv, config.web.port, config.host, 'web public port');
        publicServer = pubSrv;
        publicListenKey = `${config.host}:${config.web.port}`;
        activePublicPort = pubAddr?.port ?? config.web.port;
      }

      if (config.mcp.enabled) {
        const mSrv = http.createServer(dispatchMcp);
        await listenServer(mSrv, config.mcp.port, config.mcp.host, 'AI agent (MCP) server');
        mcpServer = mSrv;
        mcpListenKey = `${config.mcp.host}:${config.mcp.port}`;
      }

      const banner = !config.plaid.enabled
        ? 'off (bank files only; add Plaid keys to .env to link banks, see docs/PLAID.md)'
        : config.plaid.env === 'sandbox'
          ? 'SANDBOX (test data only)'
          : 'PRODUCTION (real accounts)';
      log(`Personal Finance Dashboard ${pkg.version} running at http://localhost:${mainAddr?.port ?? config.port}`);
      log(`Plaid: ${banner}`);
      if (config.web.loginOnMainPort) log('Sign-in: password required (APP_PASSWORD in .env).');
      log(`Database: ${config.databasePath}`);
      if (config.web.enabled) {
        log(`Web app from other devices (password required): ${config.web.publicUrl}`);
      }
      if (config.mcp.enabled) {
        log(`AI agent (MCP) server: ${initialGen.mcpUrl?.href ?? `http://${config.mcp.host}:${config.mcp.port}/mcp`}`);
        if (!config.mcp.publicUrl) {
          log('  (this computer only; set MCP_PUBLIC_URL to use it from anywhere, see docs/MCP.md)');
        }
      } else {
        log('AI agent (MCP) server is off. Run `npm run mcp:setup` to turn it on (see docs/MCP.md).');
      }

      if (config.syncIntervalHours > 0) {
        nextSyncDueAt = now() + syncInitialDelayMs;
        initialGen.startSchedule(nextSyncDueAt);
        log(`Automatic sync every ${config.syncIntervalHours} hour(s).`);
      }
      initialGen.armFollowUps();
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
    let linkPaused = false;
    if (linkGuard) {
      await linkGuard.pauseLinkWork?.();
      linkPaused = true;
    }

    let schedulePaused = false;
    let nextGen = null;
    let openedPublicServer = null;
    let openedPublicAddr = null;
    let openedMcpServer = null;

    try {
      if (linkGuard) {
        await linkGuard.waitForInFlightExchange?.();
        await linkGuard.checkReloadAllowed?.(oldGen.config, nextConfig, opts);
      }

      // Step 4: pause schedule and wait for any sync in progress on the old generation.
      oldGen.pauseSchedule();
      schedulePaused = true;
      await oldGen.waitForActiveSyncs();

      // Step 5: build the entire next generation first (all or nothing).
      nextGen = buildGeneration(nextConfig);

      // Step 6: open any new ports BEFORE staging sessions or swapping. A taken
      // port fails here with nothing swapped and nothing written to either DB.
      const wantPublicKey = nextConfig.web.enabled ? `${nextConfig.host}:${nextConfig.web.port}` : null;
      const wantMcpKey = nextConfig.mcp.enabled ? `${nextConfig.mcp.host}:${nextConfig.mcp.port}` : null;

      if (wantPublicKey && wantPublicKey !== publicListenKey) {
        openedPublicServer = http.createServer((req, res) => dispatchWeb(req, res, { isPublicListener: true }));
        openedPublicAddr = await listenServer(openedPublicServer, nextConfig.web.port, nextConfig.host, 'web public port');
      }
      if (wantMcpKey && wantMcpKey !== mcpListenKey) {
        openedMcpServer = http.createServer(dispatchMcp);
        await listenServer(openedMcpServer, nextConfig.mcp.port, nextConfig.mcp.host, 'AI agent (MCP) server');
      }

      // Step 7: swap in one synchronous step with no `await` inside: write
      // sessions to the new DB, switch `current`, swap listener pointers,
      // delete moved sessions from the old DB, and cancel all old timers.
      const dbChanged = normalizeDbKey(oldGen.config.databasePath) !== normalizeDbKey(nextConfig.databasePath);
      let movedTokenHashes = [];
      let oldPublicToRetire = null;
      let oldMcpToRetire = null;

      try {
        if (dbChanged) {
          movedTokenHashes = stageCrossDbState(oldGen.db, nextGen.db, Math.floor(now() / 1000));
        }

        current = nextGen;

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
          log(`Web app from other devices (password required): ${nextConfig.web.publicUrl}`);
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
          log(`AI agent (MCP) server: ${nextGen.mcpUrl?.href ?? `http://${nextConfig.mcp.host}:${nextConfig.mcp.port}/mcp`}`);
          if (!nextConfig.mcp.publicUrl) {
            log('  (this computer only; set MCP_PUBLIC_URL to use it from anywhere, see docs/MCP.md)');
          }
        }

        if (movedTokenHashes.length > 0) {
          deleteSessionsByHash(oldGen.db, movedTokenHashes);
        }
        oldGen.retire();
      } catch (swapErr) {
        if (current !== nextGen && movedTokenHashes.length > 0) {
          try {
            deleteSessionsByHash(nextGen.db, movedTokenHashes);
          } catch {
            // Ignore cleanup failure during rollback.
          }
        }
        throw swapErr;
      }

      // Step 8: retire unwanted listeners WITHOUT waiting for open connections,
      // keep the sync schedule's due time without triggering a fresh 10s sync,
      // re-arm follow-up syncs, and notify the link guard.
      if (oldPublicToRetire) retireServer(oldPublicToRetire);
      if (oldMcpToRetire) retireServer(oldMcpToRetire);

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

      nextGen.armFollowUps();
      await linkGuard?.onEnterGeneration?.(nextGen);

      return { reloaded: true, generation: nextGen.id, mode: nextConfig.mode, databasePath: nextConfig.databasePath };
    } catch (err) {
      if (openedPublicServer) await closeServerForce(openedPublicServer, 0);
      if (openedMcpServer) await closeServerForce(openedMcpServer, 0);
      if (nextGen && current !== nextGen) {
        nextGen.retire();
      }
      if (schedulePaused && current === oldGen && !oldGen.retired && nextSyncDueAt !== null) {
        oldGen.startSchedule(nextSyncDueAt);
      }
      throw err;
    } finally {
      if (linkPaused) {
        await linkGuard?.resumeLinkWork?.();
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
    pendingFollowUps.clear();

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
      gen.cancelAllTimers();
      await gen.waitForActiveSyncs(DEFAULT_STOP_SYNC_WAIT_MS);
      gen.closeDbNow();
    }
    for (const old of [...retiredGenerations]) {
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

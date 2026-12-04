/**
 * In-process runtime for Personal Finance Dashboard (architecture D4, D5, D12).
 *
 * Owns the settings store, the long-lived sign-in rate limiter, the stable
 * HTTP listeners (main port, optional public web port, optional MCP port),
 * and generation-scoped resources (resolved config, SQLite handle, Plaid
 * client, Express web app, optional MCP app, sync schedule, follow-up timers).
 *
 * `reload()` applies settings changes without restarting the process:
 *   1. Runs one at a time; concurrent callers queue.
 *   2. Skips work if nothing effective changed.
 *   3. Runs the optional link-session guard in exact D5 order (pause -> wait -> check).
 *   4. Pauses the sync schedule and waits for any sync in progress to finish.
 *   5. Builds the entire next generation first (all-or-nothing: any failure leaves
 *      the current generation serving untouched).
 *   6. Swaps atomically; moves unexpired web sessions (preserving `created_at`)
 *      and copies `ui_settings` when switching database files; retires the old
 *      generation and closes its database once in-flight requests drain (or after
 *      the grace timeout).
 *   7. Reconciles public/MCP listeners, restarts the sync schedule, and re-arms
 *      follow-up syncs on the new generation.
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

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FOLLOW_UP_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_FOLLOW_UP_DELAYS_MS = [60_000, 5 * 60_000];
const DEFAULT_OLD_DB_CLOSE_GRACE_MS = 30_000;
const DEFAULT_SYNC_INITIAL_DELAY_MS = 10_000;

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

/** Removes moved sessions from the old database after a swap succeeds (D5 + I6). */
function deleteMovedSessions(oldDb, tokenHashes) {
  if (!tokenHashes.length || !tableExists(oldDb, 'web_sessions')) return;
  const del = oldDb.prepare('DELETE FROM web_sessions WHERE token_hash = ?');
  const tx = oldDb.transaction((hashes) => {
    for (const h of hashes) del.run(h);
  });
  tx(tokenHashes);
}

/** Verifies a candidate password against a stored scrypt hash record from settings.json. */
function verifyScryptRecord(candidate, record) {
  if (!record || typeof record.hash !== 'string' || typeof record.salt !== 'string') return false;
  try {
    const expected = Buffer.from(record.hash, 'hex');
    const salt = Buffer.from(record.salt, 'hex');
    if (!expected.length || !salt.length) return false;
    const derived = crypto.scryptSync(candidate, salt, expected.length, {
      N: Number(record.N) || 32768,
      r: Number(record.r) || 8,
      p: Number(record.p) || 1,
    });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** Deterministic fingerprint of all effective settings that require a generation swap. */
function configFingerprint(cfg) {
  return JSON.stringify({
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

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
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
  now = () => Date.now(),
  followUpDelaysMs = DEFAULT_FOLLOW_UP_DELAYS_MS,
  oldDbCloseGraceMs = DEFAULT_OLD_DB_CLOSE_GRACE_MS,
  syncInitialDelayMs = DEFAULT_SYNC_INITIAL_DELAY_MS,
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
  let stopped = false;

  let mainServer = null;
  let publicServer = null;
  let publicListenKey = null;
  let activePublicPort = null;

  let mcpServer = null;
  let mcpListenKey = null;

  // Follow-up sync deadlines armed via afterLink, so a reload re-arms them on the new generation.
  const pendingFollowUps = new Set();

  // Serializes reload() calls so they run strictly one at a time (D5 step 1).
  let reloadQueue = Promise.resolve();

  function resolveCurrentConfig() {
    const settings = store.read();
    return resolveConfig(env, settings, { rootDir, dataDir: resolvedDataDir });
  }

  function dispatchWeb(req, res) {
    const gen = current;
    if (!gen) {
      res.statusCode = 503;
      res.end('Personal Finance Dashboard is starting up.');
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
    const intervals = new Set();
    const scheduleTimers = new Set();
    const scheduleIntervals = new Set();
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

      scheduleInterval(fn, intervalMs, { isSchedule = false } = {}) {
        if (gen.retired) return null;
        const handle = setInterval(() => {
          if (gen.retired) return;
          fn();
        }, intervalMs);
        handle.unref?.();
        intervals.add(handle);
        if (isSchedule) scheduleIntervals.add(handle);
        return handle;
      },

      pauseSchedule() {
        for (const h of scheduleTimers) {
          clearTimeout(h);
          timers.delete(h);
        }
        scheduleTimers.clear();
        for (const h of scheduleIntervals) {
          clearInterval(h);
          intervals.delete(h);
        }
        scheduleIntervals.clear();
      },

      cancelAllTimers() {
        for (const h of timers) clearTimeout(h);
        timers.clear();
        scheduleTimers.clear();
        for (const h of intervals) clearInterval(h);
        intervals.clear();
        scheduleIntervals.clear();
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

      async waitForActiveSyncs() {
        while (true) {
          const pending = [...activeSyncs];
          const httpSync = gen.app?.locals?.getSyncInFlight?.();
          if (httpSync && !activeSyncs.has(httpSync)) pending.push(httpSync);
          if (!pending.length) break;
          await Promise.allSettled(pending);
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

      startSchedule() {
        if (gen.retired || gen.config.syncIntervalHours <= 0) return;
        const tick = () => gen.runBackgroundSync('scheduled sync');
        gen.scheduleTimeout(tick, syncInitialDelayMs, { isSchedule: true });
        gen.scheduleInterval(tick, gen.config.syncIntervalHours * 60 * 60 * 1000, { isSchedule: true });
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
          password: config.web.password,
          verifyPassword: config.web.password
            ? undefined
            : (candidate) => verifyScryptRecord(candidate, config.web.passwordHash),
          publicPort: config.web.enabled ? () => activePublicPort ?? config.web.port : undefined,
          always: config.web.loginOnMainPort,
          now,
          rateLimiter,
        });
        gen.webLogin = webLogin;
      }

      const updates =
        updatesOverride !== undefined
          ? updatesOverride
          : createUpdateChecker({
              currentVersion: pkg.version,
              repo: pkg.repo,
              enabled: config.updateCheck,
              cloudHost: config.cloudHost,
            });

      const extra = createRouteGroups
        ? createRouteGroups({ runtime: api, config, db, plaid, webLogin, store }) || {}
        : {};

      app = createApp({
        db,
        updates,
        version: pkg.version,
        plaid,
        webLogin,
        connectionLimit: config.plaid.connectionLimit,
        allowedHosts: config.allowedHosts,
        routes: extra.routes || [],
        capabilities: extra.capabilities || {},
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

  async function reconcilePublicServer(config) {
    if (!started) return;
    if (config.web.enabled) {
      const wantKey = `${config.host}:${config.web.port}`;
      if (publicServer && publicListenKey !== wantKey) {
        await closeServer(publicServer);
        publicServer = null;
        publicListenKey = null;
        activePublicPort = null;
      }
      if (!publicServer) {
        const srv = http.createServer(dispatchWeb);
        const addr = await listenServer(srv, config.web.port, config.host, 'web public port');
        publicServer = srv;
        publicListenKey = wantKey;
        activePublicPort = addr?.port ?? config.web.port;
        log(`Web app from other devices (password required): ${config.web.publicUrl}`);
      }
    } else if (publicServer) {
      await closeServer(publicServer);
      publicServer = null;
      publicListenKey = null;
      activePublicPort = null;
    }
  }

  async function reconcileMcpServer(config, mcpUrl) {
    if (!started) return;
    if (config.mcp.enabled) {
      const wantKey = `${config.mcp.host}:${config.mcp.port}`;
      if (mcpServer && mcpListenKey !== wantKey) {
        await closeServer(mcpServer);
        mcpServer = null;
        mcpListenKey = null;
      }
      if (!mcpServer) {
        const srv = http.createServer(dispatchMcp);
        await listenServer(srv, config.mcp.port, config.mcp.host, 'AI agent (MCP) server');
        mcpServer = srv;
        mcpListenKey = wantKey;
        log(`AI agent (MCP) server: ${mcpUrl?.href ?? `http://${config.mcp.host}:${config.mcp.port}/mcp`}`);
        if (!config.mcp.publicUrl) {
          log('  (this computer only; set MCP_PUBLIC_URL to use it from anywhere, see docs/MCP.md)');
        }
      }
    } else if (mcpServer) {
      await closeServer(mcpServer);
      mcpServer = null;
      mcpListenKey = null;
    }
  }

  async function start() {
    if (started) return api.addresses();
    const config = resolveCurrentConfig();
    const initialGen = buildGeneration(config);
    current = initialGen;

    const srv = http.createServer(dispatchWeb);
    try {
      const mainAddr = await listenServer(srv, config.port, config.host, 'Personal Finance Dashboard');
      mainServer = srv;
      started = true;

      const banner = !config.plaid.enabled
        ? 'off (bank files only; add Plaid keys to .env to link banks, see docs/PLAID.md)'
        : config.plaid.env === 'sandbox'
          ? 'SANDBOX (test data only)'
          : 'PRODUCTION (real accounts)';
      log(`Personal Finance Dashboard ${pkg.version} running at http://localhost:${mainAddr?.port ?? config.port}`);
      log(`Plaid: ${banner}`);
      if (config.web.loginOnMainPort) log('Sign-in: password required (APP_PASSWORD in .env).');
      log(`Database: ${config.databasePath}`);

      await reconcilePublicServer(config);
      await reconcileMcpServer(config, initialGen.mcpUrl);
      if (!config.mcp.enabled) {
        log('AI agent (MCP) server is off. Run `npm run mcp:setup` to turn it on (see docs/MCP.md).');
      }

      if (config.syncIntervalHours > 0) {
        initialGen.startSchedule();
        log(`Automatic sync every ${config.syncIntervalHours} hour(s).`);
      }
      initialGen.armFollowUps();
      await linkGuard?.onEnterGeneration?.(initialGen);

      return api.addresses();
    } catch (err) {
      started = false;
      await closeServer(mcpServer);
      mcpServer = null;
      mcpListenKey = null;
      await closeServer(publicServer);
      publicServer = null;
      publicListenKey = null;
      activePublicPort = null;
      await closeServer(mainServer);
      mainServer = null;
      initialGen.retire();
      current = null;
      throw err;
    }
  }

  async function doReload(opts = {}) {
    if (stopped) throw new Error('Runtime has been stopped.');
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

      // Carry unexpired web sessions (moved after swap) and display preferences when DB changes.
      const dbChanged = normalizeDbKey(oldGen.config.databasePath) !== normalizeDbKey(nextConfig.databasePath);
      const movedTokenHashes = dbChanged ? stageCrossDbState(oldGen.db, nextGen.db, Math.floor(now() / 1000)) : [];

      // Step 6 & 7a: swap atomically and reconcile public/MCP listeners; if binding a new
      // listener fails, roll back to oldGen cleanly before deleting moved sessions or retiring.
      current = nextGen;
      try {
        await reconcilePublicServer(nextConfig);
        await reconcileMcpServer(nextConfig, nextGen.mcpUrl);
      } catch (listenErr) {
        current = oldGen;
        await reconcilePublicServer(oldGen.config).catch(() => {});
        await reconcileMcpServer(oldGen.config, oldGen.mcpUrl).catch(() => {});
        throw listenErr;
      }

      if (movedTokenHashes.length > 0) {
        deleteMovedSessions(oldGen.db, movedTokenHashes);
      }
      oldGen.retire();

      // Step 7b: restart schedule, re-arm follow-up syncs, notify link guard.
      nextGen.startSchedule();
      nextGen.armFollowUps();
      await linkGuard?.onEnterGeneration?.(nextGen);

      return { reloaded: true, generation: nextGen.id, mode: nextConfig.mode, databasePath: nextConfig.databasePath };
    } catch (err) {
      if (nextGen && current !== nextGen) {
        nextGen.retire();
      }
      if (schedulePaused && current === oldGen && !oldGen.retired) {
        oldGen.startSchedule();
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

  async function stop() {
    if (stopped) return;
    stopped = true;
    started = false;
    pendingFollowUps.clear();
    await Promise.all([closeServer(mainServer), closeServer(publicServer), closeServer(mcpServer)]);
    mainServer = null;
    publicServer = null;
    publicListenKey = null;
    activePublicPort = null;
    mcpServer = null;
    mcpListenKey = null;
    if (current) {
      const gen = current;
      current = null;
      gen.cancelAllTimers();
      await gen.waitForActiveSyncs();
      gen.closeDbNow();
    }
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

/**
 * Link sessions and Hosted Link server-side service & optional route group
 * (Issue #6, PR-08; hosted-link.md H1, H2, H6, H7 server part, H8, Server API;
 * architecture.md D5, D6, D7, D10, D12).
 *
 * Security boundary (D6):
 * - Never imports anything from `src/settings/` and never reads raw settings.
 * - No log line ever prints a link token, hosted URL, public token, or access
 *   token; only error types (`err.name`) are logged.
 * - Only `POST /api/link/sessions` returns `linkToken` and `url`. Every other
 *   route returns strictly allow-listed status metadata with `Cache-Control: no-store`.
 */
import crypto from 'node:crypto';
import { PlaidApiError } from '../plaid/client.js';
import { explainPlaidError, isPlaidRateLimit, parseInvalidProducts } from '../plaid/errors.js';
import { fillInstitutionInfo, getConnection, productionConnectionsUsed } from './connections.js';
import { syncConnection } from './sync.js';

export const SESSION_LIFETIME_SECONDS = 1800; // 30 minutes (H1)
export const REUSE_MIN_REMAINING_MS = 5 * 60 * 1000; // 5 minutes (H1)
export const FAST_POLL_WINDOW_MS = 3 * 60 * 1000; // 3 minutes (H2)
export const FAST_POLL_INTERVAL_MS = 5_000; // 5 seconds (H2)
export const SLOW_POLL_INTERVAL_MS = 15_000; // 15 seconds (H2)
export const MANUAL_CHECK_MIN_INTERVAL_MS = 2_000; // 2 seconds per session (H2)
export const EXPIRY_GRACE_MS = 60_000; // 1 minute past expires_at (H2)
export const LATE_SAVE_WINDOW_MS = 30 * 60 * 1000; // 30 minutes past expires_at (H2)
export const PLAID_HISTORY_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 hours past expires_at (H2)
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (H1)
export const RECENT_FAILED_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours (Server API)

const FINAL_STATUSES = new Set(['linked', 'repaired', 'expired', 'failed']);
const RETRYABLE_EXCHANGE_CODES = new Set([
  'PLAID_UNREACHABLE',
  'INVALID_API_KEYS',
  'INTERNAL_SERVER_ERROR',
  'PLANNED_MAINTENANCE',
]);

function generateSessionId() {
  return crypto.randomBytes(16).toString('base64url');
}

function parseTimeMs(ts) {
  if (!ts || typeof ts !== 'string') return NaN;
  const iso = ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`;
  return Date.parse(iso);
}

/**
 * Formats a timestamp as e.g. `3:42 pm` for the `LINK_IN_PROGRESS` message
 * ("A bank link is still in progress. Finish it in the Plaid tab, or try again after 3:42 pm.").
 */
export function formatShortTime(ms) {
  const d = new Date(ms);
  const hours24 = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, '0');
  const suffix = hours24 >= 12 ? 'pm' : 'am';
  const hours12 = hours24 % 12 || 12;
  return `${hours12}:${minutes} ${suffix}`;
}

export function formatLinkInProgressMessage(untilMs) {
  return `A bank link is still in progress. Finish it in the Plaid tab, or try again after ${formatShortTime(untilMs)}.`;
}

function isRetryableExchangeError(err) {
  if (!(err instanceof PlaidApiError)) return true;
  if (isPlaidRateLimit(err)) return true;
  if (err.type === 'API_ERROR') return true;
  return RETRYABLE_EXCHANGE_CODES.has(err.code);
}

function normalizeAddProducts(raw) {
  if (raw == null) return { ok: true, list: [], text: '' };
  if (!Array.isArray(raw)) return { ok: false, error: 'addProducts must be an array.' };
  const list = [...new Set(raw.filter((p) => p === 'liabilities' || p === 'investments'))].sort();
  return { ok: true, list, text: list.join(',') };
}

function hasLinkSessionsTable(db) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'link_sessions'").get());
  } catch {
    return false;
  }
}

/**
 * Counts in-flight `new` Production link sessions in `db` (`pending` or
 * `exchanging`). A final session whose `link_token` is only being watched is
 * NOT counted; a further-result row still being saved IS counted (H1, H2).
 */
export function countPendingNewProductionSessions(db) {
  if (!db || !hasLinkSessionsTable(db)) return 0;
  return db
    .prepare(
      `SELECT COUNT(*) FROM link_sessions
        WHERE environment = 'production'
          AND kind = 'new'
          AND status IN ('pending', 'exchanging')`
    )
    .pluck()
    .get();
}

/**
 * Returns the latest deadline (ms) by which every in-flight `new` Production
 * session in `db` will be settled, or `null` if none are in flight.
 */
export function latestPendingProductionDeadlineMs(db) {
  if (!db || !hasLinkSessionsTable(db)) return null;
  const rows = db
    .prepare(
      `SELECT expires_at, public_token
         FROM link_sessions
        WHERE environment = 'production'
          AND kind = 'new'
          AND status IN ('pending', 'exchanging')`
    )
    .all();
  if (!rows.length) return null;
  let maxMs = 0;
  for (const r of rows) {
    const expMs = parseTimeMs(r.expires_at);
    if (!Number.isFinite(expMs)) continue;
    const deadline = r.public_token ? expMs + LATE_SAVE_WINDOW_MS : expMs + EXPIRY_GRACE_MS;
    if (deadline > maxMs) maxMs = deadline;
  }
  return maxMs || null;
}

/**
 * Checks whether a reload from `oldConfig` to `nextConfig` would close or
 * replace the real-bank database or invalidate Production tokens while a `new`
 * Production link session is in flight (hosted-link.md H2, architecture D5).
 * Throws an Error with `code = 'LINK_IN_PROGRESS'` and `until` when refused.
 */
export function checkReloadAllowedForLinkSessions(db, oldConfig, nextConfig, opts = {}) {
  if (!oldConfig || oldConfig.mode !== 'real') return;
  const untilMs = latestPendingProductionDeadlineMs(db);
  if (untilMs === null) return;

  const sameDb =
    oldConfig.databasePath === nextConfig.databasePath ||
    (oldConfig.databasePath !== ':memory:' &&
      nextConfig.databasePath !== ':memory:' &&
      String(oldConfig.databasePath) === String(nextConfig.databasePath));

  const leavingRealMode = nextConfig.mode !== 'real';
  const replacingRealDb = Boolean(opts?.restoringBackup) || !sameDb;
  const turningOffProduction =
    oldConfig.plaid.enabled &&
    oldConfig.plaid.env === 'production' &&
    (!nextConfig.plaid.enabled || nextConfig.plaid.env !== 'production');
  const changingClientAccount = Boolean(
    oldConfig.plaid.clientId && nextConfig.plaid.clientId !== oldConfig.plaid.clientId
  );

  if (leavingRealMode || replacingRealDb || turningOffProduction || changingClientAccount) {
    const err = new Error(formatLinkInProgressMessage(untilMs));
    err.code = 'LINK_IN_PROGRESS';
    err.until = new Date(untilMs).toISOString();
    throw err;
  }
}

/**
 * Creates a generation-scoped link-session service and poller.
 *
 * All timers belong to the generation that created this service and are
 * cancelled when `retire()` is called (architecture D5).
 */
export function createLinkSessionsService({
  db,
  plaid,
  environment = plaid?.env ?? 'production',
  clientFingerprint = null,
  connectionLimit = 0,
  publicUrl = null,
  hasRedirectUri = false,
  getProductionConnectionsUsed,
  onProductionConnectionStored,
  onProductionResultLost,
  onTrialLimitReached,
  onLiabilitiesProductStatus,
  onRedirectUriRejected,
  afterLink = () => {},
  trackSync = (p) => p,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimer = (h) => clearTimeout(h),
  autoPoll = true,
  error = console.error,
} = {}) {
  const env = environment;
  const getUsedConnections =
    typeof getProductionConnectionsUsed === 'function'
      ? () => getProductionConnectionsUsed()
      : () => productionConnectionsUsed(db, clientFingerprint);

  let retired = false;
  let paused = false;
  let stoppingForShutdown = false;
  let pollTimer = null;
  let pollTimerDueAt = null;
  let resumeWaiters = [];

  const inFlightChecks = new Map(); // sessionId -> Promise
  const inFlightExchanges = new Set(); // Promise
  const inFlightCreates = new Set(); // Promise
  const lastPolledAtMs = new Map(); // sessionId -> ms
  const lastManualCheckAtMs = new Map(); // sessionId -> ms
  const lastSyncedFinishBySession = new Map(); // sessionId -> finished_at string
  const lastSyncSummaryBySession = new Map(); // sessionId -> sanitized sync result

  function logErr(label, err) {
    try {
      error(`[link-sessions] ${label}:`, err instanceof Error ? err.name : 'Error');
    } catch {
      // Never throw from error logging.
    }
  }

  function clearPollTimer() {
    if (pollTimer != null) {
      clearTimer(pollTimer);
      pollTimer = null;
      pollTimerDueAt = null;
    }
  }

  function getSessionRow(id) {
    if (retired || !id || typeof id !== 'string') return null;
    return db.prepare('SELECT * FROM link_sessions WHERE id = ? AND environment = ?').get(id, env) ?? null;
  }

  function sanitizeSyncResult(syncRes) {
    if (!syncRes) return undefined;
    if (syncRes.ok) {
      return {
        connectionId: syncRes.connectionId,
        ok: true,
        accounts: syncRes.accounts,
        added: syncRes.added,
        modified: syncRes.modified,
        removed: syncRes.removed,
        ...(syncRes.liabilities ? { liabilities: { status: syncRes.liabilities.status ?? null } } : {}),
        ...(syncRes.investments?.status ? { investments: { status: syncRes.investments.status } } : {}),
      };
    }
    return {
      connectionId: syncRes.connectionId,
      ok: false,
      status: syncRes.status ?? 'error',
      errorCode: syncRes.errorCode ?? null,
      ...(syncRes.errorCode ? { help: explainPlaidError(syncRes.errorCode) } : {}),
    };
  }

  function describeRow(row) {
    if (!row) return null;
    const out = {
      status: row.status,
      kind: row.kind,
    };
    const connId = row.kind === 'update' ? row.connection_id : row.result_connection_id;
    if (connId != null) out.connectionId = connId;

    const saving = row.status === 'exchanging' || (row.status === 'pending' && Boolean(row.public_token));
    if (saving) out.saving = true;

    const syncSummary = lastSyncSummaryBySession.get(row.id);
    if (syncSummary) out.sync = syncSummary;

    if (row.last_exit_at && row.status === 'pending' && !saving) {
      out.lastExit = {
        at: row.last_exit_at,
        code: row.last_exit_code ?? null,
        help: row.last_exit_code
          ? explainPlaidError(row.last_exit_code)
          : {
              title: 'You left Plaid before finishing',
              action: 'Try again, or open Plaid in a new tab.',
            },
      };
    }

    if (row.status === 'failed') {
      out.code = row.error_code ?? 'PLAID_ERROR';
      out.help = explainPlaidError(row.error_code, { message: row.error_message });
    } else if (row.status === 'expired') {
      out.help = explainPlaidError('INVALID_LINK_TOKEN');
    }

    return out;
  }

  function getSessionStatus(id) {
    const row = getSessionRow(id);
    return describeRow(row);
  }

  function listRecentFailed() {
    if (retired) return [];
    const cutoffIso = new Date(now() - RECENT_FAILED_WINDOW_MS).toISOString();
    const rows = db
      .prepare(
        `SELECT id, finished_at, error_code, error_message
           FROM link_sessions
          WHERE environment = ?
            AND kind = 'new'
            AND status = 'failed'
            AND finished_at IS NOT NULL
            AND julianday(finished_at) >= julianday(?)
          ORDER BY julianday(finished_at) DESC`
      )
      .all(env, cutoffIso);
    return rows.map((r) => ({
      sessionId: r.id,
      finishedAt: r.finished_at,
      code: r.error_code ?? 'PLAID_ERROR',
      help: explainPlaidError(r.error_code, { message: r.error_message }),
    }));
  }

  function resolveCompletionBaseUrl(reqBaseUrl) {
    if (publicUrl) return String(publicUrl).replace(/\/+$/, '');
    if (reqBaseUrl) return String(reqBaseUrl).replace(/\/+$/, '');
    return null;
  }

  function pollIntervalForRow(row, nowMs) {
    const createdMs = parseTimeMs(row.created_at);
    if (Number.isFinite(createdMs) && nowMs - createdMs < FAST_POLL_WINDOW_MS) {
      return FAST_POLL_INTERVAL_MS;
    }
    return SLOW_POLL_INTERVAL_MS;
  }

  function listWatchableRows() {
    if (retired) return [];
    return db
      .prepare(
        `SELECT * FROM link_sessions
          WHERE environment = ?
            AND (status IN ('pending', 'exchanging') OR link_token IS NOT NULL)
          ORDER BY created_at ASC`
      )
      .all(env);
  }

  function scheduleNextPoll() {
    if (!autoPoll || retired || paused || plaid?.enabled === false) {
      clearPollTimer();
      return;
    }
    const rows = listWatchableRows();
    if (!rows.length) {
      clearPollTimer();
      return;
    }
    const nowMs = now();
    let earliestDue = Infinity;
    for (const row of rows) {
      const interval = pollIntervalForRow(row, nowMs);
      const last = lastPolledAtMs.get(row.id);
      const due = last == null ? nowMs + interval : last + interval;
      if (due < earliestDue) earliestDue = due;
    }
    if (!Number.isFinite(earliestDue)) {
      clearPollTimer();
      return;
    }
    if (pollTimer != null && pollTimerDueAt !== null && pollTimerDueAt <= earliestDue) {
      return;
    }
    clearPollTimer();
    pollTimerDueAt = earliestDue;
    const delay = Math.max(0, earliestDue - nowMs);
    pollTimer = setTimer(() => {
      pollTimer = null;
      pollTimerDueAt = null;
      if (retired || paused) return;
      tick()
        .catch((err) => logErr('poll tick failed', err))
        .finally(() => {
          if (!retired && !paused) scheduleNextPoll();
        })
        .catch((err) => logErr('schedule poll failed', err));
    }, delay);
  }

  function markRowFailedFromExchanging(row, { code, message, countAsLost = false, clearLinkToken = false }) {
    const isoNow = new Date(now()).toISOString();
    const res = db
      .prepare(
        `UPDATE link_sessions
            SET status = 'failed',
                hosted_url = NULL,
                public_token = NULL,
                link_token = CASE WHEN ? THEN NULL ELSE link_token END,
                error_code = ?,
                error_message = ?,
                finished_at = ?
          WHERE id = ? AND status = 'exchanging'`
      )
      .run(clearLinkToken ? 1 : 0, code, message, isoNow, row.id);
    if (res.changes === 1 && countAsLost && row.environment === 'production') {
      try {
        onProductionResultLost?.();
      } catch (err) {
        logErr('counter bump failed', err);
      }
    }
    return res.changes === 1;
  }

  function markPendingWithTokenLost(row) {
    const isoNow = new Date(now()).toISOString();
    const res = db
      .prepare(
        `UPDATE link_sessions
            SET status = 'failed',
                hosted_url = NULL,
                public_token = NULL,
                link_token = NULL,
                error_code = 'LINK_NOT_SAVED',
                error_message = ?,
                finished_at = ?
          WHERE id = ? AND status = 'pending' AND public_token IS NOT NULL`
      )
      .run(explainPlaidError('LINK_NOT_SAVED').action, isoNow, row.id);
    if (res.changes === 1 && row.environment === 'production') {
      try {
        onProductionResultLost?.();
      } catch (err) {
        logErr('counter bump failed', err);
      }
    }
    return res.changes === 1;
  }

  /**
   * Executes steps 2-6 of "Saving a link" (H2) for a row that has already been
   * atomically transitioned to `status = 'exchanging'`.
   */
  function runExchangeForRow(rowId, publicToken) {
    const p = (async () => {
      try {
        if (retired) return;
        const row = db.prepare('SELECT * FROM link_sessions WHERE id = ?').get(rowId);
        if (!row || row.status !== 'exchanging') return;

        let exchanged;
        try {
          exchanged = await plaid.exchangePublicToken(publicToken);
        } catch (err) {
          if (retired) return;
          const expMs = parseTimeMs(row.expires_at);
          const pastWindow = Number.isFinite(expMs) && now() >= expMs + LATE_SAVE_WINDOW_MS;

          if (err instanceof PlaidApiError && err.code === 'INVALID_PUBLIC_TOKEN') {
            markRowFailedFromExchanging(row, {
              code: 'LINK_NOT_SAVED',
              message: explainPlaidError('LINK_NOT_SAVED').action,
              countAsLost: true,
            });
            return;
          }

          if (isRetryableExchangeError(err)) {
            if (pastWindow) {
              markRowFailedFromExchanging(row, {
                code: 'LINK_NOT_SAVED',
                message: explainPlaidError('LINK_NOT_SAVED').action,
                countAsLost: true,
                clearLinkToken: true,
              });
            } else {
              // Step 4: keep attempt_id and public_token and return to pending.
              db.prepare(
                `UPDATE link_sessions
                    SET status = 'pending'
                  WHERE id = ? AND status = 'exchanging'`
              ).run(row.id);
            }
            return;
          }

          // Step 6: terminal exchange error from Plaid.
          if (err instanceof PlaidApiError && err.code === 'TRIAL_CONNECTION_LIMIT') {
            try {
              onTrialLimitReached?.();
            } catch (e) {
              logErr('trial limit callback failed', e);
            }
          }
          const errCode = err instanceof PlaidApiError ? err.code : 'PLAID_ERROR';
          const help = explainPlaidError(errCode, { message: err?.message, type: err?.type });
          markRowFailedFromExchanging(row, {
            code: errCode,
            message: help.action,
            countAsLost: errCode !== 'TRIAL_CONNECTION_LIMIT',
          });
          return;
        }

        if (retired) {
          logErr('exchange finished after stop', new Error('retired'));
          return;
        }

        // Step 3: write the connection row and mark the session `linked` in ONE
        // database transaction (H2 step 3 & H5).
        const saveTransaction = db.transaction(() => {
          const cur = db.prepare('SELECT status FROM link_sessions WHERE id = ?').get(row.id);
          if (!cur || cur.status !== 'exchanging') return null;

          const existed = Boolean(
            db.prepare(`SELECT 1 FROM connections WHERE provider = 'plaid' AND provider_item_id = ?`).get(exchanged.itemId)
          );
          const connRow = db
            .prepare(
              `INSERT INTO connections (provider, environment, provider_item_id, access_token, plaid_client)
               VALUES ('plaid', ?, ?, ?, ?)
               ON CONFLICT (provider, provider_item_id) DO UPDATE SET
                 access_token = excluded.access_token,
                 status = 'active',
                 plaid_client = COALESCE(excluded.plaid_client, connections.plaid_client)
               RETURNING id`
            )
            .get(row.environment, exchanged.itemId, exchanged.accessToken, clientFingerprint ?? null);

          const updated = db
            .prepare(
              `UPDATE link_sessions
                  SET status = 'linked',
                      result_connection_id = ?,
                      hosted_url = NULL,
                      public_token = NULL,
                      error_code = NULL,
                      error_message = NULL,
                      finished_at = ?
                WHERE id = ? AND status = 'exchanging'`
            )
            .run(connRow.id, new Date(now()).toISOString(), row.id);

          if (updated.changes !== 1) {
            throw new Error('Link session left exchanging state unexpectedly.');
          }
          return { connectionId: connRow.id, isNew: !existed };
        });

        let saved;
        try {
          saved = saveTransaction();
        } catch (err) {
          logErr('save transaction failed', err);
          if (!retired) {
            try {
              markRowFailedFromExchanging(row, {
                code: 'LINK_NOT_SAVED',
                message: explainPlaidError('LINK_NOT_SAVED').action,
                countAsLost: true,
              });
            } catch (markErr) {
              logErr('mark failed after save error', markErr);
            }
          }
          return;
        }
        if (!saved) return;

        if (row.environment === 'production') {
          try {
            onProductionConnectionStored?.({ id: saved.connectionId, isNew: saved.isNew });
          } catch (err) {
            logErr('production counter callback failed', err);
          }
        }

        if (retired || stoppingForShutdown) return;

        // Fill institution name and run initial sync. A sync failure never undoes the link (H2 step 3).
        const postSync = (async () => {
          try {
            await fillInstitutionInfo(db, plaid, saved.connectionId, exchanged.accessToken);
          } catch {
            // Ignored per H5.
          }
          if (retired) return;
          try {
            const syncRes = await syncConnection(db, plaid, saved.connectionId, { now: new Date(now()) });
            lastSyncSummaryBySession.set(row.id, sanitizeSyncResult(syncRes));
          } catch (err) {
            logErr('post-link sync failed', err);
          }
          if (!retired) {
            try {
              afterLink(saved.connectionId);
            } catch (err) {
              logErr('afterLink failed', err);
            }
          }
        })();
        await trackSync(postSync);
      } catch (err) {
        logErr('exchange failed', err);
      }
    })();

    inFlightExchanges.add(p);
    p.finally(() => {
      inFlightExchanges.delete(p);
    }).catch(() => {});
    return p;
  }

  /**
   * Retries a row that is `pending` and already holds a `public_token` (step 4).
   */
  async function retryPendingExchange(row) {
    if (retired || !row || row.kind !== 'new' || row.status !== 'pending' || !row.public_token) return;
    const expMs = parseTimeMs(row.expires_at);
    if (Number.isFinite(expMs) && now() >= expMs + LATE_SAVE_WINDOW_MS) {
      markPendingWithTokenLost(row);
      return;
    }
    if (paused) return;
    const claimed = db
      .prepare(
        `UPDATE link_sessions
            SET status = 'exchanging'
          WHERE id = ? AND status = 'pending' AND public_token IS NOT NULL`
      )
      .run(row.id);
    if (claimed.changes === 1) {
      await runExchangeForRow(row.id, row.public_token);
    }
  }

  /**
   * Decides which row saves `{ attemptId, publicToken }` (H2 "One address,
   * several results") and runs the exchange on it. Returns the winning row id.
   */
  async function claimAndSaveResult(sessionId, { attemptId, publicToken, fromPage = false }) {
    if (retired || !attemptId || !publicToken) return null;

    // Loop handles the rare race where step 2's guarded update loses to another
    // caller: re-evaluating from step 1 routes the result to step 1 or step 3.
    for (let pass = 0; pass < 3; pass += 1) {
      const session = getSessionRow(sessionId);
      if (!session || session.kind !== 'new') return null;

      // 1. Existing row already owns this attempt id.
      const existing = db
        .prepare(
          `SELECT * FROM link_sessions
            WHERE (id = ? AND attempt_id = ?)
               OR (origin_id = ? AND attempt_id = ?)
            LIMIT 1`
        )
        .get(session.id, attemptId, session.id, attemptId);
      if (existing) {
        if (existing.status === 'pending' && existing.public_token) {
          await retryPendingExchange(existing);
        }
        return existing.id;
      }

      // 2. Session has no attempt yet and is eligible to claim it.
      if (session.attempt_id === null) {
        const eligibleFromPoller = !fromPage && session.status === 'pending';
        const eligibleFromPage =
          fromPage &&
          (session.status === 'pending' ||
            session.status === 'expired' ||
            (session.status === 'failed' && session.error_code === 'OUTCOME_UNKNOWN'));

        if (eligibleFromPoller || eligibleFromPage) {
          if (paused) return session.id;
          const claimSql = fromPage
            ? `UPDATE link_sessions
                  SET status = 'exchanging',
                      attempt_id = ?,
                      public_token = ?,
                      error_code = NULL,
                      error_message = NULL,
                      finished_at = NULL
                WHERE id = ?
                  AND attempt_id IS NULL
                  AND (status = 'pending' OR status = 'expired' OR (status = 'failed' AND error_code = 'OUTCOME_UNKNOWN'))`
            : `UPDATE link_sessions
                  SET status = 'exchanging',
                      attempt_id = ?,
                      public_token = ?
                WHERE id = ?
                  AND attempt_id IS NULL
                  AND status = 'pending'`;
          const res = db.prepare(claimSql).run(attemptId, publicToken, session.id);
          if (res.changes === 1) {
            await runExchangeForRow(session.id, publicToken);
            return session.id;
          }
          // Someone else raced us on step 2: look again from step 1.
          continue;
        }
      }

      // 3. Further result: gets its own row with `origin_id = session.id`.
      const childId = generateSessionId();
      db.prepare(
        `INSERT INTO link_sessions
           (id, environment, kind, origin_id, attempt_id, link_token, hosted_url, public_token, status, created_at, expires_at)
         VALUES (?, ?, 'new', ?, ?, NULL, NULL, ?, 'pending', ?, ?)
         ON CONFLICT (origin_id, attempt_id) DO NOTHING`
      ).run(
        childId,
        session.environment,
        session.id,
        attemptId,
        publicToken,
        new Date(now()).toISOString(),
        session.expires_at
      );

      const child = db
        .prepare('SELECT * FROM link_sessions WHERE origin_id = ? AND attempt_id = ?')
        .get(session.id, attemptId);
      if (child) {
        if (child.status === 'pending' && child.public_token && !paused) {
          const claimed = db
            .prepare(
              `UPDATE link_sessions
                  SET status = 'exchanging'
                WHERE id = ? AND status = 'pending' AND public_token IS NOT NULL`
            )
            .run(child.id);
          if (claimed.changes === 1) {
            await runExchangeForRow(child.id, child.public_token);
          }
        }
        return child.id;
      }
    }
    return null;
  }

  /**
   * Runs `syncConnection` with `forceLiabilities: true` once for an update
   * session (H6). Never calls `exchangePublicToken`.
   */
  async function syncUpdateSession(row) {
    if (retired || !row || row.kind !== 'update' || row.connection_id == null) return null;
    const wanted = row.add_products.split(',');
    const syncRes = await trackSync(
      syncConnection(db, plaid, row.connection_id, { now: new Date(now()), forceLiabilities: true, turnOnInvestments: wanted.includes('investments') })
    );
    const sanitized = sanitizeSyncResult(syncRes);
    lastSyncSummaryBySession.set(row.id, sanitized);

    if (retired) return sanitized;

    const refused = ['liabilities', 'investments'].some((p) => wanted.includes(p) && syncRes[p]?.status === 'consent_required');
    const repaired = Boolean(syncRes.ok && !refused);
    if (repaired) {
      db.prepare(
        `UPDATE link_sessions
            SET status = 'repaired',
                result_connection_id = ?,
                link_token = NULL,
                hosted_url = NULL,
                public_token = NULL,
                finished_at = ?
          WHERE id = ? AND status = 'pending'`
      ).run(row.connection_id, new Date(now()).toISOString(), row.id);
    }
    return sanitized;
  }

  /**
   * Checks a single session against Plaid (or retries its saved public token).
   * Overlapping checks of the same session coalesce onto the same promise (H2).
   */
  function checkSession(sessionId) {
    if (retired || paused || plaid?.enabled === false) {
      return Promise.resolve(getSessionRow(sessionId));
    }
    const existing = inFlightChecks.get(sessionId);
    if (existing) return existing;

    const run = (async () => {
      const row = getSessionRow(sessionId);
      if (!row || retired) return null;

      // Further-result row (no link_token): only retry its kept public_token.
      if (!row.link_token) {
        if (row.status === 'pending' && row.public_token) {
          await retryPendingExchange(row);
        }
        return getSessionRow(sessionId);
      }

      // If this row already holds a public token awaiting retry, retry it first.
      if (row.status === 'pending' && row.public_token) {
        await retryPendingExchange(row);
      }

      const fresh = getSessionRow(sessionId);
      if (!fresh || retired || !fresh.link_token) return fresh;

      const nowMs = now();
      const expMs = parseTimeMs(fresh.expires_at);
      const isFinalWatchOnly = FINAL_STATUSES.has(fresh.status);

      // Update sessions are never watched after reaching a final status.
      if (isFinalWatchOnly && fresh.kind === 'update') {
        db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(fresh.id);
        return getSessionRow(sessionId);
      }

      // Call Plaid `/link/token/get`.
      let info;
      try {
        info = await plaid.getLinkSession(fresh.link_token);
      } catch (err) {
        logErr('getLinkSession failed', err);
        if (retired) return null;
        if (Number.isFinite(expMs) && now() >= expMs + LATE_SAVE_WINDOW_MS) {
          if (isFinalWatchOnly) {
            db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(fresh.id);
          } else {
            // Unanswered until 30 minutes past expires_at -> OUTCOME_UNKNOWN (count unchanged).
            db.prepare(
              `UPDATE link_sessions
                  SET status = 'failed',
                      hosted_url = NULL,
                      link_token = NULL,
                      error_code = 'OUTCOME_UNKNOWN',
                      error_message = ?,
                      finished_at = ?
                WHERE id = ? AND status = 'pending' AND attempt_id IS NULL AND public_token IS NULL`
            ).run(explainPlaidError('OUTCOME_UNKNOWN').action, new Date(now()).toISOString(), fresh.id);
          }
        }
        return getSessionRow(sessionId);
      }

      if (retired) return null;

      // --- Final `new` session whose address is still being watched (V5) ---
      if (isFinalWatchOnly) {
        for (const r of info.results) {
          if (r.attemptId && r.publicToken) {
            await claimAndSaveResult(fresh.id, { attemptId: r.attemptId, publicToken: r.publicToken, fromPage: false });
          }
        }
        if (!retired && Number.isFinite(expMs) && now() >= expMs + EXPIRY_GRACE_MS) {
          db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(fresh.id);
        }
        return getSessionRow(sessionId);
      }

      // --- In-flight `new` session ---
      if (fresh.kind === 'new') {
        if (info.results.length > 0) {
          for (const r of info.results) {
            if (r.attemptId && r.publicToken) {
              await claimAndSaveResult(fresh.id, { attemptId: r.attemptId, publicToken: r.publicToken, fromPage: false });
            }
          }
          if (!retired && Number.isFinite(expMs) && now() >= expMs + EXPIRY_GRACE_MS) {
            db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(fresh.id);
          }
          return getSessionRow(sessionId);
        }

        // No results yet: record newer exit if present, stay pending.
        if (info.lastExit) {
          const prevExitMs = parseTimeMs(fresh.last_exit_at);
          const nextExitMs = parseTimeMs(info.lastExit.at);
          if (!fresh.last_exit_at || (Number.isFinite(nextExitMs) && (!Number.isFinite(prevExitMs) || nextExitMs > prevExitMs))) {
            db.prepare(
              `UPDATE link_sessions
                  SET last_exit_code = ?, last_exit_at = ?
                WHERE id = ? AND status = 'pending' AND attempt_id IS NULL AND public_token IS NULL`
            ).run(info.lastExit.code ?? null, info.lastExit.at, fresh.id);
          }
        }

        // First answered check after expires_at + 1 min with no result -> expired.
        if (Number.isFinite(expMs) && now() >= expMs + EXPIRY_GRACE_MS) {
          db.prepare(
            `UPDATE link_sessions
                SET status = 'expired',
                    hosted_url = NULL,
                    link_token = NULL,
                    finished_at = ?
              WHERE id = ? AND status = 'pending' AND attempt_id IS NULL AND public_token IS NULL`
          ).run(new Date(now()).toISOString(), fresh.id);
        }
        return getSessionRow(sessionId);
      }

      // --- In-flight `update` session (H6) ---
      if (info.lastExit) {
        const prevExitMs = parseTimeMs(fresh.last_exit_at);
        const nextExitMs = parseTimeMs(info.lastExit.at);
        if (!fresh.last_exit_at || (Number.isFinite(nextExitMs) && (!Number.isFinite(prevExitMs) || nextExitMs > prevExitMs))) {
          db.prepare(
            `UPDATE link_sessions
                SET last_exit_code = ?, last_exit_at = ?
              WHERE id = ? AND status = 'pending'`
          ).run(info.lastExit.code ?? null, info.lastExit.at, fresh.id);
        }
      }

      if (info.lastFinishedAt && info.lastFinishedAt !== lastSyncedFinishBySession.get(fresh.id)) {
        lastSyncedFinishBySession.set(fresh.id, info.lastFinishedAt);
        await syncUpdateSession(fresh);
      }

      const afterUpdate = getSessionRow(sessionId);
      if (afterUpdate && afterUpdate.status === 'pending' && Number.isFinite(expMs) && now() >= expMs + EXPIRY_GRACE_MS) {
        db.prepare(
          `UPDATE link_sessions
              SET status = 'expired',
                  hosted_url = NULL,
                  link_token = NULL,
                  finished_at = ?
            WHERE id = ? AND status = 'pending'`
        ).run(new Date(now()).toISOString(), afterUpdate.id);
      }
      return getSessionRow(sessionId);
    })().finally(() => {
      inFlightChecks.delete(sessionId);
      if (!retired && !paused) {
        try {
          scheduleNextPoll();
        } catch (err) {
          logErr('schedule poll failed', err);
        }
      }
    });

    inFlightChecks.set(sessionId, run);
    return run;
  }

  /**
   * Drives one polling pass over every watchable session in the current
   * environment whose interval has elapsed (or all of them when `force: true`).
   * Exposed for deterministic testing with an injected clock (H2).
   */
  async function tick({ force = false } = {}) {
    if (retired || paused || plaid?.enabled === false) return;
    const rows = listWatchableRows();
    const nowMs = now();
    for (const row of rows) {
      if (retired || paused) break;
      const interval = pollIntervalForRow(row, nowMs);
      const last = lastPolledAtMs.get(row.id);
      if (!force && last != null && nowMs - last < interval) continue;
      lastPolledAtMs.set(row.id, now());
      await checkSession(row.id);
    }
    if (!retired && !paused) scheduleNextPoll();
  }

  /**
   * Startup and mode-entry reconciliation (H1 30-day pruning + both H2 tables).
   */
  async function onEnterMode() {
    if (retired) return;

    // Delete rows older than 30 days (H1).
    try {
      const retentionCutoff = new Date(now() - RETENTION_MS).toISOString();
      db.prepare('DELETE FROM link_sessions WHERE created_at < ?').run(retentionCutoff);
    } catch (err) {
      logErr('retention cleanup failed', err);
    }

    if (plaid?.enabled === false) {
      return;
    }

    // --- Table 1: non-final sessions (`pending` or `exchanging`) ---
    const nonFinal = db
      .prepare(
        `SELECT * FROM link_sessions
          WHERE environment = ? AND status IN ('pending', 'exchanging')
          ORDER BY created_at ASC`
      )
      .all(env);

    for (const rawRow of nonFinal) {
      if (retired) return;
      let row = rawRow;
      if (row.status === 'exchanging') {
        db.prepare(`UPDATE link_sessions SET status = 'pending' WHERE id = ? AND status = 'exchanging'`).run(row.id);
        row = getSessionRow(row.id);
        if (!row) continue;
      }

      const expMs = parseTimeMs(row.expires_at);
      const nowMs = now();

      if (row.public_token) {
        if (Number.isFinite(expMs) && nowMs < expMs + LATE_SAVE_WINDOW_MS) {
          await retryPendingExchange(row);
        } else {
          markPendingWithTokenLost(row);
        }
        continue;
      }

      // No public token:
      if (Number.isFinite(expMs) && nowMs < expMs + LATE_SAVE_WINDOW_MS) {
        // Watched as normal by the poller.
        continue;
      }

      if (Number.isFinite(expMs) && nowMs < expMs + PLAID_HISTORY_WINDOW_MS) {
        // One check with /link/token/get.
        if (!row.link_token) {
          db.prepare(
            `UPDATE link_sessions
                SET status = 'failed', hosted_url = NULL, error_code = 'OUTCOME_UNKNOWN', error_message = ?, finished_at = ?
              WHERE id = ? AND status = 'pending'`
          ).run(explainPlaidError('OUTCOME_UNKNOWN').action, new Date(now()).toISOString(), row.id);
          continue;
        }
        let info;
        try {
          info = await plaid.getLinkSession(row.link_token);
        } catch (err) {
          logErr('startup check failed', err);
          if (retired) return;
          db.prepare(
            `UPDATE link_sessions
                SET status = 'failed', hosted_url = NULL, link_token = NULL, error_code = 'OUTCOME_UNKNOWN', error_message = ?, finished_at = ?
              WHERE id = ? AND status = 'pending' AND attempt_id IS NULL AND public_token IS NULL`
          ).run(explainPlaidError('OUTCOME_UNKNOWN').action, new Date(now()).toISOString(), row.id);
          continue;
        }
        if (retired) return;
        if (row.kind === 'new') {
          if (info.results.length > 0) {
            for (const r of info.results) {
              if (r.attemptId && r.publicToken) {
                await claimAndSaveResult(row.id, { attemptId: r.attemptId, publicToken: r.publicToken, fromPage: false });
              }
            }
            if (!retired) {
              db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(row.id);
            }
          } else {
            db.prepare(
              `UPDATE link_sessions
                  SET status = 'expired', hosted_url = NULL, link_token = NULL, finished_at = ?
                WHERE id = ? AND status = 'pending' AND attempt_id IS NULL AND public_token IS NULL`
            ).run(new Date(now()).toISOString(), row.id);
          }
        } else {
          if (info.lastFinishedAt) {
            lastSyncedFinishBySession.set(row.id, info.lastFinishedAt);
            await syncUpdateSession(row);
          }
          const after = getSessionRow(row.id);
          if (after && after.status === 'pending') {
            db.prepare(
              `UPDATE link_sessions
                  SET status = 'expired', hosted_url = NULL, link_token = NULL, finished_at = ?
                WHERE id = ? AND status = 'pending'`
            ).run(new Date(now()).toISOString(), row.id);
          }
        }
        continue;
      }

      // expires_at more than six hours ago: OUTCOME_UNKNOWN without asking Plaid.
      db.prepare(
        `UPDATE link_sessions
            SET status = 'failed',
                hosted_url = NULL,
                link_token = NULL,
                error_code = 'OUTCOME_UNKNOWN',
                error_message = ?,
                finished_at = ?
          WHERE id = ? AND status = 'pending' AND attempt_id IS NULL AND public_token IS NULL`
      ).run(explainPlaidError('OUTCOME_UNKNOWN').action, new Date(now()).toISOString(), row.id);
    }

    // --- Table 2: final sessions that still hold a link_token ---
    const finalWithToken = db
      .prepare(
        `SELECT * FROM link_sessions
          WHERE environment = ?
            AND status IN ('linked', 'repaired', 'expired', 'failed')
            AND link_token IS NOT NULL
          ORDER BY created_at ASC`
      )
      .all(env);

    for (const row of finalWithToken) {
      if (retired) return;
      if (row.kind === 'update') {
        db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(row.id);
        continue;
      }
      const expMs = parseTimeMs(row.expires_at);
      const nowMs = now();

      if (Number.isFinite(expMs) && nowMs < expMs + EXPIRY_GRACE_MS) {
        // Watched as normal.
        continue;
      }

      if (Number.isFinite(expMs) && nowMs < expMs + PLAID_HISTORY_WINDOW_MS) {
        try {
          const info = await plaid.getLinkSession(row.link_token);
          if (retired) return;
          for (const r of info.results) {
            if (r.attemptId && r.publicToken) {
              await claimAndSaveResult(row.id, { attemptId: r.attemptId, publicToken: r.publicToken, fromPage: false });
            }
          }
        } catch (err) {
          logErr('startup final-watch check failed', err);
        }
        if (!retired) {
          db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(row.id);
        }
        continue;
      }

      // expires_at more than six hours ago: clear without asking Plaid.
      db.prepare('UPDATE link_sessions SET link_token = NULL WHERE id = ?').run(row.id);
    }

    if (!retired && !paused) scheduleNextPoll();
  }

  let createQueue = Promise.resolve();

  /**
   * Creates or reuses a link session (`POST /api/link/sessions`), serialized so
   * concurrent requests reuse the same session rather than creating duplicate tokens.
   */
  function createSession(args = {}) {
    const run = createQueue.then(
      () => doCreateSession(args),
      () => doCreateSession(args)
    );
    createQueue = run.catch(() => {});
    return run;
  }

  async function doCreateSession(args = {}) {
    if (retired) {
      return { statusCode: 503, retryOnCurrent: true, body: { error: 'Service is reloading; try again.' } };
    }
    if (paused) {
      await waitUntilResumed();
      if (retired) {
        return { statusCode: 503, retryOnCurrent: true, body: { error: 'Service is reloading; try again.' } };
      }
    }

    const work = runCreateSession(args);
    inFlightCreates.add(work);
    work.finally(() => {
      inFlightCreates.delete(work);
    }).catch(() => {});
    return work;
  }

  async function runCreateSession({ connectionId, addProducts, acknowledgedSlot, requestBaseUrl } = {}) {
    const isUpdate = connectionId !== undefined && connectionId !== null && connectionId !== '';
    let conn = null;
    let normalizedProducts = { ok: true, list: [], text: '' };

    if (isUpdate) {
      const numericId = Number(connectionId);
      if (!Number.isInteger(numericId) || numericId <= 0) {
        return { statusCode: 400, body: { error: 'connectionId must be a valid connection id.' } };
      }
      conn = getConnection(db, numericId);
      if (!conn || conn.environment !== env) {
        return { statusCode: 404, body: { error: 'Connection not found.' } };
      }
      normalizedProducts = normalizeAddProducts(addProducts);
      if (!normalizedProducts.ok) {
        return { statusCode: 400, body: { error: normalizedProducts.error } };
      }
    }

    // Step 1: check Plaid is enabled (real banks turned on for production, or sandbox enabled).
    if (plaid?.enabled === false) {
      throw new PlaidApiError(
        'PLAID_NOT_CONFIGURED',
        'Bank linking is not set up. Open Banks & sync and follow the steps (see docs/PLAID.md).',
        'CONFIGURATION'
      );
    }

    // Step 2: for a `new` Production session, acknowledgedSlot === true is required
    // EVEN when an existing session would be returned (Server API rule 2).
    if (!isUpdate && env === 'production' && acknowledgedSlot !== true) {
      return {
        statusCode: 409,
        body: {
          code: 'SLOT_ACK_REQUIRED',
          error: 'Confirm that you want to use a bank connection before opening Plaid.',
        },
      };
    }

    const nowMs = now();

    // Step 3: reuse qualifying in-flight session with >= 5 minutes left (H1).
    // Never returns a row made for a further result (`origin_id IS NULL AND link_token IS NOT NULL`).
    const reusable = isUpdate
      ? db
          .prepare(
            `SELECT * FROM link_sessions
              WHERE environment = ?
                AND kind = 'update'
                AND connection_id = ?
                AND add_products = ?
                AND origin_id IS NULL
                AND link_token IS NOT NULL
                AND hosted_url IS NOT NULL
                AND status = 'pending'
              ORDER BY created_at DESC
              LIMIT 1`
          )
          .get(env, conn.id, normalizedProducts.text)
      : db
          .prepare(
            `SELECT * FROM link_sessions
              WHERE environment = ?
                AND kind = 'new'
                AND origin_id IS NULL
                AND link_token IS NOT NULL
                AND hosted_url IS NOT NULL
                AND attempt_id IS NULL
                AND public_token IS NULL
                AND status = 'pending'
              ORDER BY created_at DESC
              LIMIT 1`
          )
          .get(env);

    if (reusable) {
      const expMs = parseTimeMs(reusable.expires_at);
      if (Number.isFinite(expMs) && expMs - nowMs >= REUSE_MIN_REMAINING_MS) {
        if (reusable.cancel_requested) {
          db.prepare('UPDATE link_sessions SET cancel_requested = 0 WHERE id = ?').run(reusable.id);
        }
        return {
          statusCode: 200,
          body: {
            sessionId: reusable.id,
            expiresAt: reusable.expires_at,
            linkToken: reusable.link_token,
            url: reusable.hosted_url,
          },
        };
      }
    }

    // Step 4: for a `new` Production session, check used + pending < limit.
    if (!isUpdate && env === 'production' && connectionLimit > 0) {
      const used = getUsedConnections();
      const pending = countPendingNewProductionSessions(db);
      if (used + pending >= connectionLimit) {
        if (used >= connectionLimit) {
          return {
            statusCode: 409,
            body: {
              error: `All ${connectionLimit} Plaid connections on your plan are used. See docs/PLAID.md for options.`,
              code: 'CONNECTION_LIMIT',
              help: explainPlaidError('TRIAL_CONNECTION_LIMIT'),
            },
          };
        }
        const untilMs = latestPendingProductionDeadlineMs(db) ?? nowMs + SESSION_LIFETIME_SECONDS * 1000 + EXPIRY_GRACE_MS;
        return {
          statusCode: 409,
          body: {
            error: formatLinkInProgressMessage(untilMs),
            code: 'LINK_IN_PROGRESS',
            until: new Date(untilMs).toISOString(),
          },
        };
      }
    }

    const sessionId = generateSessionId();
    const baseUrl = resolveCompletionBaseUrl(requestBaseUrl);
    const hosted = {
      lifetimeSeconds: SESSION_LIFETIME_SECONDS,
      ...(baseUrl ? { completionRedirectUri: `${baseUrl}/link-done.html?s=${encodeURIComponent(sessionId)}` } : {}),
    };

    // Call Plaid createLinkToken with retries for:
    // - H7: redirect_uri rejected (INVALID_FIELD) -> retry once without redirect_uri
    // - PR-06: liabilities-only INVALID_PRODUCT on new link -> retry once without liabilities
    let omitRedirectUri = false;
    let includeLiabilities = true;
    let redirectUriRejected = false;
    let tokenResult;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (retired) {
        return { statusCode: 503, body: { error: 'Service is reloading; try again.' } };
      }
      try {
        tokenResult = await plaid.createLinkToken(
          isUpdate
            ? {
                accessToken: conn.access_token,
                ...(normalizedProducts.list.length ? { addProducts: normalizedProducts.list } : {}),
                hosted,
                ...(omitRedirectUri ? { omitRedirectUri: true } : {}),
              }
            : {
                includeLiabilities,
                hosted,
                ...(omitRedirectUri ? { omitRedirectUri: true } : {}),
              }
        );
        if (!isUpdate && includeLiabilities) {
          onLiabilitiesProductStatus?.(env, 'ok');
        }
        break;
      } catch (err) {
        if (
          err instanceof PlaidApiError &&
          err.code === 'INVALID_FIELD' &&
          !omitRedirectUri &&
          hasRedirectUri &&
          (!err.message || /redirect/i.test(err.message))
        ) {
          omitRedirectUri = true;
          redirectUriRejected = true;
          try {
            onRedirectUriRejected?.();
          } catch (cbErr) {
            logErr('redirect rejection callback failed', cbErr);
          }
          continue;
        }
        if (!isUpdate && includeLiabilities && err instanceof PlaidApiError && err.code === 'INVALID_PRODUCT') {
          const missing = parseInvalidProducts(err.message);
          if (missing.length === 1 && missing[0] === 'liabilities') {
            includeLiabilities = false;
            onLiabilitiesProductStatus?.(env, 'missing');
            continue;
          }
        }
        if (!isUpdate && env === 'production' && err instanceof PlaidApiError && err.code === 'TRIAL_CONNECTION_LIMIT') {
          try {
            onTrialLimitReached?.();
          } catch (cbErr) {
            logErr('trial limit callback failed', cbErr);
          }
        }
        throw err;
      }
    }

    if (retired) {
      return { statusCode: 503, body: { error: 'Service is reloading; try again.' } };
    }

    const createdAtIso = new Date(now()).toISOString();
    const expiresAtIso = new Date(now() + SESSION_LIFETIME_SECONDS * 1000).toISOString();

    db.prepare(
      `INSERT INTO link_sessions
         (id, environment, kind, connection_id, add_products, link_token, hosted_url, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
    ).run(
      sessionId,
      env,
      isUpdate ? 'update' : 'new',
      isUpdate ? conn.id : null,
      isUpdate ? normalizedProducts.text : '',
      tokenResult.linkToken,
      tokenResult.hostedLinkUrl ?? null,
      createdAtIso,
      expiresAtIso
    );

    if (!paused && !retired) scheduleNextPoll();

    return {
      statusCode: 200,
      body: {
        sessionId,
        expiresAt: expiresAtIso,
        linkToken: tokenResult.linkToken,
        url: tokenResult.hostedLinkUrl ?? null,
        ...(redirectUriRejected ? { redirectUriRejected: true } : {}),
      },
    };
  }

  /**
   * Triggers an immediate Plaid check for `:id`, throttled to at most once
   * every 2 seconds per session (`POST /api/link/sessions/:id/check`).
   */
  async function manualCheckSession(sessionId) {
    const row = getSessionRow(sessionId);
    if (!row) return { statusCode: 404, body: { error: 'Link session not found.' } };

    const nowMs = now();
    const lastManual = lastManualCheckAtMs.get(sessionId);
    if (lastManual == null || nowMs - lastManual >= MANUAL_CHECK_MIN_INTERVAL_MS) {
      lastManualCheckAtMs.set(sessionId, nowMs);
      lastPolledAtMs.set(sessionId, nowMs);
      await checkSession(sessionId);
    }

    const updated = getSessionRow(sessionId);
    if (!updated) return { statusCode: 404, body: { error: 'Link session not found.' } };
    return { statusCode: 200, body: describeRow(updated) };
  }

  /**
   * Handles the browser's own completion report (`POST /api/link/sessions/:id/complete`).
   */
  async function completeSession(sessionId, { publicToken, attemptId } = {}) {
    if (paused) {
      await waitUntilResumed();
    }
    if (retired) {
      return { statusCode: 503, body: { error: 'Service is reloading; try again.' } };
    }

    const row = getSessionRow(sessionId);
    if (!row) return { statusCode: 404, body: { error: 'Link session not found.' } };

    if (row.kind === 'update') {
      if (row.status === 'pending') {
        await syncUpdateSession(row);
      }
      const updated = getSessionRow(sessionId);
      return { statusCode: 200, body: describeRow(updated) };
    }

    // `new` session: BOTH publicToken and attemptId are required (Server API).
    if (
      typeof publicToken !== 'string' ||
      !publicToken.trim() ||
      typeof attemptId !== 'string' ||
      !attemptId.trim()
    ) {
      return { statusCode: 400, body: { error: 'publicToken and attemptId are required.' } };
    }

    // Accepted until 30 minutes after expires_at, whatever the session's status (H2).
    const expMs = parseTimeMs(row.expires_at);
    if (!Number.isFinite(expMs) || now() > expMs + LATE_SAVE_WINDOW_MS) {
      return {
        statusCode: 410,
        body: {
          code: 'SESSION_EXPIRED',
          error: 'This link session has expired and can no longer be completed.',
        },
      };
    }

    const savingId = await claimAndSaveResult(row.id, {
      attemptId: attemptId.trim(),
      publicToken: publicToken.trim(),
      fromPage: true,
    });
    if (!savingId) {
      return { statusCode: 404, body: { error: 'Link session not found.' } };
    }
    const savingRow = getSessionRow(savingId);
    if (!savingRow) {
      return { statusCode: 404, body: { error: 'Link session not found.' } };
    }
    return {
      statusCode: 200,
      body: {
        ...describeRow(savingRow),
        ...(savingRow.id !== row.id ? { sessionId: savingRow.id } : {}),
      },
    };
  }

  /**
   * Marks `cancel_requested = 1` without abandoning the session or stopping
   * the poller (`POST /api/link/sessions/:id/cancel`, H2).
   */
  function cancelSession(sessionId) {
    const row = getSessionRow(sessionId);
    if (!row) return { statusCode: 404, body: { error: 'Link session not found.' } };
    db.prepare('UPDATE link_sessions SET cancel_requested = 1 WHERE id = ?').run(row.id);
    const updated = getSessionRow(sessionId);
    return { statusCode: 200, body: { ok: true, ...describeRow(updated) } };
  }

  function pauseLinkWork({ forStop = false } = {}) {
    paused = true;
    if (forStop) stoppingForShutdown = true;
    clearPollTimer();
  }

  function resumeLinkWork() {
    paused = false;
    stoppingForShutdown = false;
    const waiters = resumeWaiters;
    resumeWaiters = [];
    for (const resolve of waiters) resolve();
    if (!retired) scheduleNextPoll();
  }

  function waitUntilResumed() {
    if (!paused || retired) return Promise.resolve();
    return new Promise((resolve) => {
      resumeWaiters.push(resolve);
    });
  }

  async function waitForPromiseSet(getPromises, maxWaitMs = Infinity) {
    const deadline = Number.isFinite(maxWaitMs) ? Date.now() + maxWaitMs : Infinity;
    while (true) {
      const list = getPromises();
      if (list.length === 0) break;
      const pending = Promise.allSettled(list);
      if (!Number.isFinite(deadline)) {
        await pending;
      } else {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        let timer;
        try {
          await Promise.race([
            pending,
            new Promise((resolve) => {
              timer = setTimeout(resolve, remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    }
  }

  function waitForInFlightExchange(maxWaitMs = Infinity) {
    return waitForPromiseSet(
      () => [...inFlightExchanges, ...inFlightCreates, ...inFlightChecks.values()],
      maxWaitMs
    );
  }

  function waitForOnlyExchanges(maxWaitMs = Infinity) {
    return waitForPromiseSet(() => [...inFlightExchanges], maxWaitMs);
  }

  function hasInFlightExchange() {
    return inFlightExchanges.size > 0;
  }

  function hasActiveWork() {
    return inFlightExchanges.size > 0 || inFlightCreates.size > 0 || inFlightChecks.size > 0;
  }

  function retire() {
    if (retired) return;
    retired = true;
    paused = false;
    stoppingForShutdown = false;
    clearPollTimer();
    const waiters = resumeWaiters;
    resumeWaiters = [];
    for (const resolve of waiters) resolve();
  }

  return {
    createSession,
    getSessionStatus,
    listRecentFailed,
    manualCheckSession,
    completeSession,
    cancelSession,
    checkSession,
    tick,
    onEnterMode,
    pauseLinkWork,
    resumeLinkWork,
    waitForInFlightExchange,
    waitForOnlyExchanges,
    hasInFlightExchange,
    hasActiveWork,
    retire,
    get isPaused() {
      return paused;
    },
    get isRetired() {
      return retired;
    },
  };
}

/**
 * Registers the optional `/api/link/sessions` Express route group (PR-08,
 * hosted-link.md Server API, architecture D12).
 *
 * Uses flat `app.get` / `app.post` handlers directly so route inspection and
 * D6 canary tests see every endpoint cleanly.
 */
export function createLinkSessionRoutes({ linkSessions, getCurrentLinkSessions } = {}) {
  return function registerLinkSessionRoutes(app) {
    const requestBaseUrlOf = (req) => {
      const host = req.headers.host;
      if (!host) return null;
      const proto = req.socket?.encrypted ? 'https' : 'http';
      return `${proto}://${host}`;
    };

    app.post('/api/link/sessions', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const { connectionId, addProducts, acknowledgedSlot } = req.body ?? {};
        const createArgs = {
          connectionId,
          addProducts,
          acknowledgedSlot,
          requestBaseUrl: requestBaseUrlOf(req),
        };
        let activeSvc = linkSessions;
        let result = await activeSvc.createSession(createArgs);
        for (let hops = 0; hops < 3 && result?.retryOnCurrent && getCurrentLinkSessions; hops += 1) {
          const nextSvc = getCurrentLinkSessions();
          if (!nextSvc || nextSvc === activeSvc || nextSvc.isRetired) break;
          activeSvc = nextSvc;
          result = await activeSvc.createSession(createArgs);
        }
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    });

    app.get('/api/link/sessions', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        res.json({ recent: linkSessions.listRecentFailed() });
      } catch (err) {
        next(err);
      }
    });

    app.get('/api/link/sessions/:id', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const status = linkSessions.getSessionStatus(req.params.id);
        if (!status) return res.status(404).json({ error: 'Link session not found.' });
        res.json(status);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/link/sessions/:id/check', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await linkSessions.manualCheckSession(req.params.id);
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/link/sessions/:id/complete', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const { publicToken, attemptId } = req.body ?? {};
        const result = await linkSessions.completeSession(req.params.id, { publicToken, attemptId });
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/link/sessions/:id/cancel', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = linkSessions.cancelSession(req.params.id);
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    });
  };
}

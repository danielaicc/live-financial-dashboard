/**
 * In-app password management service and optional Express route group
 * (Issue #6, PR-10; architecture.md D6, D8, D9, D12).
 *
 * Security boundary (D6):
 * - Never imports anything from `src/settings/` and never reads raw stored
 *   secrets or password hashes; `src/runtime.js` supplies narrow callbacks.
 * - Never returns or logs plain passwords, hashes, or salts.
 * - Registers flat `app.get` / `app.post` handlers only (D12) with
 *   `Cache-Control: no-store`.
 */

function visitorOf(req) {
  return String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '')
    .split(',')[0]
    .trim();
}

export function createPasswordService({
  getSnapshot,
  validatePassword,
  hashPassword,
  verifyCurrentPassword,
  savePasswordAndReload,
  isRemoteRequest,
  isRecentSignIn,
  tooManyFailures,
  recordFailure,
  reserveAttempt,
  issueFreshSession,
  now = () => Date.now(),
}) {
  function getStatus(req) {
    const snap = getSnapshot();
    const remote = Boolean(isRemoteRequest?.(req));
    const envManaged = snap.managedBy === 'environment';
    const hasPassword = Boolean(snap.hasPassword);
    return {
      managedBy: snap.managedBy,
      lockedReason: snap.lockedReason,
      hasPassword,
      changedAt: snap.changedAt ?? null,
      remote,
      canCreate: !envManaged && !hasPassword && !remote,
      canChange: !envManaged && hasPassword,
      needsCurrentPassword: !envManaged && hasPassword && remote,
      mcpApiTokenSet: Boolean(snap.mcpApiTokenSet),
    };
  }

  async function setPassword(req, res, body = {}) {
    const snap = getSnapshot();
    const remote = Boolean(isRemoteRequest?.(req));

    // D2 / I4: environment-managed APP_PASSWORD cannot be changed from the app.
    if (snap.managedBy === 'environment') {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'MANAGED_BY_ENVIRONMENT',
          error: snap.lockedReason || 'Your password is managed by the environment.',
        },
      };
    }

    const isCreate = !snap.hasPassword;

    // D8 / I6: creating a first password is refused from remote requests.
    if (isCreate && remote) {
      return {
        statusCode: 403,
        body: {
          ok: false,
          code: 'LOCAL_ONLY',
          error: 'A password can only be created from the computer running the dashboard.',
        },
      };
    }

    // D9 / I7: changing an existing password from another device requires a recent sign-in.
    if (!isCreate && remote && !isRecentSignIn(req)) {
      return {
        statusCode: 403,
        body: {
          ok: false,
          code: 'REAUTH_REQUIRED',
          error: 'Please enter your password again to continue.',
        },
      };
    }

    // D8: changing an existing password from another device requires the current
    // password and counts wrong tries against the shared sign-in rate limiter.
    // Reserve the slot BEFORE awaiting scrypt so concurrent guesses cannot bypass the limit.
    if (!isCreate && remote) {
      const who = visitorOf(req);
      const attempt = typeof reserveAttempt === 'function' ? reserveAttempt(who) : null;
      if (attempt ? !attempt.allowed : tooManyFailures(who)) {
        return {
          statusCode: 429,
          body: {
            ok: false,
            code: 'TOO_MANY_ATTEMPTS',
            error: 'Too many wrong tries. Wait 15 minutes and try again.',
          },
        };
      }
      const currentRaw = typeof body?.currentPassword === 'string' ? body.currentPassword.trim() : '';
      const validCurrent = currentRaw ? await verifyCurrentPassword(currentRaw) : false;
      if (!validCurrent) {
        if (!attempt) recordFailure(who);
        return {
          statusCode: 400,
          body: {
            ok: false,
            code: 'WRONG_CURRENT_PASSWORD',
            error: 'Current password is wrong. Try again.',
          },
        };
      }
      attempt?.release();
    }

    // Validate new password length (min 12 chars).
    const checked = validatePassword(body?.newPassword);
    if (!checked.ok) {
      return {
        statusCode: 400,
        body: {
          ok: false,
          code: 'INVALID_PASSWORD',
          error: checked.error,
        },
      };
    }

    const prevChangedAt = Number.isInteger(snap.changedAt) ? snap.changedAt : 0;
    const changedAt = Math.max(Math.floor(now() / 1000) + 1, prevChangedAt + 1);
    const record = await hashPassword(checked.value, { changedAt });

    try {
      await savePasswordAndReload(record);
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return {
          statusCode: 409,
          body: {
            ok: false,
            code: 'LINK_IN_PROGRESS',
            error: err.message,
            ...(err.until ? { until: err.until } : {}),
          },
        };
      }
      return {
        statusCode: 500,
        body: {
          ok: false,
          error: err?.rollbackFailed
            ? 'Could not save the new password, and restoring the previous settings also failed.'
            : 'Could not save the new password. Previous settings were restored.',
        },
      };
    }

    // D8: give the calling browser a fresh session stamped at `changedAt` so it
    // stays signed in while every other browser is immediately signed out.
    if (remote) {
      issueFreshSession?.(req, res, { createdAtEpoch: changedAt });
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        status: getStatus(req),
      },
    };
  }

  return { getStatus, setPassword };
}

/**
 * Registers the optional `/api/setup/password` route group (D12).
 * Flat `app.get` / `app.post` handlers only, always `Cache-Control: no-store`.
 */
export function createPasswordRoutes({ passwordService }) {
  return (app) => {
    app.get('/api/setup/password', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(passwordService.getStatus(req));
    });

    app.post('/api/setup/password', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await passwordService.setPassword(req, res, req.body ?? {});
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    });
  };
}

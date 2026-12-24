/**
 * Reusable canary test helper (architecture D6, acceptance invariant I1).
 * Plants unmistakable fake marker strings as secrets and verifies they never
 * appear in any response body, response header, public view, or console log.
 */
import assert from 'node:assert/strict';
import util from 'node:util';

export const CANARIES = Object.freeze({
  plaidSandboxSecret: 'CANARY_PLAID_SANDBOX_SECRET_9f8e7d6c',
  plaidProductionSecret: 'CANARY_PLAID_PROD_SECRET_5a4b3c2d',
  appPassword: 'CANARY_APP_PASSWORD_1x2y3z4w',
  passwordHash: 'CANARY_PASSWORD_HASH_7u8v9w0x',
  passwordSalt: 'CANARY_PASSWORD_SALT_4m5n6o7p',
  accessToken: 'CANARY_ACCESS_TOKEN_3q4r5s6t',
  exchangedAccessToken: 'CANARY_EXCHANGED_ACCESS_TOKEN_6h7j8k9l',
  publicToken: 'CANARY_PUBLIC_TOKEN_8b7c6d5e',
  linkToken: 'CANARY_LINK_TOKEN_2a3b4c5d',
  hostedLinkUrl: 'https://hosted.plaid.com/link/CANARY_HOSTED_LINK_URL_1z2x3c4v',
  itemId: 'CANARY_ITEM_ID_5t6y7u8i',
  rentcastApiKey: 'CANARY_RENTCAST_API_KEY_4v9b2n7m',
  githubUpdateToken: 'ghp_CANARY_UPDATES_TOKEN_88332211',
});

function isNodeTestChildFrame(streamName, chunk) {
  return (
    streamName === 'stdout' &&
    process.env.NODE_TEST_CONTEXT === 'child-v8' &&
    Buffer.isBuffer(chunk) &&
    chunk.length >= 6 &&
    chunk[0] === 0xff &&
    chunk[1] === 0x0f
  );
}

/**
 * Runs `fn` while capturing console.log/warn/error AND direct writes to
 * `process.stdout.write` / `process.stderr.write` as strings (D6).
 */
export async function captureLogs(fn) {
  const logs = [];
  const orig = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    stdoutWrite: process.stdout.write,
    stderrWrite: process.stderr.write,
  };

  const recordConsole =
    (level) =>
    (...args) => {
      logs.push(`[${level}] ${util.format(...args)}`);
    };
  const recordStream = (stream, streamName, origWrite) => (chunk, encoding, cb) => {
    if (!isNodeTestChildFrame(streamName, chunk)) {
      const enc = typeof encoding === 'string' ? encoding : 'utf8';
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(enc);
      logs.push(`[${streamName}] ${text}`);
    }
    return origWrite.call(stream, chunk, encoding, cb);
  };

  console.log = recordConsole('log');
  console.warn = recordConsole('warn');
  console.error = recordConsole('error');
  process.stdout.write = recordStream(process.stdout, 'stdout', orig.stdoutWrite);
  process.stderr.write = recordStream(process.stderr, 'stderr', orig.stderrWrite);
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
    process.stdout.write = orig.stdoutWrite;
    process.stderr.write = orig.stderrWrite;
  }
}

/** Asserts that none of the marker values appear inside `value` (string or JSON-serializable). */
export function assertNoCanaries(value, { markers = Object.values(CANARIES), label = 'output' } = {}) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  for (const marker of markers) {
    if (!marker) continue;
    assert.ok(!text.includes(marker), `Canary leaked in ${label}`);
  }
}

/**
 * Builds an Axios adapter for the real `createPlaidClient` that answers Plaid's
 * endpoints with HTTP 200 responses carrying canary markers for every value
 * that must stay on the server (link token, hosted URL, access token, item id).
 */
export function createSucceedingPlaidAdapter({
  linkToken = CANARIES.linkToken,
  hostedLinkUrl = CANARIES.hostedLinkUrl,
  accessToken = CANARIES.exchangedAccessToken,
  itemId = CANARIES.itemId,
} = {}) {
  return async (reqConfig) => {
    const url = String(reqConfig.url || '');
    let data;
    if (url.endsWith('/link/token/create')) {
      data = {
        link_token: linkToken,
        hosted_link_url: hostedLinkUrl,
        expiration: '2026-12-05T00:00:00Z',
        request_id: 'req-canary-link',
      };
    } else if (url.endsWith('/link/token/get')) {
      data = {
        link_token: linkToken,
        request_id: 'req-canary-link-get',
      };
    } else if (url.endsWith('/item/public_token/exchange')) {
      data = {
        access_token: accessToken,
        item_id: itemId,
        request_id: 'req-canary-exchange',
      };
    } else if (url.endsWith('/item/get')) {
      data = {
        item: {
          item_id: itemId,
          institution_id: 'ins_canary',
          institution_name: 'Canary Bank',
        },
        request_id: 'req-canary-item',
      };
    } else if (url.endsWith('/institutions/get_by_id')) {
      data = {
        institution: {
          institution_id: 'ins_canary',
          name: 'Canary Bank',
        },
        request_id: 'req-canary-inst',
      };
    } else if (url.endsWith('/accounts/get')) {
      data = {
        accounts: [
          {
            account_id: 'acc-canary-checking',
            name: 'Canary Checking',
            mask: '4321',
            type: 'depository',
            subtype: 'checking',
            balances: { current: 2500.5, available: 2400, limit: null, iso_currency_code: 'USD' },
          },
        ],
        request_id: 'req-canary-accounts',
      };
    } else if (url.endsWith('/liabilities/get')) {
      data = {
        liabilities: { credit: [] },
        request_id: 'req-canary-liabilities',
      };
    } else if (url.endsWith('/sandbox/public_token/create')) {
      data = {
        public_token: CANARIES.publicToken,
        request_id: 'req-canary-sb-pt',
      };
    } else if (url.endsWith('/item/remove')) {
      data = {
        request_id: 'req-canary-remove',
      };
    } else if (url.endsWith('/transactions/sync')) {
      data = {
        added: [],
        modified: [],
        removed: [],
        next_cursor: 'cur-canary-1',
        has_more: false,
        transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE',
        request_id: 'req-canary-sync',
      };
    } else {
      throw new Error(`Unexpected Plaid endpoint in canary adapter: ${url}`);
    }
    return { status: 200, statusText: 'OK', headers: {}, config: reqConfig, data };
  };
}

function walkStack(stack, out) {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const routePath of paths) {
        if (typeof routePath !== 'string') {
          throw new Error(`Canary cannot inspect non-string route path: ${String(routePath)}`);
        }
        for (const [method, enabled] of Object.entries(layer.route.methods)) {
          if (!enabled) continue;
          if (method === '_all') {
            throw new Error(`Canary cannot inspect wildcard route at ${routePath}; register explicit HTTP methods.`);
          }
          out.push({ method: method.toUpperCase(), path: routePath });
        }
      }
      continue;
    }

    if (layer.name === 'mounted_app') {
      throw new Error('Canary cannot inspect a mounted sub-application; mount routes on the main app or a root express.Router().');
    }

    if (!layer.slash) {
      throw new Error(
        `Canary cannot inspect path-mounted layer "${layer.name}"; register routes directly on app or mount an express.Router() at "/" with full route paths.`
      );
    }

    if (Array.isArray(layer.handle?.stack)) {
      walkStack(layer.handle.stack, out);
    }
  }
}

/**
 * Extracts every registered `{ method, path }` from an Express 5 app's router
 * stack (including root-mounted `express.Router()` stacks) and throws if any
 * path-mounted layer or sub-app cannot be enumerated (architecture D6).
 */
export function listRegisteredRoutes(app) {
  const stack = app.router?.stack || app._router?.stack || [];
  const out = [];
  walkStack(stack, out);
  return out;
}

/** Replaces `:param` segments in an Express path pattern with concrete values. */
export function materializePath(pattern, params = {}) {
  return pattern.replace(/:([A-Za-z0-9_]+)/g, (_, name) => encodeURIComponent(String(params[name] ?? '999999')));
}

/**
 * Exercises every registered route on `app` against `base` in three modes:
 *   1. signed out (when `cookie` is provided)
 *   2. signed in
 *   3. with a failing body / invalid query or param
 * Fails if any registered route is not covered, if `requireExpectedStatus` is
 * set and a route is missing its expected status or returns a different status,
 * or if any canary appears in any response body, response header, or captured
 * output (console, process.stdout, process.stderr).
 */
export async function runFullCanarySweep({
  app,
  base,
  cookie,
  markers = Object.values(CANARIES),
  routeCases = {},
  skipSignedOut = new Set(['GET /healthz', 'GET /api/session', 'POST /login', 'POST /logout']),
  requireExpectedStatus = false,
}) {
  const registered = listRegisteredRoutes(app);
  assert.ok(registered.length > 0, 'expected at least one registered route on app');
  const called = new Set();

  if (requireExpectedStatus) {
    for (const { method, path: pattern } of registered) {
      const key = `${method} ${pattern}`;
      const spec = routeCases[key];
      assert.ok(spec && Number.isInteger(spec.expectedStatus), `Canary success sweep requires an expectedStatus for ${key}`);
      if (spec.expectedStatus >= 300) {
        assert.ok(
          typeof spec.cannotSucceedReason === 'string' && spec.cannotSucceedReason.trim().length > 0,
          `Route ${key} with non-2xx expectedStatus (${spec.expectedStatus}) must declare cannotSucceedReason`
        );
      }
    }
  }

  const send = async (method, urlPath, { headers = {}, body, rawBody, label, allowInResponse = [] }) => {
    const reqHeaders = { ...headers };
    const init = { method, headers: reqHeaders, redirect: 'manual' };
    if (rawBody !== undefined) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      init.body = rawBody;
    } else if (body !== undefined) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + urlPath, init);
    const bodyText = await res.text();
    const headerPairs = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
    const bodyMarkers = allowInResponse.length ? markers.filter((m) => !allowInResponse.includes(m)) : markers;
    assertNoCanaries(bodyText, { markers: bodyMarkers, label: `${label} response body` });
    assertNoCanaries(headerPairs, { markers, label: `${label} response headers` });
    return { status: res.status, bodyText, headers: res.headers };
  };

  const { logs } = await captureLogs(async () => {
    for (const { method, path: pattern } of registered) {
      const key = `${method} ${pattern}`;
      const spec = routeCases[key] || {};
      const okPath = spec.path || materializePath(pattern, spec.params);
      const failPath =
        spec.failPath ||
        (method === 'GET'
          ? `${materializePath(pattern, spec.failParams || { id: 'not-a-number', key: 'Bad Key!' })}?from=not-a-date`
          : okPath);

      // 1. Signed out (on remote/password-protected port)
      if (cookie && !skipSignedOut.has(key)) {
        const res = await send(method, okPath, {
          body: method === 'POST' ? (spec.body ?? {}) : undefined,
          label: `signed-out ${key}`,
        });
        assert.equal(res.status, 401, `${key} should reject signed-out request with 401`);
      }

      // 2. Signed in (skip /logout until the end so cookie stays valid)
      if (key !== 'POST /logout') {
        const authHeaders = cookie ? { Cookie: cookie } : {};
        const res = await send(method, okPath, {
          headers: authHeaders,
          body: method === 'POST' ? (spec.body ?? {}) : undefined,
          label: `signed-in ${key}`,
          allowInResponse: spec.allowInResponse || [],
        });
        if (spec.expectedStatus !== undefined) {
          assert.equal(res.status, spec.expectedStatus, `${key} expected status ${spec.expectedStatus}, got ${res.status}: ${res.bodyText}`);
        } else {
          assert.ok(res.status >= 200 && res.status < 600, `${key} returned unexpected status ${res.status}`);
        }

        // 3. Failing body / invalid input
        if (method === 'POST') {
          const malformed = await send(method, okPath, {
            headers: authHeaders,
            rawBody: `{"secret":"${CANARIES.plaidProductionSecret}"`,
            label: `malformed-json ${key}`,
          });
          assert.equal(malformed.status, 400, `${key} should return 400 on malformed JSON`);

          const invalid = await send(method, okPath, {
            headers: authHeaders,
            body: spec.failBody ?? { __invalid: true, id: -1, amount: 'not-a-number', publicToken: 123 },
            label: `failing-body ${key}`,
            allowInResponse: spec.allowInFailResponse || [],
          });
          assert.ok(invalid.status >= 200 && invalid.status < 600);
        } else {
          const invalid = await send(method, failPath, {
            headers: authHeaders,
            label: `failing-query ${key}`,
          });
          assert.ok(invalid.status >= 200 && invalid.status < 600);
        }
      }

      called.add(key);
    }

    // Exercise POST /logout last (both failing body and normal sign-out).
    if (registered.some((r) => r.method === 'POST' && r.path === '/logout')) {
      const logoutSpec = routeCases['POST /logout'] || {};
      const authHeaders = cookie ? { Cookie: cookie } : {};
      const badLogout = await send('POST', '/logout', {
        headers: authHeaders,
        rawBody: `{"bad":"${CANARIES.appPassword}"`,
        label: 'malformed-json POST /logout',
      });
      assert.equal(badLogout.status, 400);
      const okLogout = await send('POST', '/logout', {
        headers: authHeaders,
        body: {},
        label: 'signed-in POST /logout',
      });
      assert.equal(okLogout.status, logoutSpec.expectedStatus ?? 200);
    }
  });

  // Fail if any registered route was not exercised.
  for (const { method, path: pattern } of registered) {
    const key = `${method} ${pattern}`;
    assert.ok(called.has(key), `Canary test missed registered route: ${key}`);
  }

  assertNoCanaries(logs.join('\n'), { markers, label: 'server logs' });
  return { routeCount: registered.length, logs };
}

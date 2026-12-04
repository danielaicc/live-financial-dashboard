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
  publicToken: 'CANARY_PUBLIC_TOKEN_8b7c6d5e',
  linkToken: 'CANARY_LINK_TOKEN_2a3b4c5d',
});

/** Runs `fn` while capturing all console.log / warn / error output as strings. */
export async function captureLogs(fn) {
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const record =
    (level) =>
    (...args) => {
      logs.push(`[${level}] ${util.format(...args)}`);
    };
  console.log = record('log');
  console.warn = record('warn');
  console.error = record('error');
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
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
 * Exercises a list of HTTP requests against `base` while capturing logs, and
 * asserts no canary marker appears in any response body, header or log line.
 */
export async function exerciseEndpoints(base, requests, { markers = Object.values(CANARIES), headers = {} } = {}) {
  const responses = [];
  const { logs } = await captureLogs(async () => {
    for (const req of requests) {
      const method = req.method || 'GET';
      const reqHeaders = { ...headers, ...(req.headers || {}) };
      const init = { method, headers: reqHeaders };
      if (req.rawBody !== undefined) {
        if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
        init.body = req.rawBody;
      } else if (req.body !== undefined) {
        if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
        init.body = JSON.stringify(req.body);
      }
      const res = await fetch(base + req.path, init);
      const bodyText = await res.text();
      const headerPairs = [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join('\n');
      assertNoCanaries(bodyText, { markers, label: `${method} ${req.path} response body` });
      assertNoCanaries(headerPairs, { markers, label: `${method} ${req.path} response headers` });
      responses.push({ status: res.status, bodyText, headers: res.headers });
    }
  });
  assertNoCanaries(logs.join('\n'), { markers, label: 'server logs' });
  return { responses, logs };
}

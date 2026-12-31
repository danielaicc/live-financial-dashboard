/**
 * Sign-in for the MCP server, so only you can reach your finances from AI
 * apps on other devices.
 *
 * It is a small OAuth 2.1 server (the standard MCP clients use, with PKCE
 * and dynamic client registration). When you add the connector in Claude,
 * ChatGPT or another app, a page from your own server opens and asks for your
 * password (APP_PASSWORD in .env). Enter it once, and that
 * app gets its own access that renews itself. Nothing else is needed.
 *
 * Optionally, MCP_API_TOKEN is a fixed token for tools that let you paste a
 * header instead (Claude Code, Cursor, scripts).
 *
 * Only SHA-256 hashes of codes and tokens are stored, in the same SQLite
 * file as the rest of the app (tables mcp_oauth_*).
 */
import crypto from 'node:crypto';
import express from 'express';
import { InvalidGrantError, InvalidTokenError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { accessWording } from './core.js';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 90; // 90 days, renewed on each use
const CODE_TTL_SECONDS = 5 * 60;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 200;
const MAX_FAILURES_PER_WINDOW = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const hashHex = (s) => sha256(s).toString('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const nowSeconds = () => Math.floor(Date.now() / 1000);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Constant-time comparison of two secrets of any length. */
export function secretsEqual(a, b) {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

export const hashTokenHex = (s) => hashHex(s);

export function ensureAuthTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
      client_id   TEXT PRIMARY KEY,
      info_json   TEXT NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
      code_hash      TEXT PRIMARY KEY,
      client_id      TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      redirect_uri   TEXT NOT NULL,
      scopes         TEXT NOT NULL DEFAULT '',
      resource       TEXT,
      expires_at     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
      token_hash  TEXT PRIMARY KEY,
      kind        TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      client_id   TEXT NOT NULL,
      scopes      TEXT NOT NULL DEFAULT '',
      resource    TEXT,
      expires_at  INTEGER NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS mcp_api_token_usage (
      token_id     TEXT PRIMARY KEY,
      last_used_at TEXT NOT NULL
    );`);
}

function hasTable(targetDb, name) {
  return Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function isAllowedOrigin(originHeader, hostHeader, publicHostnames) {
  let originUrl;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  const originHostname = originUrl.hostname.toLowerCase();
  if (publicHostnames?.has?.(originHostname)) return true;
  if (!hostHeader) return false;
  try {
    const expected = new URL(`${originUrl.protocol}//${hostHeader}`);
    return originUrl.host.toLowerCase() === expected.host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Deletes AI-app authorization codes (always, since they have no creation time)
 * and any access/refresh tokens created before `minCreatedAt` (whole Unix
 * seconds, architecture D8).
 */
export function purgeOlderMcpAuthRows(targetDb, minCreatedAt = null) {
  let deletedTokens = 0;
  let deletedCodes = 0;
  if (hasTable(targetDb, 'mcp_oauth_codes')) {
    deletedCodes = targetDb.prepare('DELETE FROM mcp_oauth_codes').run().changes;
  }
  if (Number.isInteger(minCreatedAt) && hasTable(targetDb, 'mcp_oauth_tokens')) {
    deletedTokens = targetDb
      .prepare("DELETE FROM mcp_oauth_tokens WHERE CAST(strftime('%s', created_at) AS INTEGER) < ?")
      .run(minCreatedAt).changes;
  }
  return { deletedTokens, deletedCodes };
}

/**
 * OAuth provider for the MCP SDK's auth router. `ownerPassphrase` or
 * `verifyPassword` checks what you type on the approval page; `apiToken` is
 * the optional fixed token. `passwordChangedAt` (whole Unix seconds) rejects
 * any access or refresh token created before the last in-app password change.
 */
export function createOAuthProvider({
  db,
  ownerPassphrase,
  verifyPassword,
  passwordChangedAt = null,
  getPasswordChangedAt,
  rateLimiter,
  now = () => Date.now(),
  apiToken,
  staticTokens = [],
  getStaticTokens,
  publicHostnames,
  approvePath = '/authorize/approve',
}) {
  if (!ownerPassphrase && !verifyPassword) throw new Error('APP_PASSWORD is required.');
  ensureAuthTables(db);
  const currentMinCreatedAt =
    typeof getPasswordChangedAt === 'function' ? () => getPasswordChangedAt() : () => passwordChangedAt;
  const currentStaticTokens =
    typeof getStaticTokens === 'function' ? () => getStaticTokens() : () => staticTokens;
  const currentNowSeconds = () => Math.floor(now() / 1000);
  const checkPassword = verifyPassword || ((candidate) => secretsEqual(candidate, ownerPassphrase));
  const pending = new Map();
  const failures = new Map(); // ip -> [timestamps]

  const cleanup = () => {
    const t = currentNowSeconds();
    db.prepare('DELETE FROM mcp_oauth_codes WHERE expires_at < ?').run(t);
    db.prepare('DELETE FROM mcp_oauth_tokens WHERE expires_at < ?').run(t);
    const minCreatedAt = currentMinCreatedAt();
    if (Number.isInteger(minCreatedAt)) {
      db.prepare("DELETE FROM mcp_oauth_tokens WHERE CAST(strftime('%s', created_at) AS INTEGER) < ?").run(minCreatedAt);
    }
    for (const [id, p] of pending) if (p.expiresAt < now()) pending.delete(id);
  };

  const issueTokens = (clientId, scopes, resource) => {
    cleanup();
    const access = randomToken();
    const refresh = randomToken();
    const nowTs = currentNowSeconds();
    const minCreatedAt = currentMinCreatedAt();
    const createdTs = Number.isInteger(minCreatedAt) ? Math.max(nowTs, minCreatedAt) : nowTs;
    const insert = db.prepare(
      "INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, scopes, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime(?, 'unixepoch'))"
    );
    const scopeText = (scopes ?? []).join(' ');
    insert.run(hashHex(access), 'access', clientId, scopeText, resource ?? null, createdTs + ACCESS_TOKEN_TTL_SECONDS, createdTs);
    insert.run(hashHex(refresh), 'refresh', clientId, scopeText, resource ?? null, createdTs + REFRESH_TOKEN_TTL_SECONDS, createdTs);
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh,
      ...(scopeText ? { scope: scopeText } : {}),
    };
  };

  let localAllFailures = [];
  let localNextId = 1;
  const MAX_FAILURES_TOTAL = 50;

  const reserveAttempt = (ip) => {
    if (rateLimiter) {
      if (typeof rateLimiter.reserveAttempt === 'function') return rateLimiter.reserveAttempt(ip);
      if (rateLimiter.tooMany(ip)) return { allowed: false, release() {} };
      rateLimiter.recordFailure(ip);
      return { allowed: true, release() {} };
    }
    const cutoff = now() - FAILURE_WINDOW_MS;
    localAllFailures = localAllFailures.filter((e) => e.ts > cutoff);
    const mine = (failures.get(ip) ?? []).filter((e) => e.ts > cutoff);
    if (mine.length) failures.set(ip, mine);
    else failures.delete(ip);
    if (mine.length >= MAX_FAILURES_PER_WINDOW || localAllFailures.length >= MAX_FAILURES_TOTAL) {
      return { allowed: false, release() {} };
    }
    const entry = { id: localNextId++, ts: now() };
    mine.push(entry);
    failures.set(ip, mine);
    localAllFailures.push(entry);
    let released = false;
    return {
      allowed: true,
      release() {
        if (released) return;
        released = true;
        const cur = failures.get(ip);
        if (cur) {
          const filtered = cur.filter((e) => e.id !== entry.id);
          if (filtered.length) failures.set(ip, filtered);
          else failures.delete(ip);
        }
        localAllFailures = localAllFailures.filter((e) => e.id !== entry.id);
      },
    };
  };

  const clientsStore = {
    getClient(clientId) {
      const row = db.prepare('SELECT info_json FROM mcp_oauth_clients WHERE client_id = ?').get(clientId);
      return row ? JSON.parse(row.info_json) : undefined;
    },
    registerClient(client) {
      const count = db.prepare('SELECT COUNT(*) FROM mcp_oauth_clients').pluck().get();
      if (count >= MAX_CLIENTS) throw new InvalidRequestError('Too many registered apps. Remove some with npm run mcp:revoke.');
      db.prepare('INSERT INTO mcp_oauth_clients (client_id, info_json) VALUES (?, ?)').run(client.client_id, JSON.stringify(client));
      return client;
    },
  };

  const provider = {
    clientsStore,

    /** Shows the approval page. The SDK has already checked client_id and redirect_uri. */
    async authorize(client, params, res) {
      cleanup();
      noFraming(res);
      const id = randomToken(24);
      pending.set(id, { clientId: client.client_id, params, expiresAt: now() + PENDING_TTL_MS });
      res.status(200).type('html').send(approvalPage({ id, client, params, approvePath, access: accessWording(db) }));
    },

    async challengeForAuthorizationCode(client, code) {
      const row = db
        .prepare('SELECT code_challenge FROM mcp_oauth_codes WHERE code_hash = ? AND client_id = ? AND expires_at >= ?')
        .get(hashHex(code), client.client_id, currentNowSeconds());
      if (!row) throw new InvalidGrantError('Invalid or expired authorization code.');
      return row.code_challenge;
    },

    async exchangeAuthorizationCode(client, code, _codeVerifier, redirectUri) {
      const hash = hashHex(code);
      const row = db.prepare('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?').get(hash);
      // Codes work once.
      db.prepare('DELETE FROM mcp_oauth_codes WHERE code_hash = ?').run(hash);
      if (!row || row.client_id !== client.client_id || row.expires_at < currentNowSeconds()) {
        throw new InvalidGrantError('Invalid or expired authorization code.');
      }
      if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri does not match.');
      return issueTokens(client.client_id, row.scopes ? row.scopes.split(' ') : [], row.resource);
    },

    async exchangeRefreshToken(client, refreshToken, scopes) {
      const hash = hashHex(refreshToken);
      const row = db
        .prepare(
          `SELECT *, CAST(strftime('%s', created_at) AS INTEGER) AS created_at_epoch
             FROM mcp_oauth_tokens WHERE token_hash = ? AND kind = 'refresh'`
        )
        .get(hash);
      const minCreatedAt = currentMinCreatedAt();
      const revokedByPasswordChange =
        Boolean(row && Number.isInteger(minCreatedAt) && row.created_at_epoch < minCreatedAt);
      if (!row || row.client_id !== client.client_id || row.expires_at < currentNowSeconds() || revokedByPasswordChange) {
        if (revokedByPasswordChange) {
          db.prepare('DELETE FROM mcp_oauth_tokens WHERE token_hash = ?').run(hash);
        }
        throw new InvalidGrantError('Invalid or expired refresh token.');
      }
      // Rotate: the old refresh token stops working.
      db.prepare('DELETE FROM mcp_oauth_tokens WHERE token_hash = ?').run(hash);
      const granted = row.scopes ? row.scopes.split(' ') : [];
      const narrowed = scopes?.length ? scopes.filter((s) => granted.includes(s)) : granted;
      return issueTokens(client.client_id, narrowed, row.resource);
    },

    async verifyAccessToken(token) {
      if (apiToken && secretsEqual(token, apiToken)) {
        return { token, clientId: 'api-token', scopes: [], expiresAt: currentNowSeconds() + 3600 };
      }
      const namedTokens = currentStaticTokens() ?? [];
      if (namedTokens.length > 0 && typeof token === 'string' && token.length > 0) {
        const candidateHash = hashHex(token);
        for (const t of namedTokens) {
          if (t?.hash && secretsEqual(candidateHash, t.hash)) {
            try {
              const iso = new Date(now()).toISOString();
              db.prepare(
                'INSERT INTO mcp_api_token_usage (token_id, last_used_at) VALUES (?, ?) ON CONFLICT(token_id) DO UPDATE SET last_used_at = excluded.last_used_at'
              ).run(t.id, iso);
            } catch {
              // Usage timestamp is informational only; never block read access on write failure.
            }
            return { token, clientId: `static:${t.id}`, scopes: [], expiresAt: currentNowSeconds() + 3600 };
          }
        }
      }
      const row = db
        .prepare(
          `SELECT *, CAST(strftime('%s', created_at) AS INTEGER) AS created_at_epoch
             FROM mcp_oauth_tokens WHERE token_hash = ? AND kind = 'access'`
        )
        .get(hashHex(token));
      const minCreatedAt = currentMinCreatedAt();
      if (
        !row ||
        row.expires_at < currentNowSeconds() ||
        (Number.isInteger(minCreatedAt) && row.created_at_epoch < minCreatedAt)
      ) {
        throw new InvalidTokenError('Invalid or expired access token.');
      }
      return {
        token,
        clientId: row.client_id,
        scopes: row.scopes ? row.scopes.split(' ') : [],
        expiresAt: row.expires_at,
        ...(row.resource ? { resource: new URL(row.resource) } : {}),
      };
    },

    async revokeToken(client, { token }) {
      db.prepare('DELETE FROM mcp_oauth_tokens WHERE token_hash = ? AND client_id = ?').run(hashHex(token), client.client_id);
    },
  };

  /** Handles the approval form: checks the passphrase, then sends the app back with a code. */
  const approveRouter = express.Router();
  approveRouter.post(approvePath, express.urlencoded({ extended: false, limit: '10kb' }), async (req, res, next) => {
    try {
      noFraming(res);
      const rawFetchSite = req.headers['sec-fetch-site'];
      const fetchSite = typeof rawFetchSite === 'string' ? rawFetchSite.trim().toLowerCase() : '';
      if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return res.status(403).type('html').send(messagePage('Cross-site request blocked.'));
      }
      const rawOrigin = req.headers.origin;
      const origin = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
      if (origin) {
        // Browsers send Origin: null on same-origin form POSTs when a proxy forces Referrer-Policy: no-referrer.
        // Only permit Origin: null when Fetch Metadata proves the navigation is same-origin.
        const okOrigin =
          origin.toLowerCase() === 'null'
            ? fetchSite === 'same-origin'
            : isAllowedOrigin(origin, req.headers.host || '', publicHostnames);
        if (!okOrigin) {
          return res.status(403).type('html').send(messagePage('Cross-site request blocked.'));
        }
      }
      const { request_id: id, passphrase, decision } = req.body ?? {};
      const p = typeof id === 'string' ? pending.get(id) : null;
      if (!p || p.expiresAt < now()) {
        return res.status(400).type('html').send(messagePage('This sign-in link has expired. Go back to your AI app and connect again.'));
      }
      const client = clientsStore.getClient(p.clientId);
      const back = new URL(p.params.redirectUri);
      if (p.params.state !== undefined) back.searchParams.set('state', p.params.state);

      if (decision === 'deny') {
        pending.delete(id);
        back.searchParams.set('error', 'access_denied');
        return res.redirect(302, back.href);
      }
      const ip = req.ip ?? 'unknown';
      const attempt = reserveAttempt(ip);
      if (!attempt.allowed) {
        return res.status(429).type('html').send(messagePage('Too many wrong passwords. Wait 15 minutes and try again.'));
      }
      const ok = await checkPassword(String(passphrase ?? '').trim());
      if (!ok) {
        return res.status(401).type('html').send(approvalPage({ id, client, params: p.params, approvePath, access: accessWording(db), error: 'Wrong password.' }));
      }
      attempt.release();

      if (!pending.delete(id)) {
        return res.status(400).type('html').send(messagePage('This sign-in link has expired. Go back to your AI app and connect again.'));
      }
      const code = randomToken();
      db.prepare(
        `INSERT INTO mcp_oauth_codes (code_hash, client_id, code_challenge, redirect_uri, scopes, resource, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        hashHex(code),
        p.clientId,
        p.params.codeChallenge,
        p.params.redirectUri,
        (p.params.scopes ?? []).join(' '),
        p.params.resource?.href ?? null,
        currentNowSeconds() + CODE_TTL_SECONDS
      );
      back.searchParams.set('code', code);
      res.redirect(302, back.href);
    } catch (err) {
      next(err);
    }
  });

  return { provider, approveRouter };
}

/** Lists apps that have signed in, and removes their access. Used by npm run mcp:revoke. */
export function listAuthorizedApps(db) {
  ensureAuthTables(db);
  return db
    .prepare(
      `SELECT c.client_id, c.info_json, c.created_at,
              (SELECT COUNT(*) FROM mcp_oauth_tokens t WHERE t.client_id = c.client_id AND t.expires_at >= ?) AS live_tokens
         FROM mcp_oauth_clients c ORDER BY c.created_at`
    )
    .all(nowSeconds())
    .map((r) => ({ clientId: r.client_id, name: JSON.parse(r.info_json).client_name ?? '(unnamed app)', createdAt: r.created_at, liveTokens: r.live_tokens }));
}

export function revokeClient(db, clientId) {
  ensureAuthTables(db);
  return db.transaction(() => {
    const tokens = db.prepare('DELETE FROM mcp_oauth_tokens WHERE client_id = ?').run(clientId).changes;
    const codes = db.prepare('DELETE FROM mcp_oauth_codes WHERE client_id = ?').run(clientId).changes;
    const clients = db.prepare('DELETE FROM mcp_oauth_clients WHERE client_id = ?').run(clientId).changes;
    return { tokens, codes, clients };
  })();
}

export function revokeAllAccess(db) {
  ensureAuthTables(db);
  return db.transaction(() => {
    const tokens = db.prepare('DELETE FROM mcp_oauth_tokens').run().changes;
    db.prepare('DELETE FROM mcp_oauth_codes').run();
    const clients = db.prepare('DELETE FROM mcp_oauth_clients').run().changes;
    return { tokens, clients };
  })();
}

export function listStaticTokenUsage(db) {
  ensureAuthTables(db);
  const map = new Map();
  for (const row of db.prepare('SELECT token_id, last_used_at FROM mcp_api_token_usage').all()) {
    map.set(row.token_id, row.last_used_at);
  }
  return map;
}

export function deleteStaticTokenUsage(db, tokenId) {
  ensureAuthTables(db);
  return db.prepare('DELETE FROM mcp_api_token_usage WHERE token_id = ?').run(tokenId).changes;
}

export function clearStaticTokenUsage(db) {
  ensureAuthTables(db);
  return db.prepare('DELETE FROM mcp_api_token_usage').run().changes;
}

function noFraming(res) {
  res.set('X-Frame-Options', 'DENY');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  // same-origin prevents browsers from sending Origin: null on the same-origin approval form POST
  // while still suppressing Referer on every cross-origin redirect back to AI apps.
  res.set('Referrer-Policy', 'same-origin');
  res.set('Cache-Control', 'no-store');
}

const PAGE_STYLE = `body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:#f4f4f2;color:#0b0b0b;margin:0;padding:16px}
main{max-width:420px;margin:40px auto;background:#fff;border:1px solid #e3e2de;border-radius:12px;padding:24px}
h1{font-size:18px;margin:0 0 8px}p{margin:8px 0;color:#52514e}input{width:100%;box-sizing:border-box;font:inherit;padding:10px;border:1px solid #c9c8c3;border-radius:8px;margin:8px 0}
.row{display:flex;gap:8px;margin-top:8px}button{font:inherit;padding:10px 14px;border-radius:8px;border:1px solid #c9c8c3;background:#fff;cursor:pointer;flex:1}
button.primary{background:#2a78d6;color:#fff;border-color:#2a78d6}.err{color:#c4312f}code{background:#f0efec;padding:1px 4px;border-radius:4px}
@media (prefers-color-scheme:dark){body{background:#121211;color:#f0efec}main{background:#1a1a19;border-color:#2e2e2c}p{color:#c3c2b7}input,button{background:#121211;color:#f0efec;border-color:#3a3a37}code{background:#2e2e2c}}`;

function approvalPage({ id, client, params, approvePath, access, error }) {
  const appName = client?.client_name || 'An app';
  let host = '';
  try {
    host = new URL(params.redirectUri).host;
  } catch {
    host = params.redirectUri;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Allow access to your finances?</title><style>${PAGE_STYLE}</style></head><body><main>
<h1>Allow access to your finances?</h1>
<p><strong>${esc(appName)}</strong> (returning to <code>${esc(host)}</code>) ${esc(access)}</p>
<p>Only continue if you just added this connector yourself.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="${esc(approvePath)}">
<input type="hidden" name="request_id" value="${esc(id)}">
<label for="p">Your dashboard password</label>
<input id="p" name="passphrase" type="password" autocomplete="current-password" autofocus>
<div class="row"><button name="decision" value="deny">Deny</button><button class="primary" name="decision" value="allow">Allow</button></div>
</form></main></body></html>`;
}

function messagePage(message) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow">
<title>Finance dashboard</title><style>${PAGE_STYLE}</style></head><body><main><p>${esc(message)}</p></main></body></html>`;
}

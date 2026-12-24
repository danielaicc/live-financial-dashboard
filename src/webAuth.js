/**
 * Password sign-in for the web app when it can be reached from other devices.
 *
 * The web app listens on up to two ports:
 *   - PORT (3000): when HOST is this computer only (the default), no sign-in.
 *     When HOST is wider (Docker, a home network, a server), sign-in is
 *     always required (`always`).
 *   - WEB_PUBLIC_PORT (3200): the one a tunnel or reverse proxy shares on the
 *     internet. Every page and API call here needs a signed-in session.
 * Which port a request arrived on decides whether sign-in is needed, so a
 * visitor cannot skip it by faking a header.
 *
 * The password is APP_PASSWORD in .env, the same one you use to connect AI
 * apps. A session lasts 30 days and is stored only as a SHA-256 hash (table
 * web_sessions). Wrong passwords are rate-limited.
 */
import crypto from 'node:crypto';
import { secretsEqual } from './mcp/auth.js';

// What the sign-in, Hosted Link return, and PWA shell/offline pages need before anyone is signed in.
const PUBLIC_FILES = [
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
  '/fonts/geist-latin.woff2',
];

export const SESSION_COOKIE = 'pfd_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
export const RECENT_SIGN_IN_SECONDS = 15 * 60;
const MAX_FAILURES_PER_WINDOW = 10;
const MAX_FAILURES_TOTAL = 50;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

const hashHex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

/**
 * Shared sign-in failure rate limiter (architecture D5). Owned by the runtime
 * so reloading settings never resets wrong-password counts.
 */
export function createLoginRateLimiter({ now = () => Date.now() } = {}) {
  const failures = new Map(); // visitor -> [{ id, ts }]
  let allFailures = [];
  let nextId = 1;

  function prune(who) {
    const cutoff = now() - FAILURE_WINDOW_MS;
    allFailures = allFailures.filter((e) => e.ts > cutoff);
    const mine = (failures.get(who) ?? []).filter((e) => e.ts > cutoff);
    if (mine.length) failures.set(who, mine);
    else failures.delete(who);
    return mine;
  }

  function tooMany(who) {
    const mine = prune(who);
    return mine.length >= MAX_FAILURES_PER_WINDOW || allFailures.length >= MAX_FAILURES_TOTAL;
  }

  function recordFailure(who) {
    const entry = { id: nextId++, ts: now() };
    const mine = failures.get(who) ?? [];
    mine.push(entry);
    failures.set(who, mine);
    allFailures.push(entry);
    return entry;
  }

  /**
   * Atomically checks the rate limit and reserves one failure slot BEFORE an
   * async password check (e.g. scrypt). Call `release()` only when the password
   * turns out to be valid so concurrent bursts cannot outrun the limiter.
   */
  function reserveAttempt(who) {
    if (tooMany(who)) {
      return { allowed: false, release() {} };
    }
    const entry = recordFailure(who);
    let released = false;
    return {
      allowed: true,
      release() {
        if (released) return;
        released = true;
        const mine = failures.get(who);
        if (mine) {
          const filtered = mine.filter((e) => e.id !== entry.id);
          if (filtered.length) failures.set(who, filtered);
          else failures.delete(who);
        }
        allFailures = allFailures.filter((e) => e.id !== entry.id);
      },
    };
  }

  return { tooMany, recordFailure, reserveAttempt };
}

function ensureSessionsTable(targetDb) {
  targetDb.exec(`CREATE TABLE IF NOT EXISTS web_sessions (
    token_hash  TEXT PRIMARY KEY,
    expires_at  INTEGER NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

function hasSessionsTable(targetDb) {
  return Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'web_sessions'").get());
}

/** Deletes web_sessions rows created before `minCreatedAt` (whole Unix seconds, D8). */
export function purgeOlderWebSessions(targetDb, minCreatedAt) {
  if (!Number.isInteger(minCreatedAt) || !hasSessionsTable(targetDb)) return 0;
  return targetDb
    .prepare("DELETE FROM web_sessions WHERE CAST(strftime('%s', created_at) AS INTEGER) < ?")
    .run(minCreatedAt).changes;
}

export function createWebLogin({
  db,
  getDb,
  password,
  verifyPassword,
  passwordChangedAt = null,
  getPasswordChangedAt,
  publicPort,
  always = false,
  now = () => Date.now(),
  rateLimiter,
}) {
  if (!password && !verifyPassword) throw new Error('A password is needed for sign-in (APP_PASSWORD).');
  ensureSessionsTable(db);
  const currentDb = typeof getDb === 'function' ? getDb : () => db;
  const currentMinCreatedAt =
    typeof getPasswordChangedAt === 'function' ? () => getPasswordChangedAt() : () => passwordChangedAt;
  const limiter = rateLimiter || createLoginRateLimiter({ now });
  const nowSeconds = () => Math.floor(now() / 1000);
  const checkPassword = verifyPassword || ((candidate) => secretsEqual(candidate, password));

  const remotePort = () => (typeof publicPort === 'function' ? publicPort() : publicPort);
  const isRemote = (req) => always || Boolean(req.isPublicListener) || req.socket.localPort === remotePort();
  // Browsers drop "Secure" cookies on plain http (e.g. a home-network address),
  // so only mark the cookie Secure when the visitor came in over https.
  const viaHttps = (req) =>
    Boolean(req.isPublicListener) ||
    req.socket.localPort === remotePort() ||
    req.socket.encrypted ||
    /https/i.test(String(req.headers['x-forwarded-proto'] || ''));
  const visitor = (req) =>
    String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  const getSession = (req) => {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token) return null;
    const activeDb = currentDb();
    if (!hasSessionsTable(activeDb)) return null;
    const row = activeDb
      .prepare("SELECT expires_at, CAST(strftime('%s', created_at) AS INTEGER) AS created_at_epoch FROM web_sessions WHERE token_hash = ?")
      .get(hashHex(token));
    if (!row || row.expires_at <= nowSeconds()) return null;
    const minCreatedAt = currentMinCreatedAt();
    if (Number.isInteger(minCreatedAt) && row.created_at_epoch < minCreatedAt) return null;
    return { expiresAt: row.expires_at, createdAtEpoch: row.created_at_epoch };
  };

  const validSession = (req) => Boolean(getSession(req));

  const cookie = (req, value, maxAge) =>
    `${SESSION_COOKIE}=${value}; Path=/; HttpOnly;${viaHttps(req) ? ' Secure;' : ''} SameSite=Lax; Max-Age=${maxAge}`;

  const issueSession = (req, res, { createdAtEpoch } = {}) => {
    const activeDb = currentDb();
    ensureSessionsTable(activeDb);
    const nowTs = nowSeconds();
    const minCreatedAt = currentMinCreatedAt();
    const ts = Number.isInteger(createdAtEpoch)
      ? createdAtEpoch
      : Number.isInteger(minCreatedAt)
        ? Math.max(nowTs, minCreatedAt)
        : nowTs;
    activeDb.prepare('DELETE FROM web_sessions WHERE expires_at < ?').run(nowTs);
    const token = crypto.randomBytes(32).toString('base64url');
    activeDb
      .prepare("INSERT INTO web_sessions (token_hash, expires_at, created_at) VALUES (?, ?, datetime(?, 'unixepoch'))")
      .run(hashHex(token), ts + SESSION_TTL_SECONDS, ts);
    res.setHeader('Set-Cookie', cookie(req, token, SESSION_TTL_SECONDS));
    return token;
  };

  /** Routes for /login, /logout and /api/session. Mount before `guard`. */
  function routes(app) {
    app.get('/api/session', (req, res) => {
      res.json({ remote: isRemote(req), signedIn: !isRemote(req) || validSession(req) });
    });

    app.post('/login', async (req, res, next) => {
      try {
        const who = visitor(req);
        const attempt = limiter.reserveAttempt(who);
        if (!attempt.allowed) {
          return res.status(429).json({ error: 'Too many wrong tries. Wait 15 minutes and try again.' });
        }
        const ok = await checkPassword(String(req.body?.password ?? '').trim());
        if (!ok) {
          return res.status(401).json({ error: 'Wrong password.' });
        }
        attempt.release();
        issueSession(req, res);
        res.json({ signedIn: true });
      } catch (err) {
        next(err);
      }
    });

    app.post('/logout', (req, res) => {
      const token = readCookie(req, SESSION_COOKIE);
      if (token) {
        const activeDb = currentDb();
        if (hasSessionsTable(activeDb)) {
          activeDb.prepare('DELETE FROM web_sessions WHERE token_hash = ?').run(hashHex(token));
        }
      }
      res.setHeader('Set-Cookie', cookie(req, '', 0));
      res.json({ signedIn: false });
    });
  }

  /** Blocks everything on the public port unless signed in. */
  function guard(req, res, next) {
    if (!isRemote(req) || validSession(req)) return next();
    if (PUBLIC_FILES.includes(req.path)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in.' });
    if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(302, '/login.html');
    res.status(401).json({ error: 'Please sign in.' });
  }

  /**
   * Step-up check for the riskiest actions from another device (architecture D9).
   * Local requests are exempt. Remote sessions older than 15 minutes receive
   * 403 REAUTH_REQUIRED (never 401, so the page prompts in place).
   */
  function checkRecentSignIn(req, maxAgeSeconds = RECENT_SIGN_IN_SECONDS) {
    if (!isRemote(req)) return true;
    const session = getSession(req);
    if (!session) return false;
    return nowSeconds() - session.createdAtEpoch <= maxAgeSeconds;
  }

  /** Signs out every device. */
  function revokeAll() {
    const activeDb = currentDb();
    if (!hasSessionsTable(activeDb)) return 0;
    return activeDb.prepare('DELETE FROM web_sessions').run().changes;
  }

  const login = { routes, guard, revokeAll, isRemote, getSession, checkRecentSignIn, issueSession };
  login.requireRecentSignIn = requireRecentSignIn(login);
  return login;
}

/**
 * Middleware factory enforcing a recent sign-in for remote sessions (architecture D9).
 * When `webLogin` is absent (local-only install with no password), requests pass through.
 */
export function requireRecentSignIn(webLogin, { maxAgeSeconds = RECENT_SIGN_IN_SECONDS } = {}) {
  return (req, res, next) => {
    if (!webLogin || webLogin.checkRecentSignIn(req, maxAgeSeconds)) return next();
    res.status(403).json({
      code: 'REAUTH_REQUIRED',
      error: 'Please enter your password again to continue.',
    });
  };
}

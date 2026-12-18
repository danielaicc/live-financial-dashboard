/**
 * Password hashing, validation, and verification (architecture D8).
 *
 * Lives under `src/settings/` (security boundary D6 / Invariant I3) so only
 * `src/runtime.js`, `src/config.js`, and `src/settings/` can import it.
 *
 * Uses Node's built-in `crypto.scrypt` with N=32768, r=8, p=1, 16-byte random
 * salt, 32-byte derived key, and `maxmem: 67108864` (64 MiB) so Node never
 * rejects these parameters with `ERR_CRYPTO_INVALID_SCRYPT_PARAMS`.
 */
import crypto from 'node:crypto';
import { secretsEqual } from '../mcp/auth.js';

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 200;
export const SCRYPT_N = 32768;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const SCRYPT_MAXMEM = 67_108_864; // 64 MiB
export const SALT_BYTES = 16;
export const KEY_BYTES = 32;

function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/**
 * Validates a candidate new password (minimum 12 characters after trimming).
 * Never restricts character sets.
 */
export function validatePassword(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  const value = raw.trim();
  if (value.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (value.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: `Password is too long (maximum ${MAX_PASSWORD_LENGTH} characters).` };
  }
  return { ok: true, value };
}

/**
 * Computes the `changedAt` whole Unix second for a password change: the NEXT
 * whole second after `nowMs`, so sessions/tokens created at `changedAt` pass
 * `created_at >= changedAt` while any created a moment earlier are rejected (D8).
 */
export function nextChangedAtSeconds(nowMs = Date.now(), previousChangedAt = null) {
  const base = Math.floor(nowMs / 1000) + 1;
  return Number.isInteger(previousChangedAt) ? Math.max(base, previousChangedAt + 1) : base;
}

/**
 * Hashes a password with scrypt (N=32768, r=8, p=1, maxmem=64 MiB) and a fresh
 * 16-byte random salt. Returns the record stored under `settings.password`.
 */
export async function hashPassword(password, { changedAt } = {}) {
  const checked = validatePassword(password);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  const saltBuf = crypto.randomBytes(SALT_BYTES);
  const hashBuf = await scryptAsync(checked.value, saltBuf, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  const ts = Number.isInteger(changedAt) ? changedAt : nextChangedAtSeconds();
  return {
    algo: 'scrypt',
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: saltBuf.toString('base64url'),
    hash: hashBuf.toString('base64url'),
    changedAt: ts,
  };
}

/**
 * Verifies a plain-text candidate against a stored scrypt password record in
 * constant time. Returns `false` on any malformed record or mismatch.
 */
export async function verifyPasswordRecord(candidate, record) {
  if (typeof candidate !== 'string' || !candidate) return false;
  if (!record || typeof record !== 'object') return false;
  if (record.algo !== 'scrypt') return false;
  if (typeof record.salt !== 'string' || !record.salt) return false;
  if (typeof record.hash !== 'string' || !record.hash) return false;

  const N = Number(record.N);
  const r = Number(record.r);
  const p = Number(record.p);
  if (!Number.isInteger(N) || N < 1024 || (N & (N - 1)) !== 0) return false;
  if (!Number.isInteger(r) || r < 1 || r > 64) return false;
  if (!Number.isInteger(p) || p < 1 || p > 16) return false;

  const saltBuf = Buffer.from(record.salt, 'base64url');
  const expectedBuf = Buffer.from(record.hash, 'base64url');
  if (saltBuf.length === 0 || expectedBuf.length === 0) return false;

  try {
    const derived = await scryptAsync(candidate, saltBuf, expectedBuf.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  } catch {
    return false;
  }
}

/**
 * Builds a narrow async `verifyPassword(candidate)` function that checks either
 * an environment-managed plain `APP_PASSWORD` or an app-managed scrypt record,
 * without ever exposing the secret or hash to callers (architecture D6, D8).
 */
export function createPasswordVerifier({ password, passwordHash } = {}) {
  const envPlain = typeof password === 'string' && password ? password : null;
  const hashRecord = !envPlain && passwordHash && typeof passwordHash === 'object' ? passwordHash : null;

  return async function verifyPassword(candidate) {
    const clean = typeof candidate === 'string' ? candidate.trim() : '';
    if (!clean) return false;
    if (envPlain) return secretsEqual(clean, envPlain);
    if (hashRecord) return verifyPasswordRecord(clean, hashRecord);
    return false;
  };
}

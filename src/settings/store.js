/**
 * App-managed settings stored in `<dataDir>/settings.json` beside the SQLite
 * database (architecture D1, D6).
 *
 * Security boundary (D6): ONLY `src/runtime.js`, `src/config.js` (the
 * `loadConfig` wrapper), and files under `src/settings/` may import this
 * module. Every view sent to a browser must be constructed through the
 * allow-listed `publicView()`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SETTINGS_VERSION = 1;
export const SETTINGS_FILENAME = 'settings.json';

export class SettingsFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SettingsFileError';
    this.code = 'SETTINGS_FILE_CORRUPT';
  }
}

/** First 12 hex characters of SHA-256(clientId), used to key per-account counters (D1, D7). */
export function clientFingerprint(clientId) {
  const clean = String(clientId || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
}

/** Default empty settings shape (version 1, architecture D1). */
export function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    mode: 'real',
    plaid: {
      clientId: null,
      secrets: { sandbox: null, production: null },
      verifiedAt: { sandbox: null, production: null },
      products: {
        sandbox: { transactions: 'unknown', liabilities: 'unknown' },
        production: { transactions: 'unknown', liabilities: 'unknown' },
      },
      plan: null,
      liveSince: null,
      linkMode: 'auto',
      redirectUri: null,
    },
    password: null,
    web: { publicUrl: null },
    counters: { productionConnections: {} },
    onboarding: { completedAt: null },
  };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const PRODUCT_STATES = new Set(['ok', 'missing', 'unknown']);
const productState = (v) => (PRODUCT_STATES.has(v) ? v : 'unknown');

function normalizeSettings(raw, filePath) {
  if (!isPlainObject(raw)) {
    throw new SettingsFileError(
      `Your settings file (${filePath}) is damaged because it does not contain a valid settings object. Restore it from a backup or move it aside so the dashboard can start fresh.`
    );
  }
  if (raw.version !== SETTINGS_VERSION) {
    throw new SettingsFileError(
      `Your settings file (${filePath}) has an unsupported version (${String(raw.version)}). Update the dashboard or restore an earlier copy of the file.`
    );
  }

  const base = defaultSettings();
  const p = isPlainObject(raw.plaid) ? raw.plaid : {};
  const secrets = isPlainObject(p.secrets) ? p.secrets : {};
  const verifiedAt = isPlainObject(p.verifiedAt) ? p.verifiedAt : {};
  const products = isPlainObject(p.products) ? p.products : {};
  const sbProducts = isPlainObject(products.sandbox) ? products.sandbox : {};
  const prProducts = isPlainObject(products.production) ? products.production : {};
  const web = isPlainObject(raw.web) ? raw.web : {};
  const counters = isPlainObject(raw.counters) ? raw.counters : {};
  const prodConns = isPlainObject(counters.productionConnections) ? counters.productionConnections : {};
  const onboarding = isPlainObject(raw.onboarding) ? raw.onboarding : {};

  let password = null;
  if (isPlainObject(raw.password) && typeof raw.password.hash === 'string' && raw.password.hash) {
    password = {
      algo: raw.password.algo || 'scrypt',
      N: raw.password.N,
      r: raw.password.r,
      p: raw.password.p,
      salt: raw.password.salt,
      hash: raw.password.hash,
      changedAt: raw.password.changedAt ?? null,
    };
  }

  const normalizedCounters = {};
  for (const [fp, count] of Object.entries(prodConns)) {
    if (Number.isInteger(count) && count >= 0) normalizedCounters[fp] = count;
  }

  return {
    version: SETTINGS_VERSION,
    mode: typeof raw.mode === 'string' ? raw.mode : base.mode,
    plaid: {
      clientId: typeof p.clientId === 'string' && p.clientId.trim() ? p.clientId.trim() : null,
      secrets: {
        sandbox: typeof secrets.sandbox === 'string' && secrets.sandbox.trim() ? secrets.sandbox.trim() : null,
        production: typeof secrets.production === 'string' && secrets.production.trim() ? secrets.production.trim() : null,
      },
      verifiedAt: {
        sandbox: typeof verifiedAt.sandbox === 'string' ? verifiedAt.sandbox : null,
        production: typeof verifiedAt.production === 'string' ? verifiedAt.production : null,
      },
      products: {
        sandbox: {
          transactions: productState(sbProducts.transactions),
          liabilities: productState(sbProducts.liabilities),
        },
        production: {
          transactions: productState(prProducts.transactions),
          liabilities: productState(prProducts.liabilities),
        },
      },
      plan: p.plan === 'trial' || p.plan === 'paid' ? p.plan : null,
      liveSince: typeof p.liveSince === 'string' ? p.liveSince : null,
      linkMode: typeof p.linkMode === 'string' ? p.linkMode : base.plaid.linkMode,
      redirectUri: typeof p.redirectUri === 'string' && p.redirectUri.trim() ? p.redirectUri.trim() : null,
    },
    password,
    web: {
      publicUrl: typeof web.publicUrl === 'string' && web.publicUrl.trim() ? web.publicUrl.trim() : null,
    },
    counters: {
      productionConnections: normalizedCounters,
    },
    onboarding: {
      completedAt: typeof onboarding.completedAt === 'string' ? onboarding.completedAt : null,
    },
  };
}

/**
 * Builds the secret-free public view of settings from a strict allow-list
 * (architecture D6 rules 3 and 4). Never returns any secret, password hash,
 * salt, or full client_id.
 */
export function buildPublicView(settings) {
  const s = settings ?? defaultSettings();
  const clientId = s.plaid?.clientId || null;
  return {
    version: s.version ?? SETTINGS_VERSION,
    mode: s.mode ?? 'real',
    plaid: {
      hasClientId: Boolean(clientId),
      clientIdHint: clientId ? clientId.slice(-4) : null,
      keys: {
        sandbox: {
          saved: Boolean(s.plaid?.secrets?.sandbox),
          verifiedAt: s.plaid?.verifiedAt?.sandbox ?? null,
        },
        production: {
          saved: Boolean(s.plaid?.secrets?.production),
          verifiedAt: s.plaid?.verifiedAt?.production ?? null,
        },
      },
      products: {
        sandbox: {
          transactions: productState(s.plaid?.products?.sandbox?.transactions),
          liabilities: productState(s.plaid?.products?.sandbox?.liabilities),
        },
        production: {
          transactions: productState(s.plaid?.products?.production?.transactions),
          liabilities: productState(s.plaid?.products?.production?.liabilities),
        },
      },
      plan: s.plaid?.plan === 'trial' || s.plaid?.plan === 'paid' ? s.plaid.plan : null,
      liveSince: s.plaid?.liveSince ?? null,
      linkMode: s.plaid?.linkMode ?? 'auto',
      redirectUri: s.plaid?.redirectUri ?? null,
    },
    password: {
      set: Boolean(s.password?.hash),
      changedAt: s.password?.changedAt ?? null,
    },
    web: {
      publicUrl: s.web?.publicUrl ?? null,
    },
    onboarding: {
      completedAt: s.onboarding?.completedAt ?? null,
    },
  };
}

/**
 * Creates a settings store backed by `<dataDir>/settings.json`.
 * Reading when no file exists returns defaults without touching disk.
 * Writing creates `<dataDir>` (`0700`) and atomically replaces `settings.json` (`0600`).
 */
export function createSettingsStore(dataDir) {
  const dir = path.resolve(dataDir);
  const filePath = path.join(dir, SETTINGS_FILENAME);

  function read() {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return defaultSettings();
      throw new SettingsFileError(
        `Could not read your settings file (${filePath}). Check the folder permissions or restore it from a backup before starting the dashboard.`
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new SettingsFileError(
        `Your settings file (${filePath}) is damaged and could not be read. Restore it from a backup or move it aside so the dashboard can start fresh.`
      );
    }

    return normalizeSettings(parsed, filePath);
  }

  function update(mutator) {
    if (typeof mutator !== 'function') throw new TypeError('update() requires a function.');
    const current = read();
    const draft = structuredClone(current);
    const returned = mutator(draft);
    const next = normalizeSettings(returned === undefined ? draft : returned, filePath);

    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${SETTINGS_FILENAME}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const payload = `${JSON.stringify(next, null, 2)}\n`;

    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, filePath);
      if (process.platform !== 'win32') {
        fs.chmodSync(filePath, 0o600);
      }
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors during cleanup.
        }
      }
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      throw err;
    }

    return next;
  }

  function publicView(settings) {
    return buildPublicView(settings ?? read());
  }

  return {
    path: filePath,
    read,
    update,
    publicView,
  };
}

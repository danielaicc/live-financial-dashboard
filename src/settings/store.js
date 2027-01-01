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
const VALID_MODES = new Set(['real', 'sandbox']);
const VALID_LINK_MODES = new Set(['auto', 'hosted', 'embedded']);
const VALID_PLANS = new Set(['trial', 'paid']);
const PRODUCT_STATES = new Set(['ok', 'missing', 'unknown']);

export class SettingsFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SettingsFileError';
    this.code = 'SETTINGS_FILE_CORRUPT';
  }
}

function damagedError(filePath, detail) {
  const reason = detail ? ` (${detail})` : '';
  return new SettingsFileError(
    `Your settings file (${filePath}) is damaged and could not be read${reason}. Move it out of the data folder and start again; the dashboard will ask for your Plaid keys and password again.`
  );
}

/** First 12 hex characters of SHA-256(clientId), used to key per-account counters (D1, D7). */
export function clientFingerprint(clientId) {
  const clean = String(clientId || '').trim();
  if (!clean) return null;
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
}

export const DEFAULT_RENTCAST_MONTHLY_CAP = 45;
export const MAX_RENTCAST_MONTHLY_CAP = 49;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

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
    rentcast: {
      apiKey: null,
      verifiedAt: null,
      monthlyCap: DEFAULT_RENTCAST_MONTHLY_CAP,
      autoRefresh: false,
    },
    // The address that opens the person's bank data at SimpleFIN. As secret as a password.
    simplefin: { accessUrl: null },
    updates: {
      githubToken: null,
      deployRepo: null,
      verifiedAt: null,
      lastSyncAt: null,
      lastSyncVersion: null,
    },
    // The weekly backup (its key opens those backups only) and the watched folder.
    folders: { backup: null, watch: null },
    password: null,
    web: { publicUrl: null },
    mcp: { enabled: false, publicUrl: null, tokens: [] },
    counters: { productionConnections: {}, rentcastCalls: {} },
    onboarding: { completedAt: null },
  };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isAbsent = (v) => v === undefined || v === null;

function expectObjectOrAbsent(val, field, filePath) {
  if (isAbsent(val)) return {};
  if (!isPlainObject(val)) throw damagedError(filePath, `${field} must be an object`);
  return val;
}

function expectStringOrAbsent(val, field, filePath) {
  if (isAbsent(val)) return null;
  if (typeof val !== 'string') throw damagedError(filePath, `${field} must be text`);
  const trimmed = val.trim();
  return trimmed || null;
}

function expectEnumOrDefault(val, allowed, fallback, field, filePath) {
  if (isAbsent(val)) return fallback;
  if (typeof val !== 'string' || !allowed.has(val)) {
    throw damagedError(filePath, `${field} has an unexpected value`);
  }
  return val;
}

function normalizeSettings(raw, filePath) {
  if (!isPlainObject(raw)) {
    throw damagedError(filePath, 'expected a JSON object');
  }
  if (raw.version === undefined) {
    throw damagedError(filePath, 'missing version');
  }
  if (raw.version !== SETTINGS_VERSION) {
    throw new SettingsFileError(
      `Your settings file (${filePath}) has an unsupported version (${String(raw.version)}). Update the dashboard, or move the file out of the data folder and start again.`
    );
  }

  const mode = expectEnumOrDefault(raw.mode, VALID_MODES, 'real', 'mode', filePath);

  const p = expectObjectOrAbsent(raw.plaid, 'plaid', filePath);
  const secrets = expectObjectOrAbsent(p.secrets, 'plaid.secrets', filePath);
  const verifiedAt = expectObjectOrAbsent(p.verifiedAt, 'plaid.verifiedAt', filePath);
  const products = expectObjectOrAbsent(p.products, 'plaid.products', filePath);
  const sbProducts = expectObjectOrAbsent(products.sandbox, 'plaid.products.sandbox', filePath);
  const prProducts = expectObjectOrAbsent(products.production, 'plaid.products.production', filePath);

  const plan = expectEnumOrDefault(p.plan, VALID_PLANS, null, 'plaid.plan', filePath);
  const linkMode = expectEnumOrDefault(p.linkMode, VALID_LINK_MODES, 'auto', 'plaid.linkMode', filePath);

  let password = null;
  if (!isAbsent(raw.password)) {
    if (!isPlainObject(raw.password)) throw damagedError(filePath, 'password must be an object');
    if (typeof raw.password.hash !== 'string' || !raw.password.hash) {
      throw damagedError(filePath, 'password record is missing its hash');
    }
    if (typeof raw.password.salt !== 'string' || !raw.password.salt) {
      throw damagedError(filePath, 'password record is missing its salt');
    }
    if (!isAbsent(raw.password.changedAt) && typeof raw.password.changedAt !== 'number' && typeof raw.password.changedAt !== 'string') {
      throw damagedError(filePath, 'password.changedAt has an invalid type');
    }
    password = {
      algo: isAbsent(raw.password.algo) ? 'scrypt' : String(raw.password.algo),
      N: raw.password.N,
      r: raw.password.r,
      p: raw.password.p,
      salt: raw.password.salt,
      hash: raw.password.hash,
      changedAt: raw.password.changedAt ?? null,
    };
  }

  const web = expectObjectOrAbsent(raw.web, 'web', filePath);
  const rc = expectObjectOrAbsent(raw.rentcast, 'rentcast', filePath);
  let rentcastMonthlyCap = DEFAULT_RENTCAST_MONTHLY_CAP;
  if (!isAbsent(rc.monthlyCap)) {
    if (!Number.isInteger(rc.monthlyCap) || rc.monthlyCap < 1 || rc.monthlyCap > MAX_RENTCAST_MONTHLY_CAP) {
      throw damagedError(filePath, `rentcast.monthlyCap must be between 1 and ${MAX_RENTCAST_MONTHLY_CAP}`);
    }
    rentcastMonthlyCap = rc.monthlyCap;
  }
  const rentcastAutoRefresh = isAbsent(rc.autoRefresh) ? false : Boolean(rc.autoRefresh);
  if (!isAbsent(rc.autoRefresh) && typeof rc.autoRefresh !== 'boolean') {
    throw damagedError(filePath, 'rentcast.autoRefresh must be true or false');
  }

  const sfin = expectObjectOrAbsent(raw.simplefin, 'simplefin', filePath);
  const upd = expectObjectOrAbsent(raw.updates, 'updates', filePath);

  const folders = expectObjectOrAbsent(raw.folders, 'folders', filePath);
  let weeklyBackup = null;
  if (!isAbsent(folders.backup)) {
    const b = expectObjectOrAbsent(folders.backup, 'folders.backup', filePath);
    const text = (k) => expectStringOrAbsent(b[k], `folders.backup.${k}`, filePath);
    weeklyBackup = { folder: text('folder'), key: text('key'), salt: text('salt'), lastAt: text('lastAt'), error: text('error') };
    if (!weeklyBackup.folder || !weeklyBackup.key || !weeklyBackup.salt) {
      throw damagedError(filePath, 'folders.backup is missing required fields');
    }
    const files = b.files ?? [];
    if (!Array.isArray(files) || files.some((f) => typeof f !== 'string')) {
      throw damagedError(filePath, 'folders.backup.files must be a list of names');
    }
    weeklyBackup.files = files;
    weeklyBackup.lastBytes = Number.isSafeInteger(b.lastBytes) ? b.lastBytes : null;
  }

  const mcp = expectObjectOrAbsent(raw.mcp, 'mcp', filePath);
  if (!isAbsent(mcp.enabled) && typeof mcp.enabled !== 'boolean') {
    throw damagedError(filePath, 'mcp.enabled must be true or false');
  }
  const mcpEnabled = isAbsent(mcp.enabled) ? false : mcp.enabled;
  const mcpPublicUrl = expectStringOrAbsent(mcp.publicUrl, 'mcp.publicUrl', filePath);
  let mcpTokens = [];
  if (!isAbsent(mcp.tokens)) {
    if (!Array.isArray(mcp.tokens)) {
      throw damagedError(filePath, 'mcp.tokens must be a list');
    }
    mcpTokens = mcp.tokens.map((item, idx) => {
      if (!isPlainObject(item)) {
        throw damagedError(filePath, `mcp.tokens[${idx}] must be an object`);
      }
      const id = expectStringOrAbsent(item.id, `mcp.tokens[${idx}].id`, filePath);
      const name = expectStringOrAbsent(item.name, `mcp.tokens[${idx}].name`, filePath);
      const hash = expectStringOrAbsent(item.hash, `mcp.tokens[${idx}].hash`, filePath);
      const createdAt = expectStringOrAbsent(item.createdAt, `mcp.tokens[${idx}].createdAt`, filePath);
      if (!id || !name || !hash || !createdAt) {
        throw damagedError(filePath, `mcp.tokens[${idx}] is missing required fields`);
      }
      return { id, name, hash, createdAt };
    });
  }

  const counters = expectObjectOrAbsent(raw.counters, 'counters', filePath);
  const prodConns = expectObjectOrAbsent(counters.productionConnections, 'counters.productionConnections', filePath);
  const normalizedCounters = {};
  for (const [fp, count] of Object.entries(prodConns)) {
    if (!Number.isInteger(count) || count < 0) {
      throw damagedError(filePath, `counters.productionConnections.${fp} must be a whole number`);
    }
    normalizedCounters[fp] = count;
  }

  const rcCalls = expectObjectOrAbsent(counters.rentcastCalls, 'counters.rentcastCalls', filePath);
  const normalizedRentcastCalls = {};
  for (const [mk, count] of Object.entries(rcCalls)) {
    if (!MONTH_KEY_RE.test(mk)) {
      throw damagedError(filePath, `counters.rentcastCalls.${mk} must use YYYY-MM`);
    }
    if (!Number.isInteger(count) || count < 0) {
      throw damagedError(filePath, `counters.rentcastCalls.${mk} must be a whole number`);
    }
    normalizedRentcastCalls[mk] = count;
  }

  const onboarding = expectObjectOrAbsent(raw.onboarding, 'onboarding', filePath);

  return {
    version: SETTINGS_VERSION,
    mode,
    plaid: {
      clientId: expectStringOrAbsent(p.clientId, 'plaid.clientId', filePath),
      secrets: {
        sandbox: expectStringOrAbsent(secrets.sandbox, 'plaid.secrets.sandbox', filePath),
        production: expectStringOrAbsent(secrets.production, 'plaid.secrets.production', filePath),
      },
      verifiedAt: {
        sandbox: expectStringOrAbsent(verifiedAt.sandbox, 'plaid.verifiedAt.sandbox', filePath),
        production: expectStringOrAbsent(verifiedAt.production, 'plaid.verifiedAt.production', filePath),
      },
      products: {
        sandbox: {
          transactions: expectEnumOrDefault(sbProducts.transactions, PRODUCT_STATES, 'unknown', 'plaid.products.sandbox.transactions', filePath),
          liabilities: expectEnumOrDefault(sbProducts.liabilities, PRODUCT_STATES, 'unknown', 'plaid.products.sandbox.liabilities', filePath),
        },
        production: {
          transactions: expectEnumOrDefault(prProducts.transactions, PRODUCT_STATES, 'unknown', 'plaid.products.production.transactions', filePath),
          liabilities: expectEnumOrDefault(prProducts.liabilities, PRODUCT_STATES, 'unknown', 'plaid.products.production.liabilities', filePath),
        },
      },
      plan,
      liveSince: expectStringOrAbsent(p.liveSince, 'plaid.liveSince', filePath),
      linkMode,
      redirectUri: expectStringOrAbsent(p.redirectUri, 'plaid.redirectUri', filePath),
    },
    rentcast: {
      apiKey: expectStringOrAbsent(rc.apiKey, 'rentcast.apiKey', filePath),
      verifiedAt: expectStringOrAbsent(rc.verifiedAt, 'rentcast.verifiedAt', filePath),
      monthlyCap: rentcastMonthlyCap,
      autoRefresh: rentcastAutoRefresh,
    },
    simplefin: {
      accessUrl: expectStringOrAbsent(sfin.accessUrl, 'simplefin.accessUrl', filePath),
    },
    updates: {
      githubToken: expectStringOrAbsent(upd.githubToken, 'updates.githubToken', filePath),
      deployRepo: expectStringOrAbsent(upd.deployRepo, 'updates.deployRepo', filePath),
      verifiedAt: expectStringOrAbsent(upd.verifiedAt, 'updates.verifiedAt', filePath),
      lastSyncAt: expectStringOrAbsent(upd.lastSyncAt, 'updates.lastSyncAt', filePath),
      lastSyncVersion: expectStringOrAbsent(upd.lastSyncVersion, 'updates.lastSyncVersion', filePath),
    },
    folders: {
      backup: weeklyBackup,
      watch: expectStringOrAbsent(folders.watch, 'folders.watch', filePath),
    },
    password,
    web: {
      publicUrl: expectStringOrAbsent(web.publicUrl, 'web.publicUrl', filePath),
    },
    mcp: {
      enabled: mcpEnabled,
      publicUrl: mcpPublicUrl,
      tokens: mcpTokens,
    },
    counters: {
      productionConnections: normalizedCounters,
      rentcastCalls: normalizedRentcastCalls,
    },
    onboarding: {
      completedAt: expectStringOrAbsent(onboarding.completedAt, 'onboarding.completedAt', filePath),
    },
  };
}

function currentMonthKey(now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Builds the secret-free public view of settings from a strict allow-list
 * (architecture D6 rules 3 and 4). Never returns any secret, API key, password
 * hash, salt, or full client_id.
 */
export function buildPublicView(settings, { monthKey } = {}) {
  const s = settings ?? defaultSettings();
  const clientId = s.plaid?.clientId || null;
  const prodState = (v) => (PRODUCT_STATES.has(v) ? v : 'unknown');
  const mk = monthKey && MONTH_KEY_RE.test(monthKey) ? monthKey : currentMonthKey();
  const rcCap = s.rentcast?.monthlyCap ?? DEFAULT_RENTCAST_MONTHLY_CAP;
  const rcUsed = s.counters?.rentcastCalls?.[mk] ?? 0;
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
          transactions: prodState(s.plaid?.products?.sandbox?.transactions),
          liabilities: prodState(s.plaid?.products?.sandbox?.liabilities),
        },
        production: {
          transactions: prodState(s.plaid?.products?.production?.transactions),
          liabilities: prodState(s.plaid?.products?.production?.liabilities),
        },
      },
      plan: VALID_PLANS.has(s.plaid?.plan) ? s.plaid.plan : null,
      liveSince: s.plaid?.liveSince ?? null,
      linkMode: s.plaid?.linkMode ?? 'auto',
      redirectUri: s.plaid?.redirectUri ?? null,
    },
    rentcast: {
      configured: Boolean(s.rentcast?.apiKey),
      verifiedAt: s.rentcast?.verifiedAt ?? null,
      monthlyCap: rcCap,
      callsUsedThisMonth: rcUsed,
      callsRemaining: Math.max(0, rcCap - rcUsed),
      autoRefresh: Boolean(s.rentcast?.autoRefresh),
    },
    simplefin: { connected: Boolean(s.simplefin?.accessUrl) },
    updates: {
      githubTokenSaved: Boolean(s.updates?.githubToken),
      deployRepo: s.updates?.deployRepo ?? null,
      verifiedAt: s.updates?.verifiedAt ?? null,
      lastSyncAt: s.updates?.lastSyncAt ?? null,
      lastSyncVersion: s.updates?.lastSyncVersion ?? null,
    },
    password: {
      set: Boolean(s.password?.hash),
      changedAt: s.password?.changedAt ?? null,
    },
    web: {
      publicUrl: s.web?.publicUrl ?? null,
    },
    mcp: {
      enabled: Boolean(s.mcp?.enabled),
      publicUrl: s.mcp?.publicUrl ?? null,
      tokens: (Array.isArray(s.mcp?.tokens) ? s.mcp.tokens : []).map((t) => ({
        id: t.id,
        name: t.name,
        createdAt: t.createdAt,
      })),
    },
    onboarding: {
      completedAt: s.onboarding?.completedAt ?? null,
    },
  };
}

const STALE_TEMP_RE = /^\.settings\.json\.\d+\.[0-9a-f]{12}\.tmp$/;
const STALE_TEMP_AGE_MS = 5 * 60 * 1000;

/**
 * Removes stale temporary settings files left behind by an earlier crash (D1).
 * Only removes regular files matching this store's exact temp-file pattern that
 * are several minutes old so another process mid-save is never disturbed.
 */
function cleanupStaleTempFiles(dir, now = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    // Directory may not exist yet; nothing to clean up.
    return;
  }
  for (const name of entries) {
    if (!STALE_TEMP_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.lstatSync(full);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs < STALE_TEMP_AGE_MS) continue;
      fs.unlinkSync(full);
    } catch {
      // Ignore per-file errors (e.g. another process already renamed it, or a matching folder).
    }
  }
}

/**
 * Creates a settings store backed by `<dataDir>/settings.json`.
 * Reading when no file exists returns defaults without touching disk.
 * Writing creates `<dataDir>` (`0700`) and atomically replaces `settings.json` (`0600`).
 */
export function createSettingsStore(dataDir) {
  const dir = path.resolve(dataDir);
  const filePath = path.join(dir, SETTINGS_FILENAME);
  cleanupStaleTempFiles(dir);

  function read() {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return defaultSettings();
      throw new SettingsFileError(
        `Could not read your settings file (${filePath}). Check the folder permissions, or move the file out of the data folder and start again.`
      );
    }

    // Strip a leading UTF-8 BOM (e.g., files saved by Windows Notepad).
    const cleanText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

    let parsed;
    try {
      parsed = JSON.parse(cleanText);
    } catch {
      throw damagedError(filePath);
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

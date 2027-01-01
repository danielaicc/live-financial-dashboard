/**
 * What a move to another copy of the dashboard needs besides the data: the
 * bank keys, the home-value key and the sign-in password. It travels only
 * inside a passphrase-encrypted portable backup, and only when the person
 * ticked "I'm moving to another copy". Ordinary and weekly backups never
 * have it.
 *
 * Left out on purpose, because they belong to one copy: web addresses, AI app
 * sign-ins, the weekly backup and watched folders, and the update token.
 *
 * Runtime boundary: no `node:fs` and no settings store import, so this runs on
 * Node and Cloudflare. The callers hand in the settings object.
 */
import { BackupError } from './backupPortable.js';

export const MOVE_SETUP_VERSION = 1;
const MAX_TEXT = 4096;
const PRODUCT_STATES = new Set(['ok', 'missing', 'unknown']);
const ENVS = ['sandbox', 'production'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const damaged = () =>
  new BackupError('CORRUPT_BACKUP', 400, 'This backup file is damaged and cannot be restored.');

function text(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > MAX_TEXT) throw damaged();
  return v.trim() || null;
}
function object(v) {
  if (v === undefined || v === null) return {};
  if (!isObject(v)) throw damaged();
  return v;
}

/**
 * Collects the setup to take along. `settings` is the saved settings object.
 * `plaidFromEnv` ({ clientId, secret, env, unlimited }) is given when the keys
 * are in `.env` or a host's secrets instead, so those move too.
 */
export function collectMoveSetup(settings, { plaidFromEnv = null, rentcastFromEnv = null, password = null, nowIso } = {}) {
  let plaid = null;
  if (plaidFromEnv?.clientId && plaidFromEnv.secret) {
    const { env } = plaidFromEnv;
    plaid = {
      clientId: plaidFromEnv.clientId,
      secrets: { [env]: plaidFromEnv.secret },
      verifiedAt: { [env]: nowIso },
      products: {},
      plan: plaidFromEnv.unlimited ? 'paid' : null,
      liveSince: env === 'production' ? nowIso : null,
    };
  } else if (settings.plaid?.clientId && (settings.plaid.secrets?.sandbox || settings.plaid.secrets?.production)) {
    const { clientId, secrets, verifiedAt, products, plan, liveSince } = settings.plaid;
    plaid = { clientId, secrets, verifiedAt, products, plan, liveSince };
  }
  // A saved home-value key wins over one set at the host, as it does when the app runs.
  const rentcast = settings.rentcast?.apiKey
    ? { ...settings.rentcast }
    : rentcastFromEnv
      ? { ...settings.rentcast, apiKey: rentcastFromEnv, verifiedAt: nowIso }
      : null;
  const simplefin = settings.simplefin?.accessUrl ? { accessUrl: settings.simplefin.accessUrl } : null;
  return readMoveSetup({ version: MOVE_SETUP_VERSION, plaid, rentcast, simplefin, password });
}

/** Checks the setup found in a backup and keeps only the known fields. Null when there is none. */
export function readMoveSetup(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) throw damaged();
  if (raw.version !== MOVE_SETUP_VERSION) {
    throw new BackupError(
      'NEWER_VERSION',
      409,
      'This backup was made by a newer version of the dashboard. Update the dashboard before restoring it.'
    );
  }

  let plaid = null;
  if (raw.plaid) {
    const p = object(raw.plaid);
    const secrets = object(p.secrets);
    const verifiedAt = object(p.verifiedAt);
    const products = object(p.products);
    const state = (v) => (PRODUCT_STATES.has(v) ? v : 'unknown');
    const perEnv = (fn) => Object.fromEntries(ENVS.map((env) => [env, fn(env)]));
    plaid = {
      clientId: text(p.clientId),
      secrets: perEnv((env) => text(secrets[env])),
      verifiedAt: perEnv((env) => text(verifiedAt[env])),
      products: perEnv((env) => ({
        transactions: state(object(products[env]).transactions),
        liabilities: state(object(products[env]).liabilities),
      })),
      plan: p.plan === 'trial' || p.plan === 'paid' ? p.plan : null,
      liveSince: text(p.liveSince),
    };
    if (!plaid.clientId || !(plaid.secrets.sandbox || plaid.secrets.production)) throw damaged();
  }

  let rentcast = null;
  if (raw.rentcast) {
    const r = object(raw.rentcast);
    rentcast = {
      apiKey: text(r.apiKey),
      verifiedAt: text(r.verifiedAt),
      monthlyCap: Number.isInteger(r.monthlyCap) && r.monthlyCap >= 0 && r.monthlyCap <= 49 ? r.monthlyCap : 45,
      autoRefresh: r.autoRefresh === true,
    };
    if (!rentcast.apiKey) throw damaged();
  }

  let simplefin = null;
  if (raw.simplefin) {
    simplefin = { accessUrl: text(object(raw.simplefin).accessUrl) };
    // Bank data is only ever asked for at SimpleFIN itself (src/providers/simplefin.js checks again).
    if (!simplefin.accessUrl || !/^https:\/\//i.test(simplefin.accessUrl)) throw damaged();
  }

  let password = null;
  if (raw.password) {
    const w = object(raw.password);
    password = {
      algo: text(w.algo),
      N: w.N,
      r: w.r,
      p: w.p,
      salt: text(w.salt),
      hash: text(w.hash),
      changedAt: w.changedAt,
    };
    if (password.algo !== 'scrypt' || !password.salt || !password.hash
      || ![w.N, w.r, w.p, w.changedAt].every(Number.isInteger)) throw damaged();
  }

  return { version: MOVE_SETUP_VERSION, plaid, rentcast, simplefin, password };
}

/**
 * Which parts of the setup this copy will take. Keys set in `.env` or a host's
 * secrets win over saved ones, and a copy keeps the password it already has.
 */
export function planMoveSetup(setup, { plaidLocked = false, rentcastLocked = false, passwordKept = false } = {}) {
  if (!setup) return null;
  const take = [];
  const keep = [];
  const sort = (present, name, kept) => present && (kept ? keep : take).push(name);
  sort(setup.plaid, 'plaid', plaidLocked);
  sort(setup.simplefin, 'simplefin', false);
  sort(setup.rentcast, 'rentcast', rentcastLocked);
  sort(setup.password, 'password', passwordKept);
  return { take, keep };
}

/** Writes the planned parts into a settings draft (the argument of `store.update`). */
export function applyMoveSetup(draft, setup, plan) {
  const takes = (name) => plan.take.includes(name);
  if (takes('plaid')) Object.assign(draft.plaid, structuredClone(setup.plaid));
  if (takes('simplefin')) draft.simplefin = { ...setup.simplefin };
  if (takes('rentcast')) Object.assign(draft.rentcast, setup.rentcast);
  if (takes('password')) draft.password = { ...setup.password };
}

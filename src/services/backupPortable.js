/**
 * Pure-JS cross-platform portable encrypted backup format (`pfd-backup-json-v2`)
 * and shared `PFDBKP01` envelope crypto + Express route group.
 *
 * Runtime boundary: zero `better-sqlite3` and zero `node:fs` imports so this
 * module runs identically on Node.js and Cloudflare Workers (`FinanceDashboardDO`).
 *
 * Security boundary (D1/D5/D6):
 * - Static allow-listed `PORTABLE_TABLES` and explicit column lists only.
 * - Never includes settings files, `.env` or `cf_settings`. Bank keys and the
 *   password are added as `setup` only when the person is moving to another
 *   copy (src/services/moveSetup.js), and never without encryption.
 * - Never includes `web_sessions`, `mcp_oauth_*`, `mcp_api_token_usage`, or
 *   `link_sessions`.
 * - Restoring never touches `schema_migrations`, `web_sessions`, `mcp_oauth_*`,
 *   `mcp_api_token_usage`, or `cf_settings`.
 */
import crypto from 'node:crypto';

/** Compares dotted versions like "1.4.0" and "v1.10.2". Returns -1, 0, or 1. */
function compareVersions(a, b) {
  const parts = (v) =>
    String(v)
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export const BACKUP_MAGIC = Buffer.from('PFDBKP01', 'ascii');
export const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
export const PORTABLE_FORMAT = 'pfd-backup-json-v2';
export const SQLITE_FORMAT = 'pfd-backup-v1';
export const MIN_BACKUP_PASSPHRASE_LENGTH = 12;
export const MAX_BACKUP_BYTES = 35 * 1024 * 1024; // 35 MiB raw (~47 MiB base64 inside 50 MiB JSON limit)
export const MAX_PORTABLE_UNCOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB streaming decompression cap
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;

const MAX_HEADER_BYTES = 64 * 1024;
const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 67_108_864; // 64 MiB (D8/D11)
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;

const REQUIRED_PORTABLE_TABLES = ['connections', 'accounts', 'transactions'];

/**
 * Allow-listed portable tables in strict FK parent-before-child insert order.
 * Reverse order is used for child-before-parent deletes during restore.
 */
export const PORTABLE_TABLES = Object.freeze([
  {
    name: 'connections',
    columns: Object.freeze([
      'id',
      'provider',
      'environment',
      'provider_item_id',
      'access_token',
      'institution_id',
      'institution_name',
      'nickname',
      'status',
      'last_error_code',
      'last_error_message',
      'sync_cursor',
      'created_at',
      'last_synced_at',
      'liabilities_status',
      'liabilities_error',
      'liabilities_updated_at',
      'plaid_client',
      'investments_status',
    ]),
  },
  {
    name: 'accounts',
    columns: Object.freeze([
      'id',
      'connection_id',
      'provider_account_id',
      'name',
      'official_name',
      'mask',
      'type',
      'subtype',
      'kind',
      'currency',
      'is_hidden',
      'created_at',
      'updated_at',
      'nickname',
      'manual_institution',
    ]),
  },
  {
    // The key to the feed itself is in settings, so it is never in a backup.
    name: 'feed_accounts',
    columns: Object.freeze([
      'id',
      'connection_id',
      'provider_account_id',
      'account_id',
      'choice',
      'name',
      'institution',
      'currency',
      'balance_cents',
      'balance_date',
      'guessed_kind',
      'owed_is_positive',
      'history_done',
      'created_at',
    ]),
  },
  {
    name: 'balance_snapshots',
    columns: Object.freeze([
      'account_id',
      'as_of_date',
      'current_cents',
      'available_cents',
      'credit_limit_cents',
      'currency',
      'recorded_at',
    ]),
  },
  {
    name: 'holdings',
    columns: Object.freeze([
      'id',
      'account_id',
      'holding_key',
      'source',
      'symbol',
      'name',
      'bank_type',
      'shares',
      'price',
      'value_cents',
      'cost_cents',
      'as_of_date',
      'updated_at',
    ]),
  },
  {
    name: 'security_details',
    columns: Object.freeze(['holding_key', 'kind', 'fee_percent', 'updated_at']),
  },
  {
    name: 'credit_card_details',
    columns: Object.freeze([
      'account_id',
      'purchase_apr',
      'aprs_json',
      'last_statement_balance_cents',
      'last_statement_issue_date',
      'minimum_payment_cents',
      'next_payment_due_date',
      'last_payment_amount_cents',
      'last_payment_date',
      'is_overdue',
      'statement_interest_cents',
      'updated_at',
    ]),
  },
  {
    // Must precede `transactions` because `transactions.import_batch_id` references `import_batches(id)`.
    name: 'import_batches',
    columns: Object.freeze([
      'id',
      'filename',
      'file_sha256',
      'format',
      'account_id',
      'rows_in_file',
      'added',
      'first_date',
      'last_date',
      'created_at',
    ]),
  },
  {
    // After `import_batches`, which `import_batch_id` references.
    name: 'balance_entries',
    columns: Object.freeze(['id', 'account_id', 'as_of_date', 'current_cents', 'source', 'import_batch_id', 'created_at']),
  },
  {
    name: 'transactions',
    columns: Object.freeze([
      'id',
      'account_id',
      'source',
      'provider_transaction_id',
      'date',
      'authorized_date',
      'amount_cents',
      'currency',
      'description',
      'merchant_name',
      'category_primary',
      'category_detailed',
      'payment_channel',
      'pending',
      'pending_transaction_id',
      'raw_json',
      'created_at',
      'updated_at',
      'import_batch_id',
      'category_choice',
      'user_category_primary',
      'user_category_detailed',
      'user_merchant_name',
      'note',
      'category_rule_id',
      'rule_category_primary',
      'rule_category_detailed',
      'rule_merchant_name',
    ]),
  },
  {
    name: 'category_rules',
    columns: Object.freeze([
      'id',
      'position',
      'match_field',
      'match_value',
      'account_id',
      'category_primary',
      'category_detailed',
      'merchant_name',
      'created_at',
      'updated_at',
    ]),
  },
  {
    name: 'correction_history',
    columns: Object.freeze(['id', 'summary', 'before_json', 'created_at', 'undone_at']),
  },
  {
    // ai_permissions stays out on purpose: on a new install, AI apps must be allowed again.
    name: 'ai_suggestions',
    columns: Object.freeze([
      'id', 'kind', 'title', 'payload_json', 'app_name', 'reason', 'status', 'change_id', 'created_at', 'decided_at',
    ]),
  },
  {
    name: 'budgets',
    columns: Object.freeze(['category', 'from_month', 'amount_cents', 'updated_at']),
  },
  {
    // After `accounts`, which `account_id` references.
    name: 'goals',
    columns: Object.freeze([
      'id', 'name', 'target_cents', 'target_date', 'follows_account', 'account_id', 'saved_cents', 'start_cents', 'started_on',
      'done_on', 'created_at', 'updated_at',
    ]),
  },
  {
    name: 'sync_runs',
    columns: Object.freeze([
      'id',
      'connection_id',
      'started_at',
      'finished_at',
      'status',
      'added',
      'modified',
      'removed',
      'error_code',
      'error_message',
    ]),
  },
  {
    name: 'account_groups',
    columns: Object.freeze(['id', 'name', 'created_at']),
  },
  {
    name: 'account_group_members',
    columns: Object.freeze(['group_id', 'account_id']),
  },
  {
    name: 'people',
    columns: Object.freeze(['id', 'name', 'created_at']),
  },
  {
    name: 'account_owners',
    columns: Object.freeze(['account_id', 'person_id']),
  },
  {
    name: 'manual_entries',
    columns: Object.freeze([
      'id',
      'entry_type',
      'date',
      'amount_cents',
      'currency',
      'counterparty',
      'description',
      'category',
      'notes',
      'created_at',
      'updated_at',
    ]),
  },
  {
    name: 'manual_entry_repayments',
    columns: Object.freeze(['id', 'entry_id', 'date', 'amount_cents', 'notes', 'created_at']),
  },
  {
    name: 'ui_settings',
    columns: Object.freeze(['key', 'value_json', 'updated_at']),
  },
  {
    name: 'property_profiles',
    columns: Object.freeze([
      'account_id',
      'address_line1',
      'address_line2',
      'city',
      'state',
      'postal_code',
      'country',
      'property_type',
      'beds',
      'baths',
      'sqft',
      'year_built',
      'purchase_price_cents',
      'purchase_date',
      'linked_mortgage_account_id',
      'estimate_strategy',
      'manual_override_cents',
      'avm_auto_refresh',
      'last_avm_refresh_at',
      'created_at',
      'updated_at',
    ]),
  },
  {
    name: 'property_valuations',
    columns: Object.freeze([
      'id',
      'account_id',
      'source',
      'value_cents',
      'low_cents',
      'high_cents',
      'as_of_date',
      'comps_json',
      'notes',
      'created_at',
    ]),
  },
  {
    name: 'credit_scores',
    columns: Object.freeze([
      'id',
      'as_of_date',
      'score',
      'bureau',
      'model',
      'source',
      'notes',
      'created_at',
      'updated_at',
    ]),
  },
  {
    name: 'credit_factors',
    columns: Object.freeze([
      'id',
      'as_of_date',
      'bureau',
      'on_time_payment_pct',
      'oldest_account_months',
      'average_account_months',
      'hard_inquiries_2y',
      'derogatory_marks',
      'notes',
      'created_at',
      'updated_at',
    ]),
  },
  {
    name: 'scheduled_payments',
    columns: Object.freeze([
      'id',
      'name',
      'direction',
      'amount_cents',
      'frequency',
      'first_date',
      'end_date',
      'replaces_key',
      'created_at',
      'updated_at',
    ]),
  },
  {
    name: 'hidden_recurring',
    columns: Object.freeze(['key', 'name', 'created_at']),
  },
  {
    name: 'loan_details',
    columns: Object.freeze([
      'account_id',
      'bank_rate_percent',
      'bank_rate_type',
      'bank_payment_cents',
      'bank_next_due_date',
      'bank_original_cents',
      'bank_term_months',
      'bank_updated_at',
      'own_rate_percent',
      'own_payment_cents',
      'own_escrow_cents',
      'updated_at',
    ]),
  },
]);

const PORTABLE_TABLE_MAP = new Map(
  PORTABLE_TABLES.map((t) => [t.name, { name: t.name, columns: t.columns, columnSet: new Set(t.columns) }])
);

export class BackupError extends Error {
  constructor(code, statusCode, message) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function scryptAsync(passphrase, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, keylen, options, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function pbkdf2Async(passphrase, salt, iterations, keylen) {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(passphrase, salt, iterations, keylen, 'sha256', (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function tableExists(db, name) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function tableColumns(db, allowListedName) {
  return db
    .prepare(`PRAGMA table_info("${allowListedName}")`)
    .all()
    .map((c) => c.name);
}

function normalizeSqlValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function toUint8View(buf) {
  return buf instanceof Uint8Array
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);
}

export async function gzipBytes(bytes) {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const writePromise = writer.write(toUint8View(bytes)).then(() => writer.close());
  writePromise.catch(() => {});
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += chunk.length;
      chunks.push(chunk);
    }
    await writePromise;
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

export async function gunzipBytesWithCap(bytes, maxBytes = MAX_PORTABLE_UNCOMPRESSED_BYTES) {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const writePromise = writer.write(toUint8View(bytes)).then(() => writer.close());
  writePromise.catch(() => {});
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors.
        }
        try {
          await writer.abort();
        } catch {
          // Ignore abort errors.
        }
        throw new BackupError(
          'BACKUP_TOO_LARGE',
          413,
          'Backup file expands beyond the maximum allowed size.'
        );
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    await writePromise;
  } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

export function validatePortableSnapshot(snapshot) {
  if (!isPlainObject(snapshot) || snapshot.format !== PORTABLE_FORMAT || !isPlainObject(snapshot.tables)) {
    throw new BackupError('INVALID_BACKUP', 400, 'This file is not a valid portable dashboard backup.');
  }
  if (snapshot.migrations !== undefined && snapshot.migrations !== null) {
    if (!Array.isArray(snapshot.migrations) || snapshot.migrations.some((m) => typeof m !== 'string')) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This backup file is damaged and cannot be restored.');
    }
  }
  for (const tableName of Object.keys(snapshot.tables)) {
    const spec = PORTABLE_TABLE_MAP.get(tableName);
    if (!spec) {
      throw new BackupError('INVALID_BACKUP', 400, 'This backup contains unrecognized data and cannot be restored.');
    }
    const rows = snapshot.tables[tableName];
    if (!Array.isArray(rows)) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This backup file is damaged and cannot be restored.');
    }
    for (const row of rows) {
      if (!isPlainObject(row)) {
        throw new BackupError('CORRUPT_BACKUP', 400, 'This backup file is damaged and cannot be restored.');
      }
      for (const col of Object.keys(row)) {
        if (!spec.columnSet.has(col)) {
          throw new BackupError('INVALID_BACKUP', 400, 'This backup contains unrecognized fields and cannot be restored.');
        }
      }
    }
  }
  for (const reqTable of REQUIRED_PORTABLE_TABLES) {
    if (!Array.isArray(snapshot.tables[reqTable])) {
      throw new BackupError('INVALID_BACKUP', 400, 'This file is not a valid portable dashboard backup.');
    }
  }
  return snapshot;
}

export async function encodePortablePayload(snapshot) {
  validatePortableSnapshot(snapshot);
  const rawJson = Buffer.from(JSON.stringify(snapshot), 'utf8');
  if (rawJson.length > MAX_PORTABLE_UNCOMPRESSED_BYTES) {
    throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup data is too large to export here.');
  }
  const compressed = await gzipBytes(rawJson);
  if (compressed.length > MAX_BACKUP_BYTES) {
    throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to download here.');
  }
  return compressed;
}

export async function decodePortablePayload(gzipBuf) {
  const jsonBytes = await gunzipBytesWithCap(gzipBuf, MAX_PORTABLE_UNCOMPRESSED_BYTES);
  let snapshot;
  try {
    snapshot = JSON.parse(jsonBytes.toString('utf8'));
  } catch {
    throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
  }
  return validatePortableSnapshot(snapshot);
}

function cleanPassphrase(passphrase) {
  const clean = typeof passphrase === 'string' ? passphrase.trim() : '';
  if (clean.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupError(
      'INVALID_PASSPHRASE',
      400,
      `Choose a passphrase of at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    );
  }
  return clean;
}

const scryptKey = (passphrase, salt) =>
  scryptAsync(passphrase, salt, KEY_BYTES, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM });

/**
 * Makes the key for `encryptEnvelope`'s `derived` option once, for backups that
 * run with nobody there to type the passphrase. The files open with the
 * passphrase like any other; each still gets its own random IV.
 */
export async function deriveBackupKey(passphrase) {
  const salt = crypto.randomBytes(SALT_BYTES);
  return { salt, key: await scryptKey(cleanPassphrase(passphrase), salt) };
}

/**
 * Encrypts a binary payload into the `PFDBKP01` envelope using either
 * `pbkdf2-sha256` (600,000 iterations, default for `pfd-backup-json-v2` and
 * WebCrypto-compatible) or `scrypt` (`N=32768, r=8, p=1, maxmem=64 MiB`,
 * default for `pfd-backup-v1` SQLite backups) + AES-256-GCM with the magic,
 * length, and header JSON authenticated as AAD.
 */
export async function encryptEnvelope(
  payloadBytes,
  passphrase,
  {
    format = SQLITE_FORMAT,
    kdf,
    iterations,
    compression = null,
    appVersion = null,
    createdAt,
    mode = null,
    derived = null,
  } = {}
) {
  const cleanPass = derived ? null : cleanPassphrase(passphrase);
  const effectiveKdf = derived ? 'scrypt' : kdf || (format === PORTABLE_FORMAT ? 'pbkdf2-sha256' : 'scrypt');
  const salt = derived ? derived.salt : crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);

  let key;
  let kdfHeader;
  if (effectiveKdf === 'pbkdf2-sha256') {
    const iter = Number(iterations ?? DEFAULT_PBKDF2_ITERATIONS);
    if (!Number.isInteger(iter) || iter < MIN_PBKDF2_ITERATIONS || iter > MAX_PBKDF2_ITERATIONS) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'Invalid encryption iteration count.');
    }
    key = await pbkdf2Async(cleanPass, salt, iter, KEY_BYTES);
    kdfHeader = { kdf: 'pbkdf2-sha256', iterations: iter };
  } else if (effectiveKdf === 'scrypt') {
    key = derived ? derived.key : await scryptKey(cleanPass, salt);
    kdfHeader = { kdf: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P };
  } else {
    throw new BackupError('CORRUPT_BACKUP', 400, 'Unsupported backup key derivation algorithm.');
  }

  const header = {
    format,
    cipher: 'aes-256-gcm',
    ...kdfHeader,
    salt: salt.toString('base64url'),
    iv: iv.toString('base64url'),
    appVersion: appVersion || null,
    createdAt: createdAt || new Date().toISOString(),
    ...(compression ? { compression } : {}),
    ...(mode === 'real' || mode === 'sandbox' ? { mode } : {}),
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBytes.length, 0);
  const aad = Buffer.concat([BACKUP_MAGIC, lenBuf, headerBytes]);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(payloadBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([aad, tag, ciphertext]);
}

/**
 * Exports allow-listed financial data from a SQLite or Durable Object DB handle
 * into a portable `pfd-backup-json-v2` object (never includes auth/session/settings rows).
 */
export function exportPortableSnapshot(db, { appVersion = null, mode = null, createdAt = null } = {}) {
  const migrations = tableExists(db, 'schema_migrations')
    ? db.prepare('SELECT name FROM schema_migrations ORDER BY name ASC').pluck().all()
    : [];

  const tables = {};
  for (const spec of PORTABLE_TABLES) {
    if (!tableExists(db, spec.name)) continue;
    const liveCols = new Set(tableColumns(db, spec.name));
    const selectCols = spec.columns.filter((c) => liveCols.has(c));
    if (selectCols.length === 0) {
      tables[spec.name] = [];
      continue;
    }
    const colsSql = selectCols.map((c) => `"${c}"`).join(', ');
    tables[spec.name] = db.prepare(`SELECT ${colsSql} FROM "${spec.name}"`).all();
  }

  return {
    format: PORTABLE_FORMAT,
    appVersion: appVersion || null,
    mode: mode === 'real' || mode === 'sandbox' ? mode : null,
    createdAt: createdAt || new Date().toISOString(),
    migrations,
    tables,
  };
}

/**
 * Gzip-compresses and encrypts a `pfd-backup-json-v2` snapshot into `PFDBKP01`
 * (defaults to WebCrypto-compatible `pbkdf2-sha256` with 600,000 iterations).
 */
export async function encryptPortableSnapshot(
  snapshot,
  passphrase,
  { appVersion = null, createdAt = null, mode = null, kdf = 'pbkdf2-sha256', iterations } = {}
) {
  const cleanPass = typeof passphrase === 'string' ? passphrase.trim() : '';
  if (cleanPass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupError(
      'INVALID_PASSPHRASE',
      400,
      `Choose a passphrase of at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    );
  }
  const compressed = await encodePortablePayload(snapshot);
  const effectiveMode = mode === 'real' || mode === 'sandbox' ? mode : snapshot.mode;
  const effectiveCreatedAt = createdAt || snapshot.createdAt || new Date().toISOString();
  const effectiveVersion = appVersion ?? snapshot.appVersion ?? null;
  const envelope = await encryptEnvelope(compressed, cleanPass, {
    format: PORTABLE_FORMAT,
    kdf,
    iterations,
    compression: 'gzip',
    appVersion: effectiveVersion,
    createdAt: effectiveCreatedAt,
    mode: effectiveMode,
  });
  if (envelope.length > MAX_BACKUP_BYTES) {
    throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to download here.');
  }
  return envelope;
}

/**
 * Decrypts a `PFDBKP01` envelope (`pfd-backup-v1` SQLite or `pfd-backup-json-v2`
 * portable JSON, supporting both `pbkdf2-sha256` and `scrypt`) or recognizes a
 * raw unencrypted SQLite `.db` buffer.
 */
export async function decryptBackupEnvelope(rawBuf, passphrase = '') {
  if (!rawBuf || typeof rawBuf.byteLength !== 'number') {
    throw new BackupError('INVALID_BACKUP', 400, 'This file is not a valid dashboard backup.');
  }
  if (rawBuf.byteLength < 16) {
    throw new BackupError('INVALID_BACKUP', 400, 'This file is not a valid dashboard backup.');
  }
  if (rawBuf.byteLength > MAX_BACKUP_BYTES) {
    throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file is too large to restore here.');
  }
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);

  if (buf.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    const headerLen = buf.readUInt32BE(BACKUP_MAGIC.length);
    const headerStart = BACKUP_MAGIC.length + 4;
    const tagStart = headerStart + headerLen;
    const dataStart = tagStart + TAG_BYTES;
    if (headerLen === 0 || headerLen > MAX_HEADER_BYTES || buf.length <= dataStart) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    }

    let header;
    try {
      header = JSON.parse(buf.subarray(headerStart, tagStart).toString('utf8'));
    } catch {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    }
    if (
      !header ||
      (header.format !== SQLITE_FORMAT && header.format !== PORTABLE_FORMAT) ||
      header.cipher !== 'aes-256-gcm' ||
      (header.kdf !== 'scrypt' && header.kdf !== 'pbkdf2-sha256') ||
      typeof header.salt !== 'string' ||
      typeof header.iv !== 'string'
    ) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    }

    let N = 0;
    let r = 0;
    let p = 0;
    let iterations = 0;
    if (header.kdf === 'scrypt') {
      N = Number(header.N);
      r = Number(header.r);
      p = Number(header.p);
      if (!Number.isInteger(N) || N < 1024 || N > 65536 || (N & (N - 1)) !== 0) {
        throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
      }
      if (!Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 8) {
        throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
      }
      if (128 * N * r > SCRYPT_MAXMEM || 128 * N * r * p > SCRYPT_MAXMEM) {
        throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
      }
    } else {
      iterations = Number(header.iterations);
      if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
        throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
      }
    }

    const saltBuf = Buffer.from(header.salt, 'base64url');
    const ivBuf = Buffer.from(header.iv, 'base64url');
    if (saltBuf.length !== SALT_BYTES || ivBuf.length !== IV_BYTES) {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    }

    const cleanPass = typeof passphrase === 'string' ? passphrase.trim() : '';
    if (!cleanPass) {
      throw new BackupError(
        'PASSPHRASE_REQUIRED',
        400,
        'This backup is encrypted. Enter its passphrase to open it.'
      );
    }

    let key;
    try {
      key =
        header.kdf === 'pbkdf2-sha256'
          ? await pbkdf2Async(cleanPass, saltBuf, iterations, KEY_BYTES)
          : await scryptAsync(cleanPass, saltBuf, KEY_BYTES, {
              N,
              r,
              p,
              maxmem: SCRYPT_MAXMEM,
            });
    } catch {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    }
    const aad = buf.subarray(0, tagStart);
    const tagBuf = buf.subarray(tagStart, dataStart);
    const ciphertext = buf.subarray(dataStart);

    let plaintext;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, ivBuf);
      decipher.setAAD(aad);
      decipher.setAuthTag(tagBuf);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new BackupError('WRONG_PASSPHRASE', 400, 'Wrong passphrase, or the backup file is damaged.');
    }

    if (header.format === SQLITE_FORMAT) {
      if (
        plaintext.length < SQLITE_MAGIC.length ||
        !plaintext.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)
      ) {
        throw new BackupError('CORRUPT_BACKUP', 400, 'This backup file is damaged and cannot be restored.');
      }
      return { kind: 'sqlite', encrypted: true, sqliteBytes: plaintext, header };
    }

    // PORTABLE_FORMAT (`pfd-backup-json-v2`)
    let jsonBytes = plaintext;
    if (header.compression === 'gzip') {
      jsonBytes = await gunzipBytesWithCap(plaintext, MAX_PORTABLE_UNCOMPRESSED_BYTES);
    } else if (header.compression !== undefined && header.compression !== null && header.compression !== 'none') {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    } else if (jsonBytes.length > MAX_PORTABLE_UNCOMPRESSED_BYTES) {
      throw new BackupError('BACKUP_TOO_LARGE', 413, 'Backup file exceeds the maximum allowed size.');
    }

    let snapshot;
    try {
      snapshot = JSON.parse(jsonBytes.toString('utf8'));
    } catch {
      throw new BackupError('CORRUPT_BACKUP', 400, 'This encrypted backup file is damaged.');
    }
    validatePortableSnapshot(snapshot);
    return { kind: 'portable', encrypted: true, snapshot, header };
  }

  if (buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    return { kind: 'sqlite', encrypted: false, sqliteBytes: buf, header: null };
  }

  throw new BackupError('INVALID_BACKUP', 400, 'This file is not a valid dashboard backup.');
}

/**
 * Validates a portable snapshot against the running version and migrations,
 * and returns a safe preview summary matching `inspectSqliteBackupFile` plus `portable: true`.
 */
export function inspectPortableSnapshot(
  snapshot,
  {
    currentVersion = null,
    currentMode = null,
    knownMigrations = null,
    liveConnections = [],
    encrypted = true,
    header = null,
    fallbackCreatedAt = null,
  } = {}
) {
  validatePortableSnapshot(snapshot);

  const backupVersion = header?.appVersion || snapshot.appVersion || null;
  if (backupVersion && currentVersion && compareVersions(backupVersion, currentVersion) > 0) {
    throw new BackupError(
      'NEWER_VERSION',
      409,
      `This backup was made by dashboard version ${backupVersion}, which is newer than this version (${currentVersion}). Update the dashboard before restoring it.`
    );
  }
  if (knownMigrations && Array.isArray(snapshot.migrations)) {
    const knownSet = knownMigrations instanceof Set ? knownMigrations : new Set(knownMigrations);
    for (const mig of snapshot.migrations) {
      if (!knownSet.has(mig)) {
        throw new BackupError(
          'NEWER_VERSION',
          409,
          'This backup was made by a newer version of the dashboard. Update the dashboard before restoring it.'
        );
      }
    }
  }

  const connectionsRows = snapshot.tables.connections;
  const accountsRows = snapshot.tables.accounts;
  const transactionsRows = snapshot.tables.transactions;
  const manualEntriesRows = snapshot.tables.manual_entries || [];
  const propertyProfilesRows = snapshot.tables.property_profiles || [];
  const creditScoresRows = snapshot.tables.credit_scores || [];

  let firstDate = null;
  let lastDate = null;
  for (const tx of transactionsRows) {
    if (typeof tx.date !== 'string' || !tx.date) continue;
    if (firstDate === null || tx.date < firstDate) firstDate = tx.date;
    if (lastDate === null || tx.date > lastDate) lastDate = tx.date;
  }

  const backupKeys = new Set(
    connectionsRows.map((c) => `${c.provider}\0${c.provider_item_id}`)
  );
  const preserved = liveConnections.filter(
    (c) => !backupKeys.has(`${c.provider}\0${c.provider_item_id}`)
  );

  let backupMode =
    header?.mode === 'real' || header?.mode === 'sandbox'
      ? header.mode
      : snapshot.mode === 'real' || snapshot.mode === 'sandbox'
        ? snapshot.mode
        : null;
  if (!backupMode && connectionsRows.length > 0) {
    const envs = new Set(connectionsRows.map((c) => c.environment));
    if (envs.has('sandbox') && !envs.has('production')) backupMode = 'sandbox';
    else if (envs.has('production') && !envs.has('sandbox')) backupMode = 'real';
  }
  const modeMismatch = Boolean(backupMode && currentMode && backupMode !== currentMode);

  return {
    portable: true,
    encrypted: Boolean(encrypted),
    appVersion: backupVersion,
    createdAt: header?.createdAt || snapshot.createdAt || fallbackCreatedAt || null,
    backupMode,
    currentMode: currentMode || null,
    modeMismatch,
    accountsCount: accountsRows.length,
    transactionsCount: transactionsRows.length,
    connectionsCount: connectionsRows.length,
    manualEntriesCount: manualEntriesRows.length,
    propertiesCount: propertyProfilesRows.length,
    creditScoresCount: creditScoresRows.length,
    firstDate,
    lastDate,
    preservedConnectionsCount: preserved.length,
    preservedConnectionNames: preserved.map((c) => c.institution_name || 'Connected bank'),
  };
}

/**
 * Atomically restores a validated `pfd-backup-json-v2` snapshot into `db`
 * using `db.transaction(...)` (compatible with both `better-sqlite3` and
 * Cloudflare Durable Objects `ctx.storage.transactionSync`).
 *
 * Never modifies `schema_migrations`, `web_sessions`, `mcp_oauth_*`,
 * `mcp_api_token_usage`, or `cf_settings`.
 */
export function restorePortableSnapshot(
  db,
  snapshot,
  { nowMs = Date.now(), preserveLiveConnections = true } = {}
) {
  validatePortableSnapshot(snapshot);

  // Ensure `ui_settings` exists (it is created lazily outside migrations).
  db.exec(`CREATE TABLE IF NOT EXISTS ui_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // Pre-compute live table columns strictly for allow-listed tables present in `db`.
  const liveTableCols = new Map();
  for (const spec of PORTABLE_TABLES) {
    if (tableExists(db, spec.name)) {
      liveTableCols.set(spec.name, new Set(tableColumns(db, spec.name)));
    }
  }

  const runRestore = db.transaction(() => {
    const liveConns =
      preserveLiveConnections && liveTableCols.has('connections')
        ? db.prepare('SELECT * FROM connections ORDER BY id ASC').all()
        : [];

    // Close unfinished link sessions and clear any link/public tokens without calling Plaid.
    if (tableExists(db, 'link_sessions')) {
      db.prepare(
        `UPDATE link_sessions
            SET status = CASE WHEN status IN ('pending', 'exchanging') THEN 'expired' ELSE status END,
                finished_at = CASE WHEN status IN ('pending', 'exchanging') THEN COALESCE(finished_at, datetime('now')) ELSE finished_at END,
                link_token = NULL,
                hosted_url = NULL,
                public_token = NULL`
      ).run();
    }

    // Delete existing portable rows in strict child-before-parent order.
    for (let i = PORTABLE_TABLES.length - 1; i >= 0; i -= 1) {
      const name = PORTABLE_TABLES[i].name;
      if (!liveTableCols.has(name)) continue;
      db.prepare(`DELETE FROM "${name}"`).run();
    }

    // Insert restored rows in strict parent-before-child order preserving PKs.
    for (const spec of PORTABLE_TABLES) {
      const rows = snapshot.tables[spec.name];
      if (!rows || rows.length === 0) continue;
      const liveCols = liveTableCols.get(spec.name);
      if (!liveCols) continue;

      const stmtCache = new Map();
      for (const row of rows) {
        const cols = spec.columns.filter(
          (c) => liveCols.has(c) && Object.prototype.hasOwnProperty.call(row, c)
        );
        if (cols.length === 0) continue;
        const sig = cols.join(',');
        let stmt = stmtCache.get(sig);
        if (!stmt) {
          const colsSql = cols.map((c) => `"${c}"`).join(', ');
          const placeholders = cols.map(() => '?').join(', ');
          stmt = db.prepare(`INSERT INTO "${spec.name}" (${colsSql}) VALUES (${placeholders})`);
          stmtCache.set(sig, stmt);
        }
        stmt.run(...cols.map((c) => normalizeSqlValue(row[c])));
      }
    }

    // Preserve any live connections absent from the backup with reset sync cursors.
    let preservedConnectionsCount = 0;
    if (preserveLiveConnections && liveConns.length > 0 && liveTableCols.has('connections')) {
      const connLiveCols = liveTableCols.get('connections');
      const existingConns = db
        .prepare('SELECT provider, provider_item_id FROM connections')
        .all();
      const backupKeys = new Set(
        existingConns.map((c) => `${c.provider}\0${c.provider_item_id}`)
      );

      const candidateCols = [
        'provider',
        'environment',
        'provider_item_id',
        'access_token',
        'institution_id',
        'institution_name',
        'nickname',
        'sync_cursor',
        'last_synced_at',
        'status',
        'last_error_code',
        'last_error_message',
        'created_at',
        'liabilities_status',
        'liabilities_error',
        'liabilities_updated_at',
        'plaid_client',
        'investments_status',
      ].filter((c) => connLiveCols.has(c));

      const colsSql = candidateCols.map((c) => `"${c}"`).join(', ');
      const placeholders = candidateCols.map(() => '?').join(', ');
      const insertConn = db.prepare(`INSERT INTO "connections" (${colsSql}) VALUES (${placeholders})`);
      const fallbackCreated = new Date(nowMs).toISOString().replace('T', ' ').slice(0, 19);

      for (const c of liveConns) {
        const key = `${c.provider}\0${c.provider_item_id}`;
        if (backupKeys.has(key)) continue;
        const values = candidateCols.map((col) => {
          if (col === 'sync_cursor' || col === 'last_synced_at' || col === 'last_error_code' || col === 'last_error_message') {
            return null;
          }
          if (col === 'status') return c.status || 'active';
          if (col === 'created_at') return c.created_at || fallbackCreated;
          return normalizeSqlValue(c[col]);
        });
        insertConn.run(...values);
        backupKeys.add(key);
        preservedConnectionsCount += 1;
      }
    }

    const accountsCount = db.prepare('SELECT COUNT(*) FROM accounts').pluck().get();
    const transactionsCount = db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
    const connectionsCount = db.prepare('SELECT COUNT(*) FROM connections').pluck().get();
    const prodCountsByClient = liveTableCols.get('connections')?.has('plaid_client')
      ? db
          .prepare(
            `SELECT plaid_client, COUNT(*) AS cnt
               FROM connections
              WHERE provider = 'plaid' AND environment = 'production' AND plaid_client IS NOT NULL
              GROUP BY plaid_client`
          )
          .all()
      : [];

    return {
      accountsCount,
      transactionsCount,
      connectionsCount,
      preservedConnectionsCount,
      prodCountsByClient,
    };
  });

  return runRestore();
}

/**
 * Registers the optional `/api/backups/*` route group (D12).
 * Flat `app.get` / `app.post` handlers only, always `Cache-Control: no-store`.
 */
export function createBackupRoutes({ backupsService }) {
  const sendError = (res, err, next) => {
    if (err instanceof BackupError) {
      return res.status(err.statusCode).json({ ok: false, code: err.code, error: err.message });
    }
    if (err?.code === 'LINK_IN_PROGRESS') {
      return res.status(409).json({
        ok: false,
        code: 'LINK_IN_PROGRESS',
        error: err.message,
        ...(err.until ? { until: err.until } : {}),
      });
    }
    return next(err);
  };

  return (app) => {
    app.get('/api/backups', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        res.json(backupsService.list());
      } catch (err) {
        sendError(res, err, next);
      }
    });

    app.post('/api/backups/download', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await backupsService.download(req, req.body ?? {});
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
        if (result.clientEncrypt) {
          res.setHeader('X-Backup-Client-Encrypt', 'true');
          res.setHeader('X-Backup-Encrypted', 'false');
          if (result.appVersion) res.setHeader('X-Backup-App-Version', String(result.appVersion));
          if (result.createdAt) res.setHeader('X-Backup-Created-At', String(result.createdAt));
          if (result.mode) res.setHeader('X-Backup-Mode', String(result.mode));
        } else {
          res.setHeader('X-Backup-Encrypted', result.encrypted ? 'true' : 'false');
        }
        res.status(200).send(result.bytes);
      } catch (err) {
        sendError(res, err, next);
      }
    });

    app.post('/api/backups/inspect', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await backupsService.inspect(req, req.body ?? {});
        res.json(result);
      } catch (err) {
        sendError(res, err, next);
      }
    });

    app.post('/api/backups/restore', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await backupsService.restore(req, req.body ?? {});
        res.json(result);
      } catch (err) {
        sendError(res, err, next);
      }
    });
  };
}

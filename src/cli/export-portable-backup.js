#!/usr/bin/env node
// Usage: npm run backup:portable -- [--db <path>] [--out <path>] [--mode real|sandbox] [--passphrase-file <path>]
// Exports a local SQLite dashboard database as a cross-platform portable
// encrypted `.pfdbak` backup (`pfd-backup-json-v2`) ready for Cloudflare Workers
// or moving to another computer without spending new Plaid Trial slots.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import {
  MIN_BACKUP_PASSPHRASE_LENGTH,
  encryptPortableSnapshot,
  exportPortableSnapshot,
} from '../services/backupPortable.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const opts = { db: null, out: null, mode: null, passphraseFile: null, help: false };
  const requireValue = (flag, idx) => {
    const val = argv[idx];
    if (val === undefined || val === '' || val.startsWith('-')) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return val;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--db') {
      opts.db = requireValue('--db', ++i);
    } else if (arg.startsWith('--db=')) {
      opts.db = arg.slice('--db='.length);
      if (!opts.db) throw new Error('Missing value for --db.');
    } else if (arg === '--out') {
      opts.out = requireValue('--out', ++i);
    } else if (arg.startsWith('--out=')) {
      opts.out = arg.slice('--out='.length);
      if (!opts.out) throw new Error('Missing value for --out.');
    } else if (arg === '--mode') {
      opts.mode = requireValue('--mode', ++i);
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length);
      if (!opts.mode) throw new Error('Missing value for --mode.');
    } else if (arg === '--passphrase-file') {
      opts.passphraseFile = requireValue('--passphrase-file', ++i);
    } else if (arg.startsWith('--passphrase-file=')) {
      opts.passphraseFile = arg.slice('--passphrase-file='.length);
      if (!opts.passphraseFile) throw new Error('Missing value for --passphrase-file.');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function detectDefaultDbPath() {
  const candidates = [
    process.env.DATABASE_PATH ? path.resolve(process.env.DATABASE_PATH) : null,
    path.join(ROOT_DIR, 'data', 'finance-production.db'),
    path.join(ROOT_DIR, 'data', 'finance.db'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function inferMode(db, dbPath) {
  const base = path.basename(dbPath).toLowerCase();
  if (base.includes('sandbox')) return 'sandbox';
  try {
    const hasConns = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connections'")
      .get();
    if (hasConns) {
      const envs = new Set(db.prepare('SELECT DISTINCT environment FROM connections').pluck().all());
      if (envs.has('sandbox') && !envs.has('production')) return 'sandbox';
      if (envs.has('production') && !envs.has('sandbox')) return 'real';
    }
  } catch {
    // Fall back to real mode.
  }
  return 'real';
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('No interactive terminal. Provide --passphrase-file or set BACKUP_PASSPHRASE.'));
      return;
    }
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput.bind(rl);
    let muted = false;
    rl._writeToOutput = (str) => {
      if (muted) {
        if (str.includes('\n') || str.includes('\r')) process.stdout.write('\n');
        return;
      }
      origWrite(str);
    };
    process.stdout.write(label);
    muted = true;
    rl.question('', (answer) => {
      muted = false;
      rl.close();
      resolve(answer);
    });
  });
}

async function resolvePassphrase(opts) {
  if (opts.passphraseFile) {
    const pass = fs.readFileSync(path.resolve(opts.passphraseFile), 'utf8').trim();
    if (pass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
      throw new Error(`Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`);
    }
    return pass;
  }
  if (typeof process.env.BACKUP_PASSPHRASE === 'string' && process.env.BACKUP_PASSPHRASE.trim()) {
    const pass = process.env.BACKUP_PASSPHRASE.trim();
    if (pass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
      throw new Error(`BACKUP_PASSPHRASE must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`);
    }
    return pass;
  }
  const first = (await promptHidden(`Backup passphrase (min ${MIN_BACKUP_PASSPHRASE_LENGTH} chars): `)).trim();
  if (first.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(`Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`);
  }
  const second = (await promptHidden('Confirm backup passphrase: ')).trim();
  if (first !== second) {
    throw new Error('Passphrases do not match.');
  }
  return first;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: npm run backup:portable -- [--db <path>] [--out <path>] [--mode real|sandbox] [--passphrase-file <path>]'
    );
    return;
  }

  if (opts.mode && opts.mode !== 'real' && opts.mode !== 'sandbox') {
    throw new Error('--mode must be either "real" or "sandbox".');
  }

  const dbPath = opts.db ? path.resolve(opts.db) : detectDefaultDbPath();
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error('Could not find a SQLite database. Specify one with --db <path>.');
  }

  const passphrase = await resolvePassphrase(opts);
  const createdAt = new Date().toISOString();
  const dateStamp = createdAt.slice(0, 10);
  const outPath = opts.out
    ? path.resolve(opts.out)
    : path.resolve(`./finance-portable-backup-${dateStamp}.pfdbak`);

  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let snapshot;
  let mode;
  const appVersion = readPackageVersion();
  try {
    mode = opts.mode || inferMode(db, dbPath);
    snapshot = exportPortableSnapshot(db, { appVersion, mode, createdAt });
  } finally {
    db.close();
  }

  const bytes = await encryptPortableSnapshot(snapshot, passphrase, {
    appVersion,
    mode,
    createdAt,
  });

  const outDir = path.dirname(outPath);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpPath = path.join(outDir, `.${path.basename(outPath)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }

  const tables = snapshot.tables;
  console.log(`Portable encrypted backup written: ${path.basename(outPath)}`);
  console.log(`  Format: ${snapshot.format}`);
  console.log(`  Mode: ${mode}`);
  console.log(`  Size: ${bytes.length} bytes`);
  console.log(`  Connections: ${(tables.connections || []).length}`);
  console.log(`  Accounts: ${(tables.accounts || []).length}`);
  console.log(`  Transactions: ${(tables.transactions || []).length}`);
  console.log(`  Properties: ${(tables.property_profiles || []).length}`);
  console.log(`  Credit scores: ${(tables.credit_scores || []).length}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

/**
 * The watched folder: bank files saved in a folder the person picked (usually
 * Downloads) show up on the Import page, ready to review. Nothing is imported
 * until they say so, and the files themselves are never changed or deleted.
 *
 * The folder is looked at when a page asks, not all the time. Only the names
 * of CSV, QFX, OFX, QBO and PDF files directly inside it are considered, and
 * only files that read as bank files are shown. A PDF is turned into text first
 * (pdfReader.js), and from then on that text stands in for the file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FolderError, checkFolder, plainFsError, soon } from './folders.js';
import { readFile } from './imports.js';
import { createPdfReader } from './pdfReader.js';
import { getUiSetting, setUiSetting } from './uiSettings.js';

const BANK_FILE = /\.(csv|qfx|ofx|qbo|pdf)$/i;
const PDF_FILE = /\.pdf$/i;
const MAX_BYTES = 12 * 1024 * 1024; // as on the Import page
const NEWEST = 100;
const NEWEST_PDFS = 30; // slower to read, and Downloads is full of other PDFs
const STILL_SAVING_MS = 2000;
const SETTING = 'watched-folder';
const MAX_HIDDEN = 400;
const ID = 16;
// Reports > Export CSV: these transactions are already here.
const OWN_EXPORT = 'Date,Account,Description,Merchant,Category,Detailed category,Kind,Amount,Pending';

/** The file's text, as the browser reads a dropped file. null when a PDF is not a statement. */
async function readText(file, pdfs) {
  const bytes = await fs.promises.readFile(file);
  return PDF_FILE.test(file) ? pdfs.read(new Uint8Array(bytes)) : new TextDecoder().decode(bytes);
}
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function readBankFile(filename, content) {
  if (content.startsWith(OWN_EXPORT)) return null;
  try {
    const parsed = readFile({ filename, content });
    if (!parsed.rows.length && !parsed.balance) return null;
    // Bills and receipts have dates and amounts too; a statement also has both balances.
    if (parsed.statement && (parsed.statement.opening_cents == null || parsed.statement.closing_cents == null)) return null;
    const dates = parsed.rows.map((r) => r.date).sort();
    return { bank: parsed.bank ?? null, rows: parsed.rows.length, first_date: dates[0] ?? null, last_date: dates.at(-1) ?? null };
  } catch {
    return null;
  }
}

/** `read()` and `save(folder)` hold the folder's location, or null when off. */
export function createWatchedFolder({ read, save, inDocker = false }) {
  let seen = new Map(); // name -> { stamp, file }, so unchanged files are read once
  let seenFolder = null;
  let scanning = null;

  /** Every bank file in the folder, newest first, and how many other CSVs there are. */
  async function scan(folder) {
    if (seenFolder !== folder) {
      seen = new Map();
      seenFolder = folder;
    }
    const names = (await fs.promises.readdir(folder)).filter((n) => BANK_FILE.test(n) && !n.startsWith('.'));
    const found = [];
    for (const name of names) {
      const st = await fs.promises.lstat(path.join(folder, name)).catch(() => null);
      // Links could point anywhere on this computer, so only real files count.
      if (st?.isFile() && st.size > 0 && st.size <= MAX_BYTES && Math.abs(Date.now() - st.mtimeMs) > STILL_SAVING_MS) found.push({ name, st });
    }
    found.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || a.name.localeCompare(b.name));
    const isPdf = (f) => PDF_FILE.test(f.name);
    const looked = [...found.filter((f) => !isPdf(f)).slice(0, NEWEST), ...found.filter(isPdf).slice(0, NEWEST_PDFS)];
    looked.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || a.name.localeCompare(b.name));
    const next = new Map();
    const pdfs = createPdfReader();
    for (const { name, st } of looked) {
      const stamp = `${st.mtimeMs}|${st.size}|${st.ino}`;
      let known = seen.get(name);
      if (known?.stamp !== stamp) {
        const content = await readText(path.join(folder, name), pdfs).catch(() => undefined);
        if (content === undefined) continue;
        const info = content && readBankFile(name, content);
        known = { stamp, file: info && { sha: sha256(content), filename: name, saved_at: st.mtime.toISOString(), ...info } };
      }
      next.set(name, known);
    }
    pdfs.close();
    seen = next;
    const files = [...next.values()].map((k) => k.file).filter(Boolean);
    return { files, others: next.size - files.length };
  }
  const scanOnce = (folder) => (scanning ??= scan(folder).finally(() => {
    scanning = null;
  }));

  const hidden = (db) => {
    const saved = getUiSetting(db, SETTING)?.hidden;
    return Array.isArray(saved) ? saved : [];
  };

  /** Files not imported yet and not hidden. The same file saved twice counts once. */
  function ready(db, files) {
    const done = new Set(db.prepare('SELECT file_sha256 FROM import_batches').pluck().all());
    const away = new Set(hidden(db));
    const out = [];
    for (const { sha, ...f } of files) {
      const id = sha.slice(0, ID);
      if (done.has(sha) || away.has(id) || out.some((o) => o.id === id)) continue;
      out.push({ id, ...f });
    }
    return out;
  }

  async function find(db, id) {
    const folder = read();
    if (!folder) throw new FolderError('No folder is being watched.');
    const { files } = await scanOnce(folder).catch((err) => {
      throw plainFsError(err);
    });
    const file = typeof id === 'string' ? files.find((f) => f.sha.slice(0, ID) === id) : null;
    if (!file) throw new FolderError('That file is no longer in the folder.', 'FILE_GONE', 404);
    return { folder, file };
  }

  return {
    async choose(folder) {
      save(folder == null ? null : await checkFolder(folder, { inDocker }));
    },

    async view(db) {
      const folder = read();
      if (!folder) return { on: false, files: [], others: 0, error: null };
      const base = { on: true, folder, files: [], others: 0, error: null };
      const slow = new FolderError('That folder is taking too long to open. If it is on a network drive, check the connection.');
      const found = await soon(scanOnce(folder).catch((err) => plainFsError(err)), slow, 10_000);
      return found instanceof FolderError ? { ...base, error: found.message } : { ...base, files: ready(db, found.files), others: found.others };
    },

    /** The file's text, for the same preview a dropped file gets. */
    async open(db, id) {
      const { folder, file } = await find(db, id);
      const pdfs = createPdfReader();
      const content = await readText(path.join(folder, file.filename), pdfs).catch((err) => {
        throw plainFsError(err);
      }).finally(() => pdfs.close());
      if (content == null || sha256(content) !== file.sha) throw new FolderError('That file just changed. Try again.', 'FILE_CHANGED', 409);
      return { filename: file.filename, content };
    },

    async hide(db, id) {
      const { file } = await find(db, id);
      const key = file.sha.slice(0, ID);
      setUiSetting(db, SETTING, { hidden: [...hidden(db).filter((h) => h !== key), key].slice(-MAX_HIDDEN) });
      return { hidden: true };
    },

    /** For Needs attention: the files waiting, or none if the folder is slow or gone. */
    async waiting(db) {
      const folder = read();
      if (!folder) return [];
      const found = await soon(scanOnce(folder), null);
      return found ? ready(db, found.files) : [];
    },
  };
}

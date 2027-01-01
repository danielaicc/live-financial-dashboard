/**
 * The weekly backup: once a week, an encrypted copy of the real data goes into
 * a folder the person picked, such as one their cloud drive keeps safe.
 *
 * The files are ordinary encrypted backups (backups.js) and are restored the
 * same way. Nobody is there to type the passphrase each week, so the key made
 * from it is kept in the app's private settings file; the passphrase itself is
 * never stored. That key opens these backups and nothing else.
 *
 * Only files this feature wrote itself are ever replaced or deleted.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_BACKUP_BYTES, deriveBackupKey, encryptEnvelope } from './backupPortable.js';
import { FolderError, checkFolder, isInside, plainFsError } from './folders.js';
import { localDate } from './localDate.js';

export const BACKUP_FOLDER = 'Finance Dashboard backups';
export const BACKUPS_KEPT = 8;
const DAY = 24 * 60 * 60 * 1000;
const EVERY = 7 * DAY;
const LATE = 9 * DAY; // two quiet days for a drive that is only sometimes plugged in
const TMP_RE = /^\.finance-weekly-backup\.[0-9a-f]{12}\.tmp$/;

const localDay = (ms) => localDate(new Date(ms));

/** Writes a file in one step, so a half-written backup never has a backup's name, and reads it back. */
async function writeWhole(folder, filename, bytes) {
  const tmp = path.join(folder, `.finance-weekly-backup.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    const file = await fs.promises.open(tmp, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    if (!(await fs.promises.readFile(tmp)).equals(bytes)) {
      throw new FolderError('The backup did not save correctly. Check that drive, or choose another folder.', 'FOLDER_BAD_COPY');
    }
    await fs.promises.rename(tmp, path.join(folder, filename));
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * `read()` and `save(value)` hold this feature's settings: null when off.
 * `snapshot()` returns the real data as database bytes, or null if there is none yet.
 */
export function createAutoBackup({ read, save, snapshot, dataDir, appVersion, inDocker = false, now = () => Date.now(), onError = () => {} }) {
  let running = null;

  const isDue = (s) => {
    const last = Date.parse(s.lastAt ?? '');
    // A date ahead of the clock (the clock was wrong once) must not stop backups.
    return !Number.isFinite(last) || now() - last >= EVERY || last - now() > DAY;
  };

  /** Saves one backup and returns what to remember about it. */
  async function writeBackup(s) {
    try {
      // Never recreated here: a missing folder can mean the drive is unplugged,
      // and its place would then be an ordinary folder on this computer.
      if (!(await fs.promises.stat(s.folder)).isDirectory()) throw new FolderError('Choose a folder, not a file.');
      const data = await snapshot().catch(() => {
        throw new FolderError('Your data could not be copied. Check that this computer has free space, then try again.', 'COPY_FAILED');
      });
      if (!data) throw new FolderError('There is nothing to back up yet. Add an account or a bank file first.', 'NOTHING_YET');
      const at = now();
      const bytes = await encryptEnvelope(data, null, {
        derived: { key: Buffer.from(s.key, 'base64url'), salt: Buffer.from(s.salt, 'base64url') },
        appVersion,
        createdAt: new Date(at).toISOString(),
        mode: 'real',
      });
      if (bytes.length > MAX_BACKUP_BYTES) {
        throw new FolderError('Your data is now too large for the app to restore from one backup file (35 MB), so no backup was saved. See docs/HOSTING.md for copying the data folder instead.', 'TOO_LARGE');
      }

      const names = await fs.promises.readdir(s.folder);
      const base = `finance-weekly-backup-${localDay(at)}`;
      let filename = `${base}.pfdbak`;
      // One per day. A file of that name we did not write is someone else's: leave it.
      for (let n = 2; names.includes(filename) && !s.files.includes(filename); n++) filename = `${base}-${n}.pfdbak`;
      await writeWhole(s.folder, filename, bytes);

      const files = [...s.files.filter((f) => f !== filename), filename];
      const old = files.splice(0, Math.max(0, files.length - BACKUPS_KEPT));
      for (const f of [...old, ...names.filter((n) => TMP_RE.test(n))]) {
        await fs.promises.rm(path.join(s.folder, path.basename(f)), { force: true }).catch(() => {});
      }
      return { ...s, files, lastAt: new Date(at).toISOString(), lastBytes: bytes.length, error: null };
    } catch (err) {
      throw plainFsError(err);
    }
  }

  /** One at a time. Remembers the outcome, unless it was turned off or changed meanwhile. */
  function run() {
    running ??= (async () => {
      const s = read();
      if (!s) return null;
      const keep = (next) => {
        const latest = read();
        if (latest && latest.key === s.key && latest.folder === s.folder) save(next);
      };
      try {
        keep(await writeBackup(s));
        return null;
      } catch (err) {
        if (s.error !== err.message) keep({ ...s, error: err.message });
        return err;
      }
    })().finally(() => {
      running = null;
    });
    return running;
  }

  function status() {
    const s = read();
    if (!s) return { on: false, folder_name: BACKUP_FOLDER, kept: BACKUPS_KEPT };
    const last = Date.parse(s.lastAt ?? '');
    return {
      on: true,
      folder: s.folder,
      kept: BACKUPS_KEPT,
      count: s.files.length,
      last_at: s.lastAt,
      last_file: s.files.at(-1) ?? null,
      last_bytes: s.lastBytes,
      next_at: Number.isFinite(last) ? new Date(last + EVERY).toISOString() : null,
      error: s.error,
    };
  }

  return {
    status,

    /** Starts with a backup right away, so a wrong folder shows up now and not in a week. */
    async turnOn({ folder, passphrase }) {
      const picked = await checkFolder(folder, { inDocker });
      const dataReal = await fs.promises.realpath(dataDir).catch(() => path.resolve(dataDir));
      if (isInside(picked, dataReal)) {
        throw new FolderError('That is where the dashboard keeps your data. Choose a folder somewhere else, so one problem cannot take both.', 'FOLDER_IS_DATA');
      }
      const derived = await deriveBackupKey(passphrase);
      await running;
      const target = path.basename(picked) === BACKUP_FOLDER ? picked : path.join(picked, BACKUP_FOLDER);
      try {
        await fs.promises.mkdir(target, { mode: 0o700 });
      } catch (err) {
        if (err?.code !== 'EEXIST') throw plainFsError(err);
      }
      const before = read();
      save(await writeBackup({
        folder: target,
        key: derived.key.toString('base64url'),
        salt: derived.salt.toString('base64url'),
        files: before?.folder === target ? before.files : [],
        lastAt: null,
        lastBytes: null,
        error: null,
      }));
      return status();
    },

    /** Stops the backups. Files already saved stay where they are. */
    turnOff() {
      save(null);
      return status();
    },

    async runNow() {
      if (!read()) throw new FolderError('The weekly backup is turned off.');
      await running;
      const err = await run();
      if (err) throw err;
      return status();
    },

    /** Called every so often: backs up if a week has passed, however long the app was closed. */
    async tick() {
      const s = read();
      if (!s || !isDue(s)) return;
      const err = await run();
      if (err) onError(err.code);
    },

    /** For Needs attention: set only when a backup is overdue and the last try failed. */
    problem() {
      const s = read();
      if (!s?.error) return null;
      const last = Date.parse(s.lastAt ?? '');
      if (Number.isFinite(last) && now() - last < LATE) return null;
      return { last_day: Number.isFinite(last) ? localDay(last) : null, message: s.error };
    },
  };
}

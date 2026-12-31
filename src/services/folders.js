/**
 * Picking folders on the computer that runs the dashboard, for the weekly
 * backup (autoBackup.js) and the watched folder for bank files
 * (watchedFolder.js), and the web routes of both.
 *
 * A web page cannot hand over a folder's location, so the app lists folder
 * names itself. Only names of folders are ever listed, never files, and away
 * from this computer that needs a recent sign-in, like downloading a backup.
 *
 * Node only: Cloudflare and the browser demo have no folders, so they leave
 * these routes out and the pages hide the feature.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BackupError } from './backupPortable.js';

export class FolderError extends Error {
  constructor(message, code = 'FOLDER', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const MAX_LISTED = 500;
const SLOW_MS = 1500; // a sleeping network drive must not hold up a page

/** Resolves to `fallback` when `promise` fails or takes too long. */
export function soon(promise, fallback, ms = SLOW_MS) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, fallback);
    timer.unref?.();
  });
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/** What went wrong with a folder or file, in words that say what to do. */
export function plainFsError(err) {
  if (err instanceof FolderError || err instanceof BackupError) return err;
  const code = err?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENXIO' || code === 'ENODEV' || code === 'EIO') {
    return new FolderError('That folder cannot be found. If it is on a USB or network drive, connect the drive. If it was moved or deleted, choose a folder again.', 'FOLDER_MISSING');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new FolderError('The dashboard is not allowed to use that folder. Choose another one, or allow it in your computer’s privacy settings (on a Mac: System Settings, Privacy & Security, Files and Folders).', 'FOLDER_DENIED');
  }
  if (code === 'ENOSPC' || code === 'EDQUOT') return new FolderError('There is no space left in that folder.', 'FOLDER_FULL');
  return new FolderError('That folder could not be used. Try another one.', 'FOLDER');
}

const isFolder = async (p) => (await fs.promises.stat(p)).isDirectory();

/**
 * Inside a container only folders shared with it outlast an update; anything
 * else is thrown away with the container.
 */
function outlastsContainer(folder) {
  return fs.statSync(folder).dev !== fs.statSync('/').dev;
}

/** The real location of a folder the person chose, or a FolderError. */
export async function checkFolder(folder, { inDocker = false } = {}) {
  if (typeof folder !== 'string' || !folder.trim() || folder.includes('\0') || !path.isAbsolute(folder)) {
    throw new FolderError('Choose a folder.');
  }
  try {
    const real = await fs.promises.realpath(folder);
    if (!(await isFolder(real))) throw new FolderError('Choose a folder, not a file.');
    if (inDocker && !outlastsContainer(real)) {
      throw new FolderError('That folder is inside the container and would be lost at the next update. Choose one that is shared with it.', 'FOLDER_NOT_SHARED');
    }
    return real;
  } catch (err) {
    throw plainFsError(err);
  }
}

/** Whether `child` is `parent` or inside it. */
export function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

async function subfolders(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (out.length >= MAX_LISTED) break;
    if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory() || (e.isSymbolicLink() && (await isFolder(full).catch(() => false)))) out.push({ name: e.name, path: full });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true, sensitivity: 'base' }));
}

/** Good places to start: the usual folders, cloud drives and plugged-in drives. */
async function startingPlaces({ home, inDocker, platform = process.platform, env = process.env }) {
  const found = [];
  const add = async (name, p) => {
    if (p && !found.some((f) => f.path === p) && (await soon(isFolder(p), false, 700))) found.push({ name, path: p });
  };
  if (inDocker) {
    for (const p of ['/backups', '/bank-files']) {
      if ((await soon(isFolder(p), false, 700)) && outlastsContainer(p)) found.push({ name: p.slice(1), path: p });
    }
    return found;
  }
  for (const name of ['Documents', 'Downloads', 'Desktop']) await add(name, path.join(home, name));
  await add('OneDrive', env.OneDrive || path.join(home, 'OneDrive'));
  await add('Dropbox', path.join(home, 'Dropbox'));
  const drives = async (dir, label = (n) => n) => {
    for (const d of await soon(subfolders(dir), [])) await add(label(d.name), d.path);
  };
  if (platform === 'darwin') {
    await add('iCloud Drive', path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs'));
    // "GoogleDrive-me@example.com" is Google Drive.
    await drives(path.join(home, 'Library/CloudStorage'), (n) => n.split('-')[0].replace(/([a-z])([A-Z])/g, '$1 $2'));
    await drives('/Volumes');
  } else if (platform === 'win32') {
    await Promise.all([...'DEFGHIJKLMNOPQRSTUVWXYZ'].map((l) => add(`${l}: drive`, `${l}:\\`)));
  } else {
    const user = path.basename(home);
    await drives(`/media/${user}`);
    await drives(`/run/media/${user}`);
  }
  await add('Home folder', home);
  return found;
}

/** With no path: places to start. With one: the folders inside it. */
export async function browseFolders(folder, { home = os.homedir(), inDocker = false } = {}) {
  if (folder == null || folder === '') {
    return { path: null, name: null, parent: null, folders: await startingPlaces({ home, inDocker }) };
  }
  const real = await checkFolder(folder, { inDocker });
  let folders;
  try {
    folders = await soon(subfolders(real).catch((err) => ({ err })), null, 5000);
  } catch (err) {
    throw plainFsError(err);
  }
  if (folders?.err) throw plainFsError(folders.err);
  if (!folders) throw new FolderError('That folder is taking too long to open. If it is on a network drive, check the connection.', 'FOLDER_SLOW');
  const parent = path.dirname(real);
  // At the top of a drive, or of a shared folder, "back" returns to the starting places.
  const top = parent === real || (inDocker && !outlastsContainer(parent));
  return { path: real, name: path.basename(real) || real, parent: top ? null : parent, folders };
}

/**
 * Web routes. `needsStepUp(req)` says whether this visitor must type the
 * password again first: choosing folders decides where files are written and
 * read on this computer.
 */
export function createFolderRoutes({ db, browse, autoBackup, watchedFolder, needsStepUp }) {
  const stepUp = (req) => {
    if (needsStepUp(req)) throw new FolderError('Please enter your password again to continue.', 'REAUTH_REQUIRED', 403);
  };
  const answer = (fn) => async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await fn(req));
    } catch (err) {
      if (err instanceof FolderError) return res.status(err.status).json({ error: err.message, code: err.code });
      if (err instanceof BackupError) return res.status(err.statusCode).json({ error: err.message, code: err.code });
      return next(err);
    }
  };

  return (app) => {
    app.post('/api/folders/browse', answer((req) => {
      stepUp(req);
      return browse(req.body?.path);
    }));

    app.get('/api/auto-backup', answer(() => autoBackup.status()));
    app.post('/api/auto-backup', answer((req) => {
      stepUp(req);
      return autoBackup.turnOn({ folder: req.body?.folder, passphrase: req.body?.passphrase });
    }));
    app.post('/api/auto-backup/run', answer(() => autoBackup.runNow()));
    app.post('/api/auto-backup/off', answer((req) => {
      stepUp(req);
      return autoBackup.turnOff();
    }));

    app.get('/api/watched-folder', answer(() => watchedFolder.view(db)));
    app.post('/api/watched-folder', answer(async (req) => {
      stepUp(req);
      await watchedFolder.choose(req.body?.folder ?? null);
      return watchedFolder.view(db);
    }));
    app.post('/api/watched-folder/open', answer((req) => watchedFolder.open(db, req.body?.id)));
    app.post('/api/watched-folder/hide', answer((req) => watchedFolder.hide(db, req.body?.id)));
  };
}

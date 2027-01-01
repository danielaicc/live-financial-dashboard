// Pure-Node helpers for the Electron desktop shell. Zero Electron imports so
// every function runs directly in standard `npm test`.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_DESKTOP_PORT = 3000;
export const DEFAULT_DESKTOP_HOST = '127.0.0.1';
export const DESKTOP_GUIDE_URL =
  'https://github.com/danielaicc/live-financial-dashboard/blob/main/docs/DESKTOP.md';
export const RELEASES_URL =
  'https://github.com/danielaicc/live-financial-dashboard/releases';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CLOUD_FOLDER_PATTERNS = [
  { provider: 'OneDrive', re: /(?:^|[\\/])onedrive(?:\s*-\s*[^\\/]+)?(?:[\\/]|$)/i },
  { provider: 'iCloud Drive', re: /(?:library[\\/]mobile documents|com~apple~clouddocs|icloud\s*drive)/i },
  { provider: 'Dropbox', re: /(?:^|[\\/])dropbox(?:\s*\([^\\/]*\))?(?:[\\/]|$)/i },
  { provider: 'Google Drive', re: /(?:cloudstorage[\\/]googledrive-|google\s*drive|my\s*drive)/i },
];

/**
 * Resolves the desktop app's private data folder. Defaults to `<userDataPath>/data`
 * (OS standard app data, outside Desktop/Documents/Downloads/OneDrive/iCloud),
 * with an explicit override via `env.PFD_DATA_DIR`.
 */
export function resolveDesktopDataDir({ userDataPath, env = process.env } = {}) {
  const override = typeof env?.PFD_DATA_DIR === 'string' ? env.PFD_DATA_DIR.trim() : '';
  if (override) {
    return path.resolve(override);
  }
  if (!userDataPath || typeof userDataPath !== 'string' || !userDataPath.trim()) {
    throw new Error('userDataPath is required when PFD_DATA_DIR is not set.');
  }
  return path.join(path.resolve(userDataPath.trim()), 'data');
}

/**
 * Checks whether a data directory (typically a custom `PFD_DATA_DIR` override)
 * appears to sit inside a cloud-synced folder. Returns warning strings.
 */
export function checkDesktopDataDirWarnings(dataDir, { env = process.env } = {}) {
  if (!dataDir || typeof dataDir !== 'string') return [];
  const normalized = path.resolve(dataDir);
  const warnings = [];

  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const val = env?.[key];
    if (typeof val === 'string' && val.trim()) {
      const cloudRoot = path.resolve(val.trim()).toLowerCase();
      const target = normalized.toLowerCase();
      if (target === cloudRoot || target.startsWith(`${cloudRoot}${path.sep}`)) {
        warnings.push(`Data folder "${normalized}" is inside OneDrive. Move it outside cloud-synced folders to protect your database.`);
        return warnings;
      }
    }
  }

  for (const { provider, re } of CLOUD_FOLDER_PATTERNS) {
    if (re.test(normalized)) {
      warnings.push(`Data folder "${normalized}" is inside ${provider}. Move it outside cloud-synced folders to protect your database.`);
      break;
    }
  }
  return warnings;
}

/**
 * Strict origin comparison without `startsWith` prefix spoofing.
 */
export function isSameAppOrigin(rawUrl, appOrigin) {
  if (typeof rawUrl !== 'string' || typeof appOrigin !== 'string') return false;
  if (!rawUrl || !appOrigin || CONTROL_CHAR_RE.test(rawUrl) || CONTROL_CHAR_RE.test(appOrigin)) {
    return false;
  }
  try {
    const target = new URL(rawUrl);
    const app = new URL(appOrigin);
    if (app.protocol !== 'http:' && app.protocol !== 'https:') return false;
    return target.origin === app.origin;
  } catch {
    return false;
  }
}

/**
 * Strict external URL allow-list for `shell.openExternal`.
 * Returns `true` ONLY for valid `http:` or `https:` URLs whose origin differs
 * from `appOrigin`. Rejects `file:`, `javascript:`, `data:`, `vbscript:`,
 * custom protocols, same-origin links, and malformed inputs.
 */
export function isSafeExternalUrl(rawUrl, appOrigin) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!parsed.hostname) return false;

  if (appOrigin !== undefined && appOrigin !== null) {
    if (typeof appOrigin !== 'string' || !appOrigin.trim()) return false;
    let appParsed;
    try {
      appParsed = new URL(appOrigin.trim());
    } catch {
      return false;
    }
    if (parsed.origin === appParsed.origin) return false;
  }

  return true;
}

function tryListen(port, host) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : port;
      server.close((closeErr) => {
        if (closeErr) return reject(closeErr);
        resolve(boundPort);
      });
    });
  });
}

/**
 * Probes `127.0.0.1` starting at `preferredPort` and falls back to an
 * ephemeral free port (`0`) if `preferredPort` is already occupied.
 */
export async function pickAvailablePort(preferredPort = DEFAULT_DESKTOP_PORT, host = DEFAULT_DESKTOP_HOST) {
  const port = Number(preferredPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid preferred port: ${preferredPort}`);
  }
  if (port === 0) {
    return tryListen(0, host);
  }
  try {
    return await tryListen(port, host);
  } catch {
    return tryListen(0, host);
  }
}

/**
 * Resolves the application root directory containing `src/`, `public/`, and `package.json`.
 */
export function resolveAppRoot({ isPackaged = false, resourcesPath = '', desktopDir = '' } = {}) {
  if (isPackaged && resourcesPath) {
    return path.join(resourcesPath, 'app-bundle');
  }
  if (desktopDir) {
    const stagedRoot = path.join(desktopDir, 'app-bundle');
    if (fs.existsSync(path.join(stagedRoot, 'src', 'runtime.js'))) {
      return stagedRoot;
    }
    return path.resolve(desktopDir, '..');
  }
  return process.cwd();
}

/**
 * Starts the real `createRuntime` server bound strictly to loopback (`127.0.0.1`)
 * with `.env` loading disabled by default and an isolated `dataDir`.
 */
export async function startDesktopRuntime({
  dataDir,
  preferredPort = DEFAULT_DESKTOP_PORT,
  host = DEFAULT_DESKTOP_HOST,
  env = process.env,
  loadDotenv = false,
  appRoot,
  createRuntimeImpl,
  runtimeOptions = {},
} = {}) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('dataDir is required to start the desktop runtime.');
  }
  const resolvedDataDir = path.resolve(dataDir.trim());
  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });

  const chosenPort = await pickAvailablePort(preferredPort, host);

  // Build an isolated env copy so desktop runs always bind loopback and keep
  // SQLite inside `dataDir` rather than picking up a stray DATABASE_PATH.
  const runtimeEnv = { ...env };
  delete runtimeEnv.DATABASE_PATH;
  runtimeEnv.HOST = host;
  runtimeEnv.PORT = String(chosenPort);
  runtimeEnv.PFD_INSTALL_METHOD = 'desktop';

  let createRuntime = createRuntimeImpl;
  if (!createRuntime) {
    if (!appRoot) {
      throw new Error('appRoot or createRuntimeImpl is required to start the desktop runtime.');
    }
    const runtimeModuleUrl = pathToFileURL(path.join(appRoot, 'src', 'runtime.js')).href;
    const mod = await import(runtimeModuleUrl);
    createRuntime = mod.createRuntime;
  }

  const runtime = createRuntime({
    env: runtimeEnv,
    loadDotenv: Boolean(loadDotenv),
    dataDir: resolvedDataDir,
    ...(appRoot ? { rootDir: appRoot } : {}),
    ...runtimeOptions,
  });

  const addresses = await runtime.start();
  const actualPort = addresses?.main?.port ?? runtime.addresses?.()?.main?.port ?? chosenPort;
  const origin = `http://${host}:${actualPort}`;

  let stopPromise = null;
  const stop = () => {
    stopPromise ??= Promise.resolve().then(() => runtime.stop());
    return stopPromise;
  };

  return {
    runtime,
    url: origin,
    origin,
    port: actualPort,
    dataDir: resolvedDataDir,
    stop,
  };
}

/**
 * Pure data builder for the System Tray context menu.
 */
export function buildTraySpec({
  url,
  remote = false,
  openAtLogin = false,
  version = '0.0.0',
  handlers = {},
} = {}) {
  return [
    { label: `Personal Finance Dashboard v${version}`, enabled: false },
    { type: 'separator' },
    { label: 'Show Dashboard', click: handlers.showDashboard },
    { label: 'Open in Default Browser', enabled: Boolean(url), click: handlers.openInBrowser },
    // Another dashboard syncs its own banks and has no data folder here.
    ...(remote
      ? []
      : [
          { label: 'Sync Banks Now', click: handlers.syncBanksNow },
          { label: 'Open Data Folder', click: handlers.openDataFolder },
        ]),
    { label: 'Choose Another Dashboard…', click: handlers.chooseDashboard },
    { type: 'separator' },
    {
      label: 'Start at Login',
      type: 'checkbox',
      checked: Boolean(openAtLogin),
      click: handlers.toggleStartAtLogin,
    },
    { label: 'Check for Updates', click: handlers.checkForUpdates },
    { type: 'separator' },
    { label: 'Quit Personal Finance Dashboard', click: handlers.quit },
  ];
}

/**
 * Pure data builder for the native Electron Application Menu.
 */
export function buildMenuSpec({
  url,
  remote = false,
  openAtLogin = false,
  version = '0.0.0',
  platform = process.platform,
  handlers = {},
} = {}) {
  const isMac = platform === 'darwin';
  const appActions = [
    { label: 'Show Dashboard', accelerator: 'CmdOrCtrl+Shift+D', click: handlers.showDashboard },
    { label: 'Open in Default Browser', enabled: Boolean(url), accelerator: 'CmdOrCtrl+O', click: handlers.openInBrowser },
    ...(remote
      ? []
      : [
          { label: 'Sync Banks Now', accelerator: 'CmdOrCtrl+Shift+S', click: handlers.syncBanksNow },
          { label: 'Open Data Folder', click: handlers.openDataFolder },
        ]),
    { label: 'Choose Another Dashboard…', click: handlers.chooseDashboard },
    { type: 'separator' },
    {
      label: 'Start at Login',
      type: 'checkbox',
      checked: Boolean(openAtLogin),
      click: handlers.toggleStartAtLogin,
    },
    { label: 'Check for Updates', click: handlers.checkForUpdates },
    { type: 'separator' },
    {
      label: 'Quit Personal Finance Dashboard',
      accelerator: isMac ? 'Cmd+Q' : 'Ctrl+Q',
      click: handlers.quit,
    },
  ];

  const menu = [];
  if (isMac) {
    menu.push({
      label: 'Personal Finance Dashboard',
      submenu: [
        { role: 'about', label: `About Personal Finance Dashboard v${version}` },
        { type: 'separator' },
        { label: 'Check for Updates', click: handlers.checkForUpdates },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit Personal Finance Dashboard', accelerator: 'Cmd+Q', click: handlers.quit },
      ],
    });
  }

  menu.push({
    label: 'Dashboard',
    submenu: appActions,
  });

  menu.push({
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ],
  });

  menu.push({
    label: 'View',
    submenu: [
      { role: 'reload' },
      { role: 'forceReload' },
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  });

  menu.push({
    label: 'Help',
    submenu: [
      { label: `Version ${version}`, enabled: false },
      { label: 'Desktop Guide', click: handlers.openGuide },
      { label: 'Check for Updates', click: handlers.checkForUpdates },
      ...(remote ? [] : [{ label: 'Open Data Folder', click: handlers.openDataFolder }]),
    ],
  });

  return menu;
}

// Electron main process for Personal Finance Dashboard.
// Hosts the local Express/SQLite server (`src/runtime.js`) on 127.0.0.1 and
// wraps it in a sandboxed desktop window with a system tray icon.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  session,
  shell,
  Tray,
} from 'electron';
import {
  buildMenuSpec,
  buildTraySpec,
  checkDesktopDataDirWarnings,
  DESKTOP_GUIDE_URL,
  isSafeExternalUrl,
  isSameAppOrigin,
  RELEASES_URL,
  resolveAppRoot,
  resolveDesktopDataDir,
  startDesktopRuntime,
} from './lib/launcher.js';
import {
  AddressError,
  findDashboard,
  hasLocalData,
  normalizeDashboardAddress,
  saveChoice,
  startingChoice,
} from './lib/connect.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_SLUG = 'danielaicc/live-financial-dashboard';
const SHUTDOWN_TIMEOUT_MS = 3_000;

function readDesktopVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || app.getVersion() || '0.0.0';
  } catch {
    return app.getVersion() || '0.0.0';
  }
}

function compareVersions(a, b) {
  const toParts = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [toParts(a), toParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

const APP_VERSION = readDesktopVersion();

let mainWindow = null;
let tray = null;
let desktopRuntime = null;
let shown = null; // The dashboard in the window: { origin, remote }.
let connectWindow = null;
let connectState = null;
let resolvedDataDir = null;
let isQuitting = false;
let shutdownStarted = false;
let showedTrayNotice = false;

app.enableSandbox?.();

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

function openExternalSafe(url) {
  const appOrigin = shown?.origin ?? null;
  if (isSafeExternalUrl(url, appOrigin)) {
    void shell.openExternal(url);
    return true;
  }
  return false;
}

function getOpenAtLogin() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return false;
  try {
    return Boolean(app.getLoginItemSettings().openAtLogin);
  } catch {
    return false;
  }
}

function toggleStartAtLogin() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    void dialog.showMessageBox({
      type: 'info',
      title: 'Start at Login',
      message: 'Automatic start at login is managed by your Linux desktop environment.',
      detail: 'Add Personal Finance Dashboard to your desktop session autostart settings to launch it when you sign in.',
    });
    return;
  }
  const nextValue = !getOpenAtLogin();
  try {
    app.setLoginItemSettings({ openAtLogin: nextValue });
  } catch (err) {
    void dialog.showMessageBox({
      type: 'error',
      title: 'Start at Login',
      message: 'Could not update the Start at Login setting.',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  rebuildMenus();
}

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (connectWindow) {
    connectWindow.show();
    connectWindow.focus();
  } else if (shown) {
    createMainWindow();
  }
}

function notifyUser(title, body) {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body }).show();
    }
  } catch {
    // Notifications are optional on desktop environments without a daemon.
  }
}

async function syncBanksNow() {
  const runSyncAll = desktopRuntime?.runtime?.current?.app?.locals?.runSyncAll;
  if (typeof runSyncAll !== 'function') {
    notifyUser('Personal Finance Dashboard', 'Bank sync is not ready yet. Open the dashboard and try again.');
    return;
  }
  try {
    const results = await runSyncAll();
    if (!Array.isArray(results) || results.length === 0) {
      notifyUser('Personal Finance Dashboard', 'No linked bank connections yet. Import CSV/QFX files or link a bank in Banks & sync.');
      return;
    }
    const okCount = results.filter((r) => r?.ok).length;
    const failedCount = results.length - okCount;
    const msg = failedCount === 0
      ? `Synced ${okCount} bank connection${okCount === 1 ? '' : 's'}.`
      : `Synced ${okCount} of ${results.length} connections (${failedCount} need attention).`;
    notifyUser('Personal Finance Dashboard', msg);
  } catch (err) {
    notifyUser('Bank Sync Failed', err instanceof Error ? err.message : String(err));
  }
}

async function openDataFolder() {
  if (!resolvedDataDir) return;
  try {
    fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
    const errMsg = await shell.openPath(resolvedDataDir);
    if (errMsg) {
      void dialog.showMessageBox({
        type: 'warning',
        title: 'Open Data Folder',
        message: 'Could not open the data folder automatically.',
        detail: `${resolvedDataDir}\n\n${errMsg}`,
      });
    }
  } catch (err) {
    void dialog.showMessageBox({
      type: 'error',
      title: 'Open Data Folder',
      message: 'Could not open the data folder.',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

async function checkForUpdates() {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `personal-finance-dashboard-desktop/${APP_VERSION}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`GitHub returned HTTP ${res.status}`);
    }
    const body = await res.json();
    const tag = typeof body?.tag_name === 'string' ? body.tag_name : '';
    const latestVersion = tag.replace(/^v/i, '');
    if (latestVersion && compareVersions(latestVersion, APP_VERSION) > 0) {
      const releaseUrl = `https://github.com/${REPO_SLUG}/releases/tag/${encodeURIComponent(tag)}`;
      const { response } = await dialog.showMessageBox({
        type: 'info',
        title: 'Update Available',
        message: `Personal Finance Dashboard v${latestVersion} is available.`,
        detail: `You are currently running v${APP_VERSION}. Download the latest installer from GitHub Releases and install it over this copy — your private data folder stays untouched.`,
        buttons: ['Download Update', 'Later'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) openExternalSafe(releaseUrl);
      return;
    }
    await dialog.showMessageBox({
      type: 'info',
      title: 'Up to Date',
      message: `You are running the latest version (v${APP_VERSION}).`,
      detail: 'No newer release is available on GitHub right now.',
      buttons: ['OK'],
    });
  } catch {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: 'Check for Updates',
      message: 'Could not check GitHub for updates right now.',
      detail: 'Check your internet connection or open the Releases page in your browser.',
      buttons: ['Open Releases Page', 'Close'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 0) openExternalSafe(RELEASES_URL);
  }
}

function getMenuHandlers() {
  return {
    showDashboard: () => showMainWindow(),
    openInBrowser: () => {
      // An address from our own runtime or one the person chose, never one from a page.
      if (shown) void shell.openExternal(shown.origin);
    },
    syncBanksNow: () => void syncBanksNow(),
    openDataFolder: () => void openDataFolder(),
    chooseDashboard: () => openConnectWindow({ address: shown?.remote ? shown.origin : '' }),
    toggleStartAtLogin: () => toggleStartAtLogin(),
    checkForUpdates: () => void checkForUpdates(),
    openGuide: () => openExternalSafe(DESKTOP_GUIDE_URL),
    quit: () => void gracefulQuit(),
  };
}

function rebuildMenus() {
  const url = shown?.origin ?? null;
  const remote = Boolean(shown?.remote);
  const openAtLogin = getOpenAtLogin();
  const handlers = getMenuHandlers();

  const appMenu = Menu.buildFromTemplate(
    buildMenuSpec({ url, remote, openAtLogin, version: APP_VERSION, platform: process.platform, handlers })
  );
  Menu.setApplicationMenu(appMenu);

  if (tray && !tray.isDestroyed()) {
    const trayMenu = Menu.buildFromTemplate(
      buildTraySpec({ url, remote, openAtLogin, version: APP_VERSION, handlers })
    );
    tray.setContextMenu(trayMenu);
  }
}

function createTray() {
  try {
    const iconName = process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png';
    const iconPath = path.join(__dirname, 'assets', iconName);
    const image = nativeImage.createFromPath(iconPath);
    if (process.platform === 'darwin') {
      image.setTemplateImage(true);
    }
    tray = new Tray(image);
    tray.setToolTip(`Personal Finance Dashboard v${APP_VERSION}`);
    tray.on('click', () => {
      if (process.platform !== 'darwin') {
        showMainWindow();
      }
    });
    tray.on('double-click', () => showMainWindow());
    rebuildMenus();
  } catch {
    tray = null;
  }
}

function createMainWindow() {
  const { origin: appOrigin, remote } = shown;
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 400,
    minHeight: 560,
    title: 'Personal Finance Dashboard',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--pfd-version=${APP_VERSION}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    openExternalSafe(targetUrl);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (isSameAppOrigin(targetUrl, appOrigin)) return;
    event.preventDefault();
    openExternalSafe(targetUrl);
  });

  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (isSameAppOrigin(targetUrl, appOrigin)) return;
    event.preventDefault();
    openExternalSafe(targetUrl);
  });

  win.on('close', (event) => {
    if (isQuitting || mainWindow !== win) return;
    if (remote) {
      // The other dashboard keeps itself up to date, so nothing has to stay running here.
      if (process.platform !== 'darwin') {
        event.preventDefault();
        void gracefulQuit();
      }
      return;
    }
    event.preventDefault();
    win.hide();
    if (!showedTrayNotice) {
      showedTrayNotice = true;
      notifyUser(
        'Personal Finance Dashboard',
        'Still running in the background to keep your banks synced. Use the tray icon to open or quit.'
      );
    }
  });

  win.once('ready-to-show', () => {
    win.show();
    win.focus();
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  if (remote) {
    win.webContents.on('did-fail-load', (_event, code, _text, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3: replaced by another page load.
      openConnectWindow({
        address: appOrigin,
        error: 'Your dashboard did not answer. Check that it is running and that this computer is online, then try again.',
      });
      closeMainWindow();
    });
  }

  win.loadURL(appOrigin).catch(() => {}); // did-fail-load handles it.
  mainWindow = win;
  return win;
}

function closeMainWindow() {
  const win = mainWindow;
  mainWindow = null;
  win?.destroy();
}

/** Asks where the dashboard is: at the first start, from the menu, or when the chosen one does not answer. */
function openConnectWindow({ address = '', error = null } = {}) {
  connectState = { address, error, hasLocalData: hasLocalData(resolvedDataDir) };
  if (connectWindow) {
    connectWindow.reload();
    connectWindow.show();
    connectWindow.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 620,
    height: 760,
    title: 'Personal Finance Dashboard',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'connect-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  connectWindow = win;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (connectWindow !== win) return;
    connectWindow = null;
    // Closed without choosing, and there is no dashboard to go back to.
    if (!mainWindow && !isQuitting) void gracefulQuit();
  });
  void win.loadFile(path.join(__dirname, 'connect.html'));
}

function setUpConnectWindow() {
  // Only the connect window may use these, never a dashboard page.
  const handle = (channel, fn) =>
    ipcMain.handle(channel, async (event, ...args) => {
      if (!connectWindow || event.sender !== connectWindow.webContents) return { ok: false };
      try {
        return await fn(...args);
      } catch (err) {
        return { ok: false, error: err instanceof AddressError ? err.message : null };
      }
    });
  const choose = async (choice) => {
    saveChoice(app.getPath('userData'), choice);
    await openDashboard(choice);
    return { ok: true };
  };
  handle('connect:state', () => connectState);
  handle('connect:here', () => choose({ address: null }));
  handle('connect:address', async (typed) => {
    const fetchImpl = (url, init) => net.fetch(url, init);
    return choose({ address: await findDashboard(normalizeDashboardAddress(typed), { fetchImpl }) });
  });
}

/** Shows the chosen dashboard, starting or stopping the one on this computer as needed. */
async function openDashboard({ address }) {
  closeMainWindow();
  if (address) {
    const running = desktopRuntime;
    desktopRuntime = null;
    await running?.stop();
    shown = { origin: address, remote: true };
  } else {
    try {
      desktopRuntime ??= await startDesktopRuntime({
        dataDir: resolvedDataDir,
        appRoot: resolveAppRoot({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          desktopDir: __dirname,
        }),
        loadDotenv: false,
      });
    } catch (err) {
      await showStartupError(err);
      return;
    }
    shown = { origin: desktopRuntime.origin, remote: false };
  }
  createMainWindow();
  const asked = connectWindow;
  connectWindow = null;
  asked?.destroy();
  if (!tray) createTray();
  rebuildMenus();
}

async function gracefulQuit() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  isQuitting = true;

  if (tray && !tray.isDestroyed()) {
    tray.destroy();
    tray = null;
  }

  const timer = setTimeout(() => {
    app.exit(0);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref?.();

  try {
    await desktopRuntime?.stop?.();
  } catch {
    // Best-effort graceful shutdown; fall through to app.exit(0).
  } finally {
    clearTimeout(timer);
    app.exit(0);
  }
}

async function showStartupError(err) {
  const detail = [
    err instanceof Error ? err.message : String(err),
    '',
    resolvedDataDir ? `Data folder: ${resolvedDataDir}` : null,
    'Your existing financial data was not deleted.',
  ]
    .filter((line) => line !== null)
    .join('\n');

  const buttons = resolvedDataDir
    ? ['Open Data Folder', 'View Desktop Guide', 'Quit']
    : ['View Desktop Guide', 'Quit'];

  const { response } = await dialog.showMessageBox({
    type: 'error',
    title: 'Personal Finance Dashboard Could Not Start',
    message: 'The local dashboard server failed to start.',
    detail,
    buttons,
    defaultId: buttons.length - 1,
    cancelId: buttons.length - 1,
  });

  if (resolvedDataDir && response === 0) {
    await openDataFolder();
  } else if ((resolvedDataDir && response === 1) || (!resolvedDataDir && response === 0)) {
    openExternalSafe(DESKTOP_GUIDE_URL);
  }
  await gracefulQuit();
}

app.on('before-quit', (event) => {
  if (!shutdownStarted) {
    event.preventDefault();
    void gracefulQuit();
  }
});

app.on('window-all-closed', () => {
  // Keep running in the tray so scheduled bank sync continues until explicit Quit.
  if (isQuitting) {
    void gracefulQuit();
  }
});

app.on('activate', () => {
  showMainWindow();
});

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });

    try {
      resolvedDataDir = resolveDesktopDataDir({
        userDataPath: app.getPath('userData'),
        env: process.env,
      });

      const warnings = checkDesktopDataDirWarnings(resolvedDataDir, { env: process.env });
      if (warnings.length > 0) {
        notifyUser('Data Folder Warning', warnings[0]);
      }

      setUpConnectWindow();
      const choice = startingChoice({ userDataPath: app.getPath('userData'), dataDir: resolvedDataDir });
      if (choice) {
        await openDashboard(choice);
      } else {
        openConnectWindow();
        rebuildMenus();
      }
    } catch (err) {
      await showStartupError(err);
    }
  });
}

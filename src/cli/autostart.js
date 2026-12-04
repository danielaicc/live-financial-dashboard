// Plain-Node start-at-login helpers for Personal Finance Dashboard.
// - Windows: creates or removes a per-user Startup shortcut (.lnk) without
//   administrator rights, running `node src/cli/launch.js --no-open`.
// - macOS: manages a user LaunchAgent plist running `node src/cli/launch.js
//   --run-service`, working without a `.env` file and restarting only after a
//   crash (`KeepAlive: { SuccessfulExit: false }`) so Stop really stops.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const MAC_SERVICE_LABEL = 'com.personal-finance-dashboard';
export const WINDOWS_SHORTCUT_NAME = 'Personal Finance Dashboard.lnk';
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const escapeXml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function getMacPlistPath(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_SERVICE_LABEL}.plist`);
}

function joinForPath(base, ...parts) {
  const looksWin = /^[a-zA-Z]:/.test(base) || base.includes('\\');
  return looksWin ? path.win32.join(base, ...parts) : path.join(base, ...parts);
}

export function getWindowsStartupDir({ env = process.env, homeDir = os.homedir() } = {}) {
  const appData = env.APPDATA || joinForPath(homeDir, 'AppData', 'Roaming');
  return joinForPath(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function getWindowsShortcutPath({ env = process.env, homeDir = os.homedir() } = {}) {
  return joinForPath(getWindowsStartupDir({ env, homeDir }), WINDOWS_SHORTCUT_NAME);
}

/**
 * Builds the macOS LaunchAgent plist XML. Runs `launch.js --run-service` so
 * the launcher's single `data/launcher.pid` record is kept in sync, works with
 * no `.env`, and sets `KeepAlive` to `{ SuccessfulExit: false }` so Stop exits
 * cleanly and launchd restarts only after an unexpected crash.
 */
export function buildMacPlist({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  logFile = path.join(rootDir, 'data', 'dashboard.log'),
  label = MAC_SERVICE_LABEL,
} = {}) {
  const launchScript = path.join(rootDir, 'src', 'cli', 'launch.js');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodePath)}</string>
    <string>${escapeXml(launchScript)}</string>
    <string>--run-service</string>
  </array>
  <key>WorkingDirectory</key><string>${escapeXml(rootDir)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${escapeXml(logFile)}</string>
  <key>StandardErrorPath</key><string>${escapeXml(logFile)}</string>
</dict>
</plist>
`;
}

export function getMacDomain(uid = typeof process.getuid === 'function' ? process.getuid() : 0) {
  return `gui/${uid}`;
}

export function isMacServiceLoaded({ uid, run = spawnSync, label = MAC_SERVICE_LABEL } = {}) {
  const res = run('launchctl', ['print', `${getMacDomain(uid)}/${label}`], { stdio: 'pipe', encoding: 'utf8' });
  return !res.error && res.status === 0;
}

export function unloadMacService({ uid, run = spawnSync, label = MAC_SERVICE_LABEL } = {}) {
  const res = run('launchctl', ['bootout', `${getMacDomain(uid)}/${label}`], { stdio: 'pipe', encoding: 'utf8' });
  return !res.error && res.status === 0;
}

export function restartMacService({ uid, run = spawnSync, label = MAC_SERVICE_LABEL } = {}) {
  const res = run('launchctl', ['kickstart', '-k', `${getMacDomain(uid)}/${label}`], { stdio: 'pipe', encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || '').trim();
    throw new Error(`Could not restart the macOS launchd service${detail ? `: ${detail}` : '.'}`);
  }
  return true;
}

const CREATE_SHORTCUT_PS = [
  '$ErrorActionPreference = "Stop"',
  '$ws = New-Object -ComObject WScript.Shell',
  '$s = $ws.CreateShortcut($env:DASHBOARD_SHORTCUT_PATH)',
  '$s.TargetPath = $env:DASHBOARD_TARGET_PATH',
  '$s.Arguments = $env:DASHBOARD_SHORTCUT_ARGS',
  '$s.WorkingDirectory = $env:DASHBOARD_WORKDIR',
  '$s.WindowStyle = 7',
  '$s.Description = "Personal Finance Dashboard"',
  '$s.Save()',
].join('; ');

/** Enables start-at-login for the current user (Windows Startup shortcut or macOS LaunchAgent). */
export async function enableAutostart({
  rootDir = ROOT_DIR,
  nodePath = process.execPath,
  logFile = path.join(rootDir, 'data', 'dashboard.log'),
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  uid,
  fsImpl = fs,
  run = spawnSync,
  stopExisting,
  log = console.log,
} = {}) {
  if (platform === 'win32') {
    const startupDir = getWindowsStartupDir({ env, homeDir });
    const shortcutPath = getWindowsShortcutPath({ env, homeDir });
    fsImpl.mkdirSync(startupDir, { recursive: true });
    const launchScript = joinForPath(rootDir, 'src', 'cli', 'launch.js');
    const res = run(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CREATE_SHORTCUT_PS],
      {
        stdio: 'pipe',
        encoding: 'utf8',
        env: {
          ...env,
          DASHBOARD_SHORTCUT_PATH: shortcutPath,
          DASHBOARD_TARGET_PATH: nodePath,
          DASHBOARD_SHORTCUT_ARGS: `"${launchScript}" --no-open`,
          DASHBOARD_WORKDIR: rootDir,
        },
      }
    );
    if (res.error || res.status !== 0) {
      const detail = (res.stderr || res.stdout || res.error?.message || '').trim();
      const err = new Error(
        `Problem: Could not create the Windows Startup shortcut${detail ? ` (${detail})` : ''}.\n` +
          'What to do: Make sure PowerShell is available and try again.'
      );
      err.code = 'AUTOSTART_FAILED';
      throw err;
    }
    log('Start-at-login is on. The dashboard will start automatically when you sign in to Windows.');
    log(`Startup shortcut: ${shortcutPath}`);
    return { enabled: true, platform: 'win32', path: shortcutPath };
  }

  if (platform === 'darwin') {
    const plistPath = getMacPlistPath(homeDir);
    fsImpl.mkdirSync(path.dirname(plistPath), { recursive: true });
    fsImpl.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(plistPath, buildMacPlist({ rootDir, nodePath, logFile }), 'utf8');

    // Hand off cleanly if the dashboard is already running outside launchd.
    if (typeof stopExisting === 'function') {
      await stopExisting();
    }
    if (isMacServiceLoaded({ uid, run })) {
      unloadMacService({ uid, run });
    }
    const bootRes = run('launchctl', ['bootstrap', getMacDomain(uid), plistPath], { stdio: 'pipe', encoding: 'utf8' });
    if (bootRes.error || bootRes.status !== 0) {
      try {
        fsImpl.rmSync(plistPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
      const detail = (bootRes.stderr || bootRes.stdout || bootRes.error?.message || '').trim();
      const err = new Error(
        `Problem: Could not load the macOS start-at-login service${detail ? ` (${detail})` : ''}.\n` +
          'What to do: Run this command from a normal macOS user session and try again.'
      );
      err.code = 'AUTOSTART_FAILED';
      throw err;
    }
    log('Start-at-login is on. The dashboard is running in the background and will start when you sign in to your Mac.');
    log(`Logs: ${logFile}`);
    return { enabled: true, platform: 'darwin', path: plistPath };
  }

  const err = new Error(
    'Problem: Automatic start-at-login through the launcher is only set up for Windows and macOS.\n' +
      'What to do: On Linux, use systemd or Docker instead — see docs/HOSTING.md.'
  );
  err.code = 'AUTOSTART_UNSUPPORTED';
  throw err;
}

/** Disables start-at-login for the current user (removes Startup shortcut or unloads and removes LaunchAgent). */
export function disableAutostart({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  uid,
  fsImpl = fs,
  run = spawnSync,
  log = console.log,
} = {}) {
  if (platform === 'win32') {
    const shortcutPath = getWindowsShortcutPath({ env, homeDir });
    const existed = fsImpl.existsSync(shortcutPath);
    if (existed) fsImpl.rmSync(shortcutPath, { force: true });
    log(
      existed
        ? 'Start-at-login is off. Removed the Windows Startup shortcut.'
        : 'Start-at-login is already off.'
    );
    return { enabled: false, removed: existed, platform: 'win32', path: shortcutPath };
  }

  if (platform === 'darwin') {
    const plistPath = getMacPlistPath(homeDir);
    const wasLoaded = isMacServiceLoaded({ uid, run });
    if (wasLoaded) unloadMacService({ uid, run });
    const existed = fsImpl.existsSync(plistPath);
    if (existed) fsImpl.rmSync(plistPath, { force: true });
    log(
      wasLoaded || existed
        ? 'Start-at-login is off. The dashboard will no longer start automatically at login.'
        : 'Start-at-login is already off.'
    );
    return { enabled: false, removed: existed, unloaded: wasLoaded, platform: 'darwin', path: plistPath };
  }

  const err = new Error(
    'Problem: Automatic start-at-login through the launcher is only set up for Windows and macOS.\n' +
      'What to do: On Linux, manage the service with systemd or Docker — see docs/HOSTING.md.'
  );
  err.code = 'AUTOSTART_UNSUPPORTED';
  throw err;
}

/** Reports whether start-at-login is currently configured (and loaded on macOS). */
export function getAutostartStatus({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  uid,
  fsImpl = fs,
  run = spawnSync,
} = {}) {
  if (platform === 'win32') {
    const shortcutPath = getWindowsShortcutPath({ env, homeDir });
    return { supported: true, platform: 'win32', enabled: fsImpl.existsSync(shortcutPath), loaded: null, path: shortcutPath };
  }
  if (platform === 'darwin') {
    const plistPath = getMacPlistPath(homeDir);
    return {
      supported: true,
      platform: 'darwin',
      enabled: fsImpl.existsSync(plistPath),
      loaded: isMacServiceLoaded({ uid, run }),
      path: plistPath,
    };
  }
  return { supported: false, platform, enabled: false, loaded: null, path: null };
}

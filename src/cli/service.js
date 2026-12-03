// Usage: npm run service:install    (start the app now and every time the Mac starts)
//        npm run service:uninstall  (stop it and don't start it again)
//        npm run service:status
// Keeps the app running in the background on macOS using launchd, so your
// AI apps can reach your dashboard any time. Logs go to logs/ in this folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT_DIR } from '../config.js';

const LABEL = 'com.personal-finance-dashboard';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const LOG_DIR = path.join(ROOT_DIR, 'logs');
const domain = `gui/${process.getuid()}`;
const command = process.argv[2];

if (process.platform !== 'darwin') {
  console.error('This command is for macOS. On Linux use systemd or Docker instead: see docs/HOSTING.md.');
  process.exit(1);
}

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const launchctl = (...args) => execFileSync('launchctl', args, { stdio: 'pipe' }).toString();
const isLoaded = () => {
  try {
    launchctl('print', `${domain}/${LABEL}`);
    return true;
  } catch {
    return false;
  }
};

if (command === 'install') {
  if (!fs.existsSync(path.join(ROOT_DIR, '.env'))) {
    console.error('No .env file yet. Run ./setup.sh first.');
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    PLIST,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(process.execPath)}</string>
    <string>${xml(path.join(ROOT_DIR, 'src', 'server.js'))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(ROOT_DIR)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(path.join(LOG_DIR, 'app.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(LOG_DIR, 'app.log'))}</string>
</dict>
</plist>
`
  );
  if (isLoaded()) launchctl('bootout', `${domain}/${LABEL}`);
  launchctl('bootstrap', domain, PLIST);
  console.log('The app now runs in the background and starts whenever this Mac starts.');
  console.log(`Logs: ${path.join(LOG_DIR, 'app.log')}`);
  console.log('To update later, run ./update.sh: it restarts the app for you.');
} else if (command === 'restart') {
  if (!isLoaded()) {
    console.log('Not installed as a background service. Start the app with `npm start`.');
  } else {
    launchctl('kickstart', '-k', `${domain}/${LABEL}`);
    console.log('Restarted the background app.');
  }
} else if (command === 'uninstall') {
  if (isLoaded()) launchctl('bootout', `${domain}/${LABEL}`);
  if (fs.existsSync(PLIST)) fs.unlinkSync(PLIST);
  console.log('Stopped. The app will no longer start by itself.');
} else if (command === 'status') {
  console.log(isLoaded() ? 'Running in the background (launchd).' : 'Not installed as a background service.');
  const log = path.join(LOG_DIR, 'app.log');
  if (fs.existsSync(log)) {
    console.log(`\nLast lines of ${log}:`);
    console.log(fs.readFileSync(log, 'utf8').split('\n').slice(-15).join('\n'));
  }
} else {
  console.error('Usage: npm run service:install | service:uninstall | service:restart | service:status');
  process.exit(1);
}

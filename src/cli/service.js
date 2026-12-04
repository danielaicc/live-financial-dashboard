// Usage: npm run service:install    (start the app now and every time the Mac starts)
//        npm run service:uninstall  (stop it and don't start it again)
//        npm run service:status
//        npm run service:restart
// Keeps the app running in the background on macOS using launchd, so your
// AI apps can reach your dashboard any time. Works with or without a .env
// file, shares the launcher's process record, and restarts only after a crash
// so Stop really stops. Logs go to data/dashboard.log (or alongside DATABASE_PATH).
import fs from 'node:fs';
import { disableAutostart, enableAutostart, isMacServiceLoaded, restartMacService } from './autostart.js';
import { resolveLaunchPaths, stop } from './launch.js';

const command = process.argv[2];

if (process.platform !== 'darwin') {
  console.error('This command is for macOS. On Windows use `node src/cli/launch.js --autostart-on`. On Linux use systemd or Docker: see docs/HOSTING.md.');
  process.exit(1);
}

const paths = resolveLaunchPaths();

if (command === 'install') {
  try {
    await enableAutostart({
      rootDir: paths.rootDir,
      logFile: paths.logFile,
      stopExisting: async () => {
        await stop({ log: () => {} });
      },
    });
    console.log('To update later, run ./update.sh: it restarts the app for you.');
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
} else if (command === 'restart') {
  if (!isMacServiceLoaded()) {
    console.log('Not installed as a background service. Start the app with Start Dashboard or `npm start`.');
  } else {
    restartMacService();
    console.log('Restarted the background app.');
  }
} else if (command === 'uninstall') {
  disableAutostart();
  await stop({ log: () => {} });
} else if (command === 'status') {
  console.log(isMacServiceLoaded() ? 'Running in the background (launchd).' : 'Not installed as a background service.');
  if (fs.existsSync(paths.logFile)) {
    console.log(`\nLast lines of ${paths.logFile}:`);
    console.log(fs.readFileSync(paths.logFile, 'utf8').split('\n').slice(-15).join('\n'));
  }
} else {
  console.error('Usage: npm run service:install | service:uninstall | service:restart | service:status');
  process.exit(1);
}

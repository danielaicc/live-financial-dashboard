// Rebuilds better-sqlite3 inside desktop/app-bundle/ for the installed Electron ABI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BUNDLE_DIR = path.join(DESKTOP_DIR, 'app-bundle');

function readElectronVersion(desktopDir = DESKTOP_DIR) {
  const installedPkg = path.join(desktopDir, 'node_modules', 'electron', 'package.json');
  if (fs.existsSync(installedPkg)) {
    return JSON.parse(fs.readFileSync(installedPkg, 'utf8')).version;
  }
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
  const raw = desktopPkg.devDependencies?.electron;
  if (!raw) throw new Error('Could not determine Electron version from desktop/package.json.');
  return String(raw).replace(/^[^0-9]*/, '');
}

export async function rebuildNativeModules({
  bundleDir = DEFAULT_BUNDLE_DIR,
  desktopDir = DESKTOP_DIR,
  electronVersion = readElectronVersion(desktopDir),
  arch = process.env.DESKTOP_ARCH || process.arch,
} = {}) {
  const sqliteDir = path.join(bundleDir, 'node_modules', 'better-sqlite3');
  if (!fs.existsSync(sqliteDir)) {
    throw new Error(`better-sqlite3 not found at ${sqliteDir}. Run "npm run stage" first.`);
  }
  const { rebuild } = await import('@electron/rebuild');
  await rebuild({
    buildPath: bundleDir,
    electronVersion,
    arch,
    onlyModules: ['better-sqlite3'],
    force: true,
  });
  return { bundleDir, electronVersion, arch };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const archArg = process.argv.find((arg) => arg.startsWith('--arch='));
  const arch = archArg ? archArg.slice('--arch='.length) : undefined;
  const result = await rebuildNativeModules(arch ? { arch } : {});
  console.log(`Rebuilt better-sqlite3 for Electron ${result.electronVersion} (${result.arch})`);
}

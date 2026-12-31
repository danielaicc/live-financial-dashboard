// Stages the minimal production app files from the repository root into
// desktop/app-bundle/ so electron-builder can package them cleanly.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REPO_ROOT = path.resolve(DESKTOP_DIR, '..');
const DEFAULT_OUT_DIR = path.join(DESKTOP_DIR, 'app-bundle');

const REQUIRED_PATHS = ['src', 'public', 'package.json', 'package-lock.json'];
const OPTIONAL_PATHS = ['.npmrc'];

function copyEntry(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.cpSync(src, dest, { recursive: true, force: true });
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

/**
 * better-sqlite3 ships one ready-made build per OS and chip, plus the source
 * code to compile it. Keeps only this OS's builds (all chips, because the Mac
 * build packages both), so the installer is smaller and Mac signing never
 * meets Linux or Windows files.
 */
export function pruneSqliteBuilds(outDir, platform = process.platform) {
  const sqliteDir = path.join(outDir, 'node_modules', 'better-sqlite3');
  const buildsDir = path.join(sqliteDir, 'prebuilds');
  const names = fs.readdirSync(buildsDir);
  const kept = names.filter((name) => name.startsWith(`${platform}-`) && name.endsWith('.node'));
  if (kept.length === 0) {
    throw new Error(`better-sqlite3 has no ready-made build for ${platform} in ${buildsDir}.`);
  }
  for (const name of names) {
    if (!kept.includes(name)) fs.rmSync(path.join(buildsDir, name), { recursive: true, force: true });
  }
  for (const sourceDir of ['deps', 'src']) {
    fs.rmSync(path.join(sqliteDir, sourceDir), { recursive: true, force: true });
  }
  return kept.sort();
}

export function stageAppBundle({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir = DEFAULT_OUT_DIR,
  installDeps = true,
  platform = process.platform,
  run = spawnSync,
} = {}) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  for (const rel of REQUIRED_PATHS) {
    const src = path.join(repoRoot, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`Required path missing for desktop staging: ${src}`);
    }
    copyEntry(src, path.join(outDir, rel));
  }

  for (const rel of OPTIONAL_PATHS) {
    const src = path.join(repoRoot, rel);
    if (fs.existsSync(src)) {
      copyEntry(src, path.join(outDir, rel));
    }
  }

  if (installDeps) {
    const npmCmd = platform === 'win32' ? 'npm.cmd' : 'npm';
    const res = run(npmCmd, ['ci', '--omit=dev', '--ignore-scripts'], {
      cwd: outDir,
      stdio: 'inherit',
      shell: platform === 'win32',
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`npm ci --omit=dev failed in ${outDir} (exit code ${res.status ?? 1}).`);
    }
    pruneSqliteBuilds(outDir, platform);
  }

  return {
    outDir,
    copied: [...REQUIRED_PATHS, ...OPTIONAL_PATHS.filter((rel) => fs.existsSync(path.join(outDir, rel)))],
    installedDeps: Boolean(installDeps),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const skipInstall = process.argv.includes('--skip-install');
  const result = stageAppBundle({ installDeps: !skipInstall });
  console.log(`Staged app bundle at ${result.outDir} (${result.installedDeps ? 'with prod dependencies' : 'files only'})`);
}

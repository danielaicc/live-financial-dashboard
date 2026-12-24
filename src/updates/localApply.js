/**
 * Node-only local git updater for self-hosted clones and forks.
 *
 * Works identically for direct clones of `danielaicc/live-financial-dashboard`
 * AND personal forks (without requiring a manual `upstream` git remote):
 * - Fetches the published release tag directly from the parent repo URL in package.json.
 * - Refuses safely if tracked app files have uncommitted edits.
 * - Saves a SQLite backup before merging.
 * - Tries fast-forward merge first, then clean merge for forks with personal-only files,
 *   aborting automatically on any conflict so the repo is never left broken.
 * - Runs `npm ci --omit=dev` using the running Node binary's PATH so native addons
 *   (like better-sqlite3 on Node 22 LaunchAgents) always keep the exact ABI.
 * - Schedules a detached LaunchAgent restart on macOS after the HTTP response flushes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { isMacServiceLoaded, getMacDomain, MAC_SERVICE_LABEL } from '../cli/autostart.js';
import { normalizeGithubRepo } from '../updatesCore.js';

const UNSUPPORTED_LOCAL_METHODS = new Set(['docker', 'cloudflare', 'desktop', 'render', 'railway', 'fly']);
const VERSION_RE = /^v?(\d+(?:\.\d+)*)$/;

function runCmd(run, cmd, args, { cwd, env, timeoutMs = 120_000 } = {}) {
  const res = run(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? 1,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    error: res.error || null,
  };
}

function buildNodeEnv(baseEnv, execPath) {
  const env = { ...baseEnv };
  if (execPath) {
    const nodeDir = path.dirname(execPath);
    const sep = path.delimiter;
    const curPath = env.PATH || env.Path || '';
    const nextPath = curPath ? `${nodeDir}${sep}${curPath}` : nodeDir;
    env.PATH = nextPath;
    if ('Path' in env) env.Path = nextPath;
  }
  return env;
}

export function detectGitOriginRepo(rootDir, { run = spawnSync } = {}) {
  if (!rootDir || !fs.existsSync(path.join(rootDir, '.git'))) return null;
  const res = runCmd(run, 'git', ['config', '--get', 'remote.origin.url'], { cwd: rootDir, timeoutMs: 5_000 });
  return res.ok ? normalizeGithubRepo(res.stdout) : null;
}

export function inspectLocalGitUpdate({
  rootDir,
  installMethod = 'local',
  platform = process.platform,
  env = process.env,
  run = spawnSync,
  isServiceLoaded = null,
} = {}) {
  const method = String(installMethod || 'local').toLowerCase();
  if (UNSUPPORTED_LOCAL_METHODS.has(method) || env?.PFD_DOCKER === '1' || env?.PFD_DOCKER === 'true') {
    return {
      supported: false,
      eligible: false,
      reason: method === 'docker' ? 'Docker containers must be updated from the host using ./update.sh.' : null,
      branch: null,
      canAutoRestart: false,
      deployRepo: null,
    };
  }
  if (!rootDir || !fs.existsSync(path.join(rootDir, '.git'))) {
    return {
      supported: false,
      eligible: false,
      reason: 'This copy was not installed with git, so it cannot update itself in place.',
      branch: null,
      canAutoRestart: false,
      deployRepo: null,
    };
  }

  const gitCheck = runCmd(run, 'git', ['--version'], { cwd: rootDir, timeoutMs: 5_000 });
  if (!gitCheck.ok) {
    return {
      supported: false,
      eligible: false,
      reason: 'Git is not installed on this computer.',
      branch: null,
      canAutoRestart: false,
      deployRepo: null,
    };
  }

  const deployRepo = detectGitOriginRepo(rootDir, { run });
  const branchRes = runCmd(run, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootDir, timeoutMs: 5_000 });
  const branch = branchRes.ok ? branchRes.stdout.trim() : null;
  if (!branch || branch === 'HEAD') {
    return {
      supported: true,
      eligible: false,
      reason: 'This folder is on a detached commit instead of a branch. Switch back to main before updating.',
      branch: null,
      canAutoRestart: false,
      deployRepo,
    };
  }

  const dirtyRes = runCmd(run, 'git', ['status', '--porcelain', '--untracked-files=no'], { cwd: rootDir, timeoutMs: 5_000 });
  if (!dirtyRes.ok || dirtyRes.stdout.trim().length > 0) {
    return {
      supported: true,
      eligible: false,
      reason: 'App files in this folder have uncommitted local edits. Commit or undo them before updating in place.',
      branch,
      canAutoRestart: false,
      deployRepo,
    };
  }

  const checkLoaded =
    typeof isServiceLoaded === 'function'
      ? isServiceLoaded
      : () => (platform === 'darwin' ? isMacServiceLoaded({ run }) : false);

  let canAutoRestart = false;
  try {
    canAutoRestart = Boolean(checkLoaded());
  } catch {
    canAutoRestart = false;
  }

  return {
    supported: true,
    eligible: true,
    reason: null,
    branch,
    canAutoRestart,
    deployRepo,
  };
}

function defaultScheduleMacRestart({ delayMs = 600, uid } = {}) {
  const domain = `${getMacDomain(uid)}/${MAC_SERVICE_LABEL}`;
  const timer = setTimeout(() => {
    try {
      const child = spawn('launchctl', ['kickstart', '-k', domain], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    } catch {
      // Best-effort; user can still restart manually if launchctl fails.
    }
  }, delayMs);
  timer.unref?.();
}

export async function applyLocalGitUpdate({
  rootDir,
  upstreamRepo,
  upstreamUrl = null,
  targetVersion,
  installMethod = 'local',
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  backupDb = null,
  run = spawnSync,
  isServiceLoaded = null,
  scheduleRestart = null,
  skipNpmInstall = false,
} = {}) {
  const inspection = inspectLocalGitUpdate({
    rootDir,
    installMethod,
    platform,
    env,
    run,
    isServiceLoaded,
  });
  if (!inspection.eligible) {
    return {
      ok: false,
      status: 409,
      code: 'LOCAL_UPDATE_BLOCKED',
      error: inspection.reason || 'This copy is not eligible for in-app git updates.',
    };
  }

  const verMatch = VERSION_RE.exec(String(targetVersion || '').trim());
  if (!verMatch) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_VERSION',
      error: 'Could not determine the release version to install.',
    };
  }
  const cleanVersion = verMatch[1];
  const tagName = `v${cleanVersion}`;
  const localRef = `refs/tags/pfd-upstream-${tagName}`;

  const normalizedUpstream = normalizeGithubRepo(upstreamRepo);
  const fetchSource = upstreamUrl || (normalizedUpstream ? `https://github.com/${normalizedUpstream}.git` : null);
  if (!fetchSource) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_UPSTREAM',
      error: 'Upstream repository address is missing from package.json.',
    };
  }

  let fromVersion = null;
  try {
    fromVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version || null;
  } catch {
    fromVersion = null;
  }

  const beforeRes = runCmd(run, 'git', ['rev-parse', 'HEAD'], { cwd: rootDir, timeoutMs: 5_000 });
  if (!beforeRes.ok) {
    return { ok: false, status: 500, code: 'GIT_ERROR', error: 'Could not read current git commit.' };
  }
  const beforeHead = beforeRes.stdout.trim();

  // Fetch the published release tag directly from the parent repository (works for clones AND forks).
  const fetchRes = runCmd(
    run,
    'git',
    ['fetch', '--quiet', '--no-tags', '--force', fetchSource, `refs/tags/${tagName}:${localRef}`],
    { cwd: rootDir, env, timeoutMs: 60_000 }
  );
  if (!fetchRes.ok) {
    return {
      ok: false,
      status: 502,
      code: 'GIT_FETCH_FAILED',
      error: `Could not download release ${tagName} from upstream. Check your internet connection and try again.`,
    };
  }

  // Already on or ahead of this release?
  const ancRes = runCmd(run, 'git', ['merge-base', '--is-ancestor', localRef, 'HEAD'], { cwd: rootDir, timeoutMs: 5_000 });
  if (ancRes.ok) {
    return {
      ok: true,
      alreadyUpToDate: true,
      restarted: false,
      fromVersion,
      toVersion: fromVersion || cleanVersion,
      backupSaved: false,
      message: `This copy already includes version ${cleanVersion}.`,
    };
  }

  // Save a database backup before modifying any code.
  let backupSaved = false;
  if (typeof backupDb === 'function') {
    try {
      const savedPath = backupDb('before-app-update');
      backupSaved = Boolean(savedPath);
    } catch {
      return {
        ok: false,
        status: 500,
        code: 'BACKUP_FAILED',
        error: 'Could not save a safety database backup before updating. Update cancelled with no changes made.',
      };
    }
  }

  // Try fast-forward first (direct clones); if diverged (personal fork), attempt a clean merge.
  const ffRes = runCmd(run, 'git', ['merge', '--quiet', '--ff-only', localRef], { cwd: rootDir, env, timeoutMs: 30_000 });
  if (!ffRes.ok) {
    const mergeRes = runCmd(run, 'git', ['merge', '--quiet', '--no-edit', localRef], {
      cwd: rootDir,
      env: {
        ...env,
        GIT_AUTHOR_NAME: env?.GIT_AUTHOR_NAME || 'Personal Finance Dashboard',
        GIT_AUTHOR_EMAIL: env?.GIT_AUTHOR_EMAIL || 'dashboard@localhost',
        GIT_COMMITTER_NAME: env?.GIT_COMMITTER_NAME || 'Personal Finance Dashboard',
        GIT_COMMITTER_EMAIL: env?.GIT_COMMITTER_EMAIL || 'dashboard@localhost',
      },
      timeoutMs: 30_000,
    });
    if (!mergeRes.ok) {
      runCmd(run, 'git', ['merge', '--abort'], { cwd: rootDir, timeoutMs: 10_000 });
      return {
        ok: false,
        status: 409,
        code: 'MERGE_CONFLICT',
        error: 'Your local copy has changes that conflict with this release. Your files were left untouched; update manually with git.',
      };
    }
  }

  // Reinstall dependencies if package manifests changed (using the running Node binary's PATH).
  const diffRes = runCmd(run, 'git', ['diff', '--name-only', beforeHead, 'HEAD', '--', 'package.json', 'package-lock.json'], {
    cwd: rootDir,
    timeoutMs: 10_000,
  });
  const depsChanged = !diffRes.ok || diffRes.stdout.trim().length > 0 || !fs.existsSync(path.join(rootDir, 'node_modules'));
  if (!skipNpmInstall && depsChanged) {
    const npmCmd = platform === 'win32' ? 'npm.cmd' : 'npm';
    const npmEnv = buildNodeEnv(env, execPath);
    const ciRes = runCmd(run, npmCmd, ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
      cwd: rootDir,
      env: npmEnv,
      timeoutMs: 180_000,
    });
    if (!ciRes.ok) {
      runCmd(run, 'git', ['reset', '--hard', beforeHead], { cwd: rootDir, timeoutMs: 15_000 });
      return {
        ok: false,
        status: 500,
        code: 'NPM_INSTALL_FAILED',
        error: 'Could not install updated dependencies, so the update was rolled back cleanly. Your data and previous version are untouched.',
      };
    }
  }

  let toVersion = cleanVersion;
  try {
    toVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version || cleanVersion;
  } catch {
    toVersion = cleanVersion;
  }

  let restarted = false;
  if (inspection.canAutoRestart) {
    if (typeof scheduleRestart === 'function') {
      scheduleRestart();
    } else if (platform === 'darwin') {
      defaultScheduleMacRestart();
    }
    restarted = true;
  }

  return {
    ok: true,
    alreadyUpToDate: false,
    restarted,
    fromVersion,
    toVersion,
    backupSaved,
    message: restarted
      ? `Installed version ${toVersion}. Restarting your dashboard now…`
      : `Installed version ${toVersion}. Restart the app (Control C, then npm start) to switch to the new version.`,
  };
}

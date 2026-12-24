import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './config.js';
import { compareVersions, createUpdateChecker, normalizeGithubRepo, resolveInstallContext } from './updatesCore.js';

export { compareVersions, createUpdateChecker, normalizeGithubRepo, resolveInstallContext };

/** The installed version and where releases are published, from package.json. */
export function readPackageInfo(root = ROOT_DIR) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';
  const repo = normalizeGithubRepo(url);
  return { version: pkg.version, repo };
}

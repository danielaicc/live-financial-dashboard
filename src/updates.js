import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './config.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The installed version and where releases are published, from package.json. */
export function readPackageInfo(root = ROOT_DIR) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';
  const repo = /github\.com[/:]([^/]+\/[^/.]+)/.exec(url)?.[1] ?? null;
  return { version: pkg.version, repo };
}

/** Compares versions like "1.4.0" and "v1.10.2". Returns -1, 0 or 1. */
export function compareVersions(a, b) {
  const parts = (v) => String(v).trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Tells the dashboard whether a newer release exists. At most once a day it
 * asks GitHub for the latest release of this project: a plain public request
 * that sends nothing about you or your data. It never downloads or installs
 * anything. Turn it off with UPDATE_CHECK=false in .env.
 */
export function createUpdateChecker({ currentVersion, repo, enabled = true, cloudHost = null, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  let latest = null;
  let checkedAt = 0;
  let inFlight = null;
  const active = Boolean(enabled && repo && fetchImpl);

  async function refresh() {
    if (!active) return;
    inFlight ??= (async () => {
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'finance-dashboard-update-check' },
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) {
          const body = await res.json();
          if (typeof body.tag_name === 'string' && /^v?\d+(\.\d+)*/.test(body.tag_name)) {
            latest = { version: body.tag_name.replace(/^v/i, ''), url: `https://github.com/${repo}/releases/tag/${encodeURIComponent(body.tag_name)}` };
          }
        }
      } catch {
        // Offline, or GitHub is unreachable: try again tomorrow.
      } finally {
        checkedAt = now();
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    currentVersion,
    refresh,
    /** What the dashboard shows. Starts a background check when the last one is over a day old. */
    status() {
      if (active && now() - checkedAt > DAY_MS) refresh();
      const updateAvailable = Boolean(latest && compareVersions(latest.version, currentVersion) > 0);
      return {
        current: currentVersion,
        checking: active,
        latest: latest?.version ?? null,
        updateAvailable,
        url: updateAvailable ? latest.url : null,
        // On a cloud host you update from its dashboard, not with ./update.sh.
        cloudHost,
      };
    },
  };
}

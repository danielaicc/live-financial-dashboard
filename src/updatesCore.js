const DAY_MS = 24 * 60 * 60 * 1000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RENDER_SERVICE_ID_RE = /^srv-[A-Za-z0-9_-]+$/;
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;

/** Compares versions like "1.4.0" and "v1.10.2". Returns -1, 0 or 1. */
export function compareVersions(a, b) {
  const parts = (v) =>
    String(v)
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Extracts a safe GitHub `owner/repo` slug from a slug or git/HTTPS URL.
 * Strips embedded credentials and `.git` suffix; returns `null` if invalid.
 */
export function normalizeGithubRepo(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (REPO_SLUG_RE.test(trimmed)) {
    return trimmed.replace(/\.git$/i, '');
  }
  const match = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(trimmed);
  if (!match) return null;
  const slug = match[1].replace(/\.git$/i, '');
  return REPO_SLUG_RE.test(slug) ? slug : null;
}

function safeHttpsUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Resolves how this dashboard is installed and where the owner goes to update it.
 * Pure helper safe for both Node.js and Cloudflare Workers.
 */
export function resolveInstallContext({
  env = null,
  cloudHost = null,
  installMethod = null,
  upstreamRepo = null,
  deployRepo = null,
  manageUrl = null,
} = {}) {
  const rawMethod = typeof installMethod === 'string' && installMethod.trim()
    ? installMethod.trim().toLowerCase()
    : typeof env?.PFD_INSTALL_METHOD === 'string' && env.PFD_INSTALL_METHOD.trim()
      ? env.PFD_INSTALL_METHOD.trim().toLowerCase()
      : null;

  let resolvedMethod = rawMethod;
  if (!resolvedMethod) {
    if (cloudHost === 'Cloudflare Workers') resolvedMethod = 'cloudflare';
    else if (cloudHost === 'Render') resolvedMethod = 'render';
    else if (cloudHost === 'Railway') resolvedMethod = 'railway';
    else if (cloudHost === 'Fly.io') resolvedMethod = 'fly';
    else if (env?.PFD_DOCKER === '1' || env?.PFD_DOCKER === 'true') resolvedMethod = 'docker';
    else resolvedMethod = 'local';
  }

  const railwaySlug =
    env?.RAILWAY_GIT_REPO_OWNER && env?.RAILWAY_GIT_REPO_NAME
      ? `${env.RAILWAY_GIT_REPO_OWNER}/${env.RAILWAY_GIT_REPO_NAME}`
      : null;
  const resolvedDeployRepo =
    normalizeGithubRepo(deployRepo) ||
    normalizeGithubRepo(env?.DEPLOY_REPO) ||
    normalizeGithubRepo(env?.RENDER_GIT_REPO_SLUG) ||
    normalizeGithubRepo(railwaySlug) ||
    null;

  const normalizedUpstream = normalizeGithubRepo(upstreamRepo);
  const isDistinctDeployRepo = Boolean(
    resolvedDeployRepo &&
      (!normalizedUpstream || resolvedDeployRepo.toLowerCase() !== normalizedUpstream.toLowerCase())
  );

  const deployRepoUrl = resolvedDeployRepo ? `https://github.com/${resolvedDeployRepo}` : null;
  const syncActionsUrl = isDistinctDeployRepo ? `https://github.com/${resolvedDeployRepo}/actions` : null;
  const syncWorkflowUrl = isDistinctDeployRepo
    ? `https://github.com/${resolvedDeployRepo}/actions/workflows/sync-upstream-pr.yml`
    : null;

  let resolvedManageUrl = safeHttpsUrl(manageUrl);
  if (!resolvedManageUrl) {
    if (resolvedMethod === 'cloudflare') {
      resolvedManageUrl = 'https://dash.cloudflare.com/';
    } else if (resolvedMethod === 'render') {
      const id = String(env?.RENDER_SERVICE_ID || '').trim();
      resolvedManageUrl = RENDER_SERVICE_ID_RE.test(id)
        ? `https://dashboard.render.com/web/${encodeURIComponent(id)}`
        : 'https://dashboard.render.com/';
    } else if (resolvedMethod === 'railway') {
      const id = String(env?.RAILWAY_PROJECT_ID || '').trim();
      resolvedManageUrl = SAFE_ID_RE.test(id)
        ? `https://railway.com/project/${encodeURIComponent(id)}`
        : 'https://railway.com/dashboard';
    } else if (resolvedMethod === 'fly') {
      const appName = String(env?.FLY_APP_NAME || '').trim();
      resolvedManageUrl = SAFE_ID_RE.test(appName)
        ? `https://fly.io/apps/${encodeURIComponent(appName)}`
        : 'https://fly.io/dashboard';
    }
  }

  return {
    installMethod: resolvedMethod,
    deployRepo: resolvedDeployRepo,
    deployRepoUrl,
    syncActionsUrl,
    syncWorkflowUrl,
    manageUrl: resolvedManageUrl,
  };
}

/**
 * Tells the dashboard whether a newer release exists. At most once a day it
 * asks GitHub for the latest release of this project: a plain public request
 * that sends nothing about you or your data. It never downloads or installs
 * anything. Turn it off with UPDATE_CHECK=false.
 */
export function createUpdateChecker({
  currentVersion,
  repo,
  enabled = true,
  cloudHost = null,
  installMethod = null,
  deployRepo = null,
  manageUrl = null,
  awaitRefresh = false,
  readCache = null,
  writeCache = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = 10_000,
  minManualRefreshMs = 60_000,
}) {
  const normalizedRepo = normalizeGithubRepo(repo);
  const ctx = resolveInstallContext({
    cloudHost,
    installMethod,
    upstreamRepo: normalizedRepo,
    deployRepo,
    manageUrl,
  });

  let latest = null;
  let checkedAt = 0;
  let inFlight = null;
  const active = Boolean(enabled && normalizedRepo && fetchImpl);

  if (active && typeof readCache === 'function') {
    try {
      const cached = readCache();
      if (cached && typeof cached === 'object') {
        if (typeof cached.checkedAt === 'number' && Number.isFinite(cached.checkedAt) && cached.checkedAt > 0) {
          checkedAt = cached.checkedAt;
        }
        if (
          cached.latest &&
          typeof cached.latest.version === 'string' &&
          typeof cached.latest.url === 'string' &&
          safeHttpsUrl(cached.latest.url)
        ) {
          latest = { version: cached.latest.version, url: cached.latest.url };
        }
      }
    } catch {
      // Ignore corrupt cache entries.
    }
  }

  function needsRefresh() {
    return active && now() - checkedAt > DAY_MS;
  }

  async function refresh({ force = false } = {}) {
    if (!active) return;
    if (inFlight) return inFlight;
    if (force && !needsRefresh() && checkedAt > 0 && now() - checkedAt < minManualRefreshMs) {
      return;
    }
    inFlight = (async () => {
      try {
        const res = await fetchImpl(`https://api.github.com/repos/${normalizedRepo}/releases/latest`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'finance-dashboard-update-check' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          const body = await res.json();
          if (typeof body.tag_name === 'string' && /^v?\d+(\.\d+)*/.test(body.tag_name)) {
            latest = {
              version: body.tag_name.replace(/^v/i, ''),
              url: `https://github.com/${normalizedRepo}/releases/tag/${encodeURIComponent(body.tag_name)}`,
            };
          }
        }
      } catch {
        // Offline, or GitHub is unreachable: try again tomorrow.
      } finally {
        checkedAt = now();
        if (typeof writeCache === 'function') {
          try {
            writeCache({ latest, checkedAt });
          } catch {
            // Ignore cache write errors.
          }
        }
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function status() {
    if (!awaitRefresh && needsRefresh()) refresh();
    const updateAvailable = Boolean(active && latest && compareVersions(latest.version, currentVersion) > 0);
    return {
      current: currentVersion,
      checking: active,
      latest: active ? (latest?.version ?? null) : null,
      updateAvailable,
      url: updateAvailable ? latest.url : null,
      repo: normalizedRepo,
      releasesUrl: normalizedRepo ? `https://github.com/${normalizedRepo}/releases` : null,
      cloudHost,
      installMethod: ctx.installMethod,
      deployRepo: ctx.deployRepo,
      deployRepoUrl: ctx.deployRepoUrl,
      syncActionsUrl: ctx.syncActionsUrl,
      syncWorkflowUrl: ctx.syncWorkflowUrl,
      manageUrl: ctx.manageUrl,
      checkedAt: active && checkedAt > 0 ? new Date(checkedAt).toISOString() : null,
    };
  }

  return {
    currentVersion,
    awaitRefresh: Boolean(awaitRefresh),
    needsRefresh,
    refresh,
    status,
  };
}

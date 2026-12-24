/**
 * Universal in-app update action service and Express route group.
 *
 * Pure module safe for BOTH Node.js and Cloudflare Workers (zero Node-only imports).
 *
 * Security boundary (D6, D9, D12, I1):
 * - Never imports `src/settings/`; runtime / DO passes narrow callbacks.
 * - GitHub update token is write-only and never returned, logged, or echoed in error messages.
 * - Remote token save/remove and remote update triggers enforce D9 step-up (403 REAUTH_REQUIRED).
 * - Never pushes to the upstream parent repository (`danielaicc/live-financial-dashboard`).
 */
import { normalizeGithubRepo } from '../updatesCore.js';

const MAX_TOKEN_LENGTH = 255;
const CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/;
const GITHUB_API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'finance-dashboard-update',
};

export function scrubGithubSecret(text, secret) {
  const s = String(text || '');
  if (!secret || typeof secret !== 'string') return s;
  return s.split(secret).join('[redacted]');
}

function cleanGithubToken(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Enter your GitHub personal access token.' };
  let v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  if (!v) return { ok: false, error: 'GitHub token cannot be empty.' };
  if (v.length > MAX_TOKEN_LENGTH) {
    return { ok: false, error: `GitHub token is too long (maximum ${MAX_TOKEN_LENGTH} characters).` };
  }
  if (CONTROL_OR_SPACE_RE.test(v)) {
    return { ok: false, error: 'GitHub token contains invalid characters or spaces.' };
  }
  return { ok: true, value: v };
}

async function githubFetch(fetchImpl, path, { method = 'GET', token, body, timeoutMs = 15_000 } = {}) {
  const headers = {
    ...GITHUB_API_HEADERS,
    Authorization: `Bearer ${token}`,
  };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(`https://api.github.com${path}`, init);
  let json = null;
  let text = '';
  try {
    text = await res.text();
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text };
}

function extractGithubMessage(res, token) {
  const raw = res?.json?.message || res?.text || `HTTP ${res?.status ?? 'error'}`;
  return scrubGithubSecret(String(raw).slice(0, 240), token);
}

export function createUpdateActionService({
  getVersionStatus,
  refreshVersion = null,
  getPublicView,
  readGithubToken,
  saveGithubConfig,
  removeGithubToken,
  recordUpdateTrigger = null,
  isGithubTokenManagedByEnv = () => false,
  getDefaultDeployRepo = () => null,
  getUpstreamRepo = () => null,
  inspectLocal = () => ({ supported: false, eligible: false, reason: 'In-app git updates are not available on this host.', canAutoRestart: false }),
  applyLocal = null,
  isRemoteRequest,
  isRecentSignIn,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  let inProgress = false;
  let lastRun = {
    status: 'idle',
    mode: null,
    targetVersion: null,
    strategy: null,
    message: null,
    detailsUrl: null,
    startedAt: null,
    finishedAt: null,
  };

  function ensureStepUp(req) {
    if (isRemoteRequest?.(req) && !isRecentSignIn?.(req)) {
      return {
        ok: false,
        status: 403,
        body: { code: 'REAUTH_REQUIRED', error: 'Please enter your password again to continue.' },
      };
    }
    return { ok: true };
  }

  function resolveRepos(versionStatus, storedView, localInfo) {
    const upstreamRepo =
      normalizeGithubRepo(getUpstreamRepo?.()) ||
      normalizeGithubRepo(versionStatus?.repo) ||
      normalizeGithubRepo(versionStatus?.releasesUrl) ||
      null;
    const deployRepo =
      normalizeGithubRepo(storedView?.deployRepo) ||
      normalizeGithubRepo(getDefaultDeployRepo?.()) ||
      normalizeGithubRepo(versionStatus?.deployRepo) ||
      normalizeGithubRepo(localInfo?.deployRepo) ||
      null;
    const isDistinctDeployRepo = Boolean(
      deployRepo && (!upstreamRepo || deployRepo.toLowerCase() !== upstreamRepo.toLowerCase())
    );
    return { upstreamRepo, deployRepo, isDistinctDeployRepo };
  }

  function statusView() {
    const version = getVersionStatus?.() || {};
    const stored = getPublicView?.() || {};
    const local = inspectLocal?.() || { supported: false, eligible: false, reason: null, canAutoRestart: false };
    const { upstreamRepo, deployRepo, isDistinctDeployRepo } = resolveRepos(version, stored, local);

    const managedByEnv = Boolean(isGithubTokenManagedByEnv?.());
    const hasToken = managedByEnv || Boolean(stored.githubTokenSaved);
    const tokenSource = managedByEnv ? 'environment' : stored.githubTokenSaved ? 'app' : 'none';
    const githubConfigured = Boolean(hasToken && isDistinctDeployRepo);
    const localEligible = Boolean(local.supported && local.eligible && typeof applyLocal === 'function');

    // Cloud/fork hosts without local git use GitHub sync; local git copies prefer direct local apply.
    const applyMode = localEligible ? 'local_git' : githubConfigured ? 'github_sync' : 'none';
    const githubSupported = Boolean(
      version.installMethod === 'cloudflare' ||
        version.installMethod === 'railway' ||
        version.installMethod === 'render' ||
        Boolean(version.cloudHost) ||
        isDistinctDeployRepo
    );

    return {
      canApply: applyMode !== 'none',
      applyMode,
      inProgress,
      currentVersion: version.current ?? null,
      latestVersion: version.latest ?? null,
      updateAvailable: Boolean(version.updateAvailable),
      installMethod: version.installMethod ?? null,
      cloudHost: version.cloudHost ?? null,
      upstreamRepo,
      deployRepo,
      deployRepoUrl: deployRepo ? `https://github.com/${deployRepo}` : null,
      syncWorkflowUrl: isDistinctDeployRepo
        ? `https://github.com/${deployRepo}/actions/workflows/sync-upstream-pr.yml`
        : null,
      syncActionsUrl: isDistinctDeployRepo ? `https://github.com/${deployRepo}/actions` : null,
      local: {
        supported: Boolean(local.supported),
        eligible: localEligible,
        reason: local.reason ?? null,
        branch: local.branch ?? null,
        canAutoRestart: Boolean(local.canAutoRestart),
      },
      github: {
        supported: githubSupported,
        configured: githubConfigured,
        tokenSaved: hasToken,
        tokenSource,
        managedByEnv,
        deployRepo,
        verifiedAt: stored.verifiedAt ?? null,
        lastSyncAt: stored.lastSyncAt ?? null,
        lastSyncVersion: stored.lastSyncVersion ?? null,
      },
      lastRun: { ...lastRun },
    };
  }

  async function saveGithub({ token, githubToken, deployRepo } = {}, req) {
    const rawToken = token !== undefined ? token : githubToken;
    const stepUp = ensureStepUp(req);
    if (!stepUp.ok) return stepUp;
    if (isGithubTokenManagedByEnv?.()) {
      return {
        ok: false,
        status: 409,
        body: {
          code: 'MANAGED_BY_ENVIRONMENT',
          error: 'GitHub update credentials are managed by the GITHUB_UPDATE_TOKEN environment variable.',
        },
      };
    }

    const version = getVersionStatus?.() || {};
    const stored = getPublicView?.() || {};
    const local = inspectLocal?.() || {};
    const currentRepos = resolveRepos(version, stored, local);

    const requestedRepo = deployRepo !== undefined && String(deployRepo).trim() !== ''
      ? normalizeGithubRepo(String(deployRepo))
      : currentRepos.deployRepo;
    if (!requestedRepo) {
      return {
        ok: false,
        status: 400,
        body: { error: 'Enter your GitHub fork or deploy repository (for example, yourname/personal-finance-dashboard).' },
      };
    }
    if (currentRepos.upstreamRepo && requestedRepo.toLowerCase() === currentRepos.upstreamRepo.toLowerCase()) {
      return {
        ok: false,
        status: 400,
        body: {
          error: `Enter your own fork or personal repository, not the upstream ${currentRepos.upstreamRepo} repository.`,
        },
      };
    }

    const existingToken = readGithubToken?.() || null;
    let effectiveToken = existingToken;
    if (rawToken !== undefined && String(rawToken).trim() !== '') {
      const cleaned = cleanGithubToken(rawToken);
      if (!cleaned.ok) {
        return { ok: false, status: 400, body: { error: cleaned.error } };
      }
      effectiveToken = cleaned.value;
    } else if (!existingToken) {
      return { ok: false, status: 400, body: { error: 'Enter a GitHub personal access token.' } };
    }

    // Verify token + repository access against GitHub before saving.
    try {
      const check = await githubFetch(fetchImpl, `/repos/${requestedRepo}`, {
        method: 'GET',
        token: effectiveToken,
      });
      if (check.status === 401) {
        return {
          ok: false,
          status: 400,
          body: {
            code: 'INVALID_GITHUB_TOKEN',
            error: 'GitHub rejected that token. Check that it has not expired and try again.',
          },
        };
      }
      if (!check.ok) {
        return {
          ok: false,
          status: 400,
          body: {
            code: 'REPO_ACCESS_DENIED',
            error: `GitHub could not access ${requestedRepo} with that token (${extractGithubMessage(check, effectiveToken)}).`,
          },
        };
      }
    } catch (err) {
      return {
        ok: false,
        status: 502,
        body: {
          code: 'GITHUB_UNREACHABLE',
          error: `Could not reach GitHub to verify the token (${scrubGithubSecret(err?.message || 'network error', effectiveToken)}).`,
        },
      };
    }

    const verifiedAt = new Date(now()).toISOString();
    saveGithubConfig({ githubToken: effectiveToken, deployRepo: requestedRepo, verifiedAt });
    return { ok: true, status: 200, body: { ok: true, updates: statusView() } };
  }

  function removeGithub({ confirm } = {}, req) {
    const stepUp = ensureStepUp(req);
    if (!stepUp.ok) return stepUp;
    if (isGithubTokenManagedByEnv?.()) {
      return {
        ok: false,
        status: 409,
        body: {
          code: 'MANAGED_BY_ENVIRONMENT',
          error: 'GitHub update credentials are managed by the GITHUB_UPDATE_TOKEN environment variable.',
        },
      };
    }
    if (confirm !== true) {
      return { ok: false, status: 400, body: { error: 'Confirm removal before deleting your GitHub update token.' } };
    }
    removeGithubToken();
    return { ok: true, status: 200, body: { ok: true, updates: statusView() } };
  }

  async function triggerGithubSync({ deployRepo, targetVersion, token }) {
    const repoRes = await githubFetch(fetchImpl, `/repos/${deployRepo}`, { method: 'GET', token });
    if (repoRes.status === 401) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_GITHUB_TOKEN',
        error: 'GitHub rejected your saved update token. Replace it under Banks & sync → Updates.',
      };
    }
    if (!repoRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'GITHUB_SYNC_FAILED',
        error: `Could not inspect ${deployRepo} on GitHub (${extractGithubMessage(repoRes, token)}).`,
      };
    }

    const defaultBranch = String(repoRes.json?.default_branch || 'main').trim() || 'main';
    const isFork = Boolean(repoRes.json?.fork);
    const repoUrl = `https://github.com/${deployRepo}`;
    const actionsUrl = `https://github.com/${deployRepo}/actions`;

    // Path A: For standard GitHub forks, GitHub's native Merge Upstream API syncs
    // the fork in one call using Contents: Read & write (immediately triggering
    // Cloudflare Workers / Railway / Render auto-deploy).
    if (isFork) {
      const mergeRes = await githubFetch(fetchImpl, `/repos/${deployRepo}/merge-upstream`, {
        method: 'POST',
        token,
        body: { branch: defaultBranch },
      });
      if (mergeRes.ok) {
        return {
          ok: true,
          strategy: 'merge_upstream',
          detailsUrl: repoUrl,
          message: `Synced ${deployRepo} (${defaultBranch}) with upstream. Your host will rebuild and deploy v${targetVersion} automatically.`,
        };
      }
      if (mergeRes.status === 409) {
        return {
          ok: false,
          status: 409,
          code: 'MERGE_CONFLICT',
          detailsUrl: repoUrl,
          error: `Your fork ${deployRepo} has edits that conflict with upstream. Open GitHub to resolve the conflict safely.`,
        };
      }
      // 403/404/422 fall through to workflow dispatch (e.g. token has Actions: write instead of Contents: write).
    }

    // Path B: Dispatch sync workflow (works for BOTH private clones like personal-finance-dashboard
    // and forks using an Actions-scoped token).
    const workflowCandidates = [
      { file: 'sync-upstream-pr.yml', body: { ref: defaultBranch, inputs: { target: 'release', mode: 'direct' } } },
      { file: 'sync-upstream-pr.yml', body: { ref: defaultBranch, inputs: { target: 'release' } } },
      { file: 'sync-upstream.yml', body: { ref: defaultBranch } },
    ];

    let lastFailure = null;
    let retryPrWithoutMode = false;
    for (const wf of workflowCandidates) {
      if (wf.file === 'sync-upstream-pr.yml' && !wf.body.inputs?.mode && !retryPrWithoutMode) {
        continue;
      }
      const dispatch = await githubFetch(
        fetchImpl,
        `/repos/${deployRepo}/actions/workflows/${wf.file}/dispatches`,
        { method: 'POST', token, body: wf.body }
      );
      if (dispatch.ok || dispatch.status === 204) {
        return {
          ok: true,
          strategy: 'workflow_dispatch',
          detailsUrl: `${actionsUrl}/workflows/${wf.file}`,
          message: `Started the update workflow on ${deployRepo}. Once it finishes, your host will deploy v${targetVersion} automatically.`,
        };
      }
      lastFailure = dispatch;
      if (wf.file === 'sync-upstream-pr.yml' && wf.body.inputs?.mode && dispatch.status === 422) {
        retryPrWithoutMode = true;
      }
    }

    const detail = lastFailure ? extractGithubMessage(lastFailure, token) : 'permission denied';
    return {
      ok: false,
      status: lastFailure?.status === 403 ? 403 : 502,
      code: 'GITHUB_SYNC_FAILED',
      detailsUrl: actionsUrl,
      error: `Could not trigger the update on ${deployRepo} (${detail}). Grant your token Contents (Read & write) for forks or Actions (Read & write) for workflows.`,
    };
  }

  async function applyUpdate({ confirm } = {}, req) {
    const stepUp = ensureStepUp(req);
    if (!stepUp.ok) return stepUp;
    if (confirm !== true) {
      return { ok: false, status: 400, body: { error: 'Confirm the update before installing.' } };
    }
    if (inProgress) {
      return {
        ok: false,
        status: 409,
        body: { code: 'UPDATE_IN_PROGRESS', error: 'An update is already in progress.', updates: statusView() },
      };
    }

    if (typeof refreshVersion === 'function') {
      await refreshVersion().catch(() => {});
    }

    const view = statusView();
    if (!view.updateAvailable || !view.latestVersion) {
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          alreadyUpToDate: true,
          message: view.currentVersion
            ? `Your dashboard is already up to date (version ${view.currentVersion}).`
            : 'Your dashboard is already up to date.',
          updates: view,
        },
      };
    }

    if (!view.canApply) {
      return {
        ok: false,
        status: 409,
        body: {
          code: 'UPDATE_UNAVAILABLE',
          error:
            view.local?.reason ||
            'One-click in-app updates are not configured for this copy yet. Connect a GitHub token under Banks & sync → Updates, or follow the manual update steps.',
          updates: view,
        },
      };
    }

    const targetVersion = view.latestVersion;
    const mode = view.applyMode;
    const startedAt = new Date(now()).toISOString();
    inProgress = true;
    lastRun = {
      status: 'running',
      mode,
      targetVersion,
      strategy: null,
      message: mode === 'local_git' ? `Downloading version ${targetVersion}…` : `Syncing ${view.deployRepo} on GitHub…`,
      detailsUrl: view.deployRepoUrl,
      startedAt,
      finishedAt: null,
    };

    try {
      if (mode === 'local_git') {
        const res = await applyLocal({
          targetVersion,
          upstreamRepo: view.upstreamRepo,
        });
        const finishedAt = new Date(now()).toISOString();
        if (!res?.ok) {
          lastRun = {
            ...lastRun,
            status: 'failed',
            message: res?.error || 'Update could not be installed.',
            finishedAt,
          };
          return {
            ok: false,
            status: res?.status || 409,
            body: { code: res?.code || 'UPDATE_FAILED', error: lastRun.message, updates: statusView() },
          };
        }
        const statusLabel = res.restarted ? 'restarting' : 'succeeded';
        lastRun = {
          ...lastRun,
          status: statusLabel,
          strategy: 'local_git',
          message: res.message,
          finishedAt,
        };
        recordUpdateTrigger?.({ version: targetVersion, at: finishedAt });
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            mode: 'local_git',
            status: statusLabel,
            alreadyUpToDate: Boolean(res.alreadyUpToDate),
            restarted: Boolean(res.restarted),
            fromVersion: res.fromVersion ?? view.currentVersion,
            toVersion: res.toVersion ?? targetVersion,
            backupSaved: Boolean(res.backupSaved),
            message: res.message,
            updates: statusView(),
          },
        };
      }

      // github_sync mode
      const token = readGithubToken?.() || null;
      if (!token || !view.deployRepo) {
        const finishedAt = new Date(now()).toISOString();
        lastRun = {
          ...lastRun,
          status: 'failed',
          message: 'GitHub update token or repository is missing.',
          finishedAt,
        };
        return {
          ok: false,
          status: 409,
          body: { code: 'GITHUB_NOT_CONFIGURED', error: lastRun.message, updates: statusView() },
        };
      }

      const syncRes = await triggerGithubSync({
        deployRepo: view.deployRepo,
        targetVersion,
        token,
      });
      const finishedAt = new Date(now()).toISOString();
      if (!syncRes.ok) {
        lastRun = {
          ...lastRun,
          status: 'failed',
          message: syncRes.error,
          detailsUrl: syncRes.detailsUrl || view.deployRepoUrl,
          finishedAt,
        };
        return {
          ok: false,
          status: syncRes.status || 502,
          body: {
            code: syncRes.code || 'GITHUB_SYNC_FAILED',
            error: syncRes.error,
            detailsUrl: syncRes.detailsUrl || null,
            updates: statusView(),
          },
        };
      }

      lastRun = {
        ...lastRun,
        status: 'succeeded',
        strategy: syncRes.strategy,
        message: syncRes.message,
        detailsUrl: syncRes.detailsUrl || view.deployRepoUrl,
        finishedAt,
      };
      recordUpdateTrigger?.({ version: targetVersion, at: finishedAt });
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          mode: 'github_sync',
          status: 'deploying',
          strategy: syncRes.strategy,
          deployRepo: view.deployRepo,
          fromVersion: view.currentVersion,
          toVersion: targetVersion,
          detailsUrl: syncRes.detailsUrl || null,
          message: syncRes.message,
          updates: statusView(),
        },
      };
    } catch (err) {
      const token = readGithubToken?.() || null;
      const finishedAt = new Date(now()).toISOString();
      const safeMsg = scrubGithubSecret(err?.message || 'Update failed unexpectedly.', token);
      lastRun = {
        ...lastRun,
        status: 'failed',
        message: safeMsg,
        finishedAt,
      };
      return {
        ok: false,
        status: 500,
        body: { code: 'UPDATE_FAILED', error: safeMsg, updates: statusView() },
      };
    } finally {
      inProgress = false;
    }
  }

  return {
    statusView,
    saveGithub,
    removeGithub,
    applyUpdate,
  };
}

export function createUpdateActionRoutes({ updateService }) {
  return (app) => {
    app.get('/api/updates/status', (req, res) => {
      res.json({ updates: updateService.statusView() });
    });

    app.post('/api/updates/github', async (req, res) => {
      const r = await updateService.saveGithub(req.body ?? {}, req);
      res.status(r.status).json(r.body);
    });

    app.post('/api/updates/github/remove', (req, res) => {
      const r = updateService.removeGithub(req.body ?? {}, req);
      res.status(r.status).json(r.body);
    });

    app.post('/api/updates/apply', async (req, res) => {
      const r = await updateService.applyUpdate(req.body ?? {}, req);
      res.status(r.status).json(r.body);
    });
  };
}

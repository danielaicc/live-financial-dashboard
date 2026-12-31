/**
 * In-app AI agent (MCP) setup service and optional Express route group
 * (Issue #26 Part 2, Issue #76; architecture.md D2, D6, D9, D10, D12).
 *
 * Security boundary (D6):
 * - Never imports `src/settings/*`, `src/mcp/*`, or `@modelcontextprotocol/sdk`;
 *   `src/runtime.js` supplies narrow callbacks.
 * - Never logs or persists raw Bearer tokens; only SHA-256 hex hashes are saved.
 * - Raw tokens are returned exactly once when minted via `POST /api/mcp/tokens`.
 * - Registers flat `app.get` / `app.post` handlers only (D12), all with
 *   `Cache-Control: no-store`.
 */
import crypto from 'node:crypto';

export const MCP_TOOL_CATALOG = [
  { name: 'show_dashboard', label: 'Dashboard overview', summary: 'Net worth, cash, debt, monthly spending vs last month, categories, 6-month cash flow, and recent transactions.' },
  { name: 'list_accounts', label: 'Accounts & balances', summary: 'Every linked or file-imported account and its latest balance and credit limit.' },
  { name: 'spending_by_category', label: 'Spending by category', summary: 'Category totals for a month or date range, with optional sub-categories and prior-month comparison.' },
  { name: 'search_transactions', label: 'Search transactions', summary: 'Find transactions by date, account, category, merchant/description, amount, or direction.' },
  { name: 'cash_flow', label: 'Monthly cash flow', summary: 'Income, spending, and net cash flow across recent months.' },
  { name: 'balance_history', label: 'Balance history', summary: 'Daily cash, assets, debt, and net worth over time from saved snapshots.' },
  { name: 'list_manual_entries', label: 'Loans & gifts', summary: 'Loans and gifts you entered by hand, including balances still owed.' },
  { name: 'data_status', label: 'Sync & bank status', summary: 'When data was last synced and which bank connections need attention.' },
  { name: 'card_details', label: 'Credit card details', summary: 'Balance, credit limit usage, APR, statement balance, minimum payment, due date, and interest per card.' },
  { name: 'upcoming_payments', label: 'Upcoming payments', summary: 'What is due and when: card due dates, repeating bills and subscriptions, expected paychecks, and payments you added.' },
  { name: 'ok_until_payday', label: 'OK until payday', summary: 'How much is free to spend before payday, the next 30 days of your bank balance, and whether a purchase fits.' },
  { name: 'interest_report', label: 'Interest & fees', summary: 'Interest and bank fees over time, per card and per month, with yearly pace.' },
  { name: 'report', label: 'Custom reports', summary: 'Filtered totals, category/account/month breakdowns, top merchants, and matching transactions.' },
  { name: 'list_groups', label: 'Account groups', summary: 'Your custom account groups and which accounts belong to each.' },
  { name: 'list_properties', label: 'Real estate & homes', summary: 'Properties you track, estimated values, multi-source valuations, linked mortgage balance, and home equity.' },
  { name: 'net_worth_breakdown', label: 'Net worth breakdown', summary: 'Exact asset and debt totals by bucket (cash, investments, real estate, cards, loans, owed to people) without double-counting.' },
  { name: 'credit_profile', label: 'Credit score & profile', summary: 'Latest credit scores per bureau, score trend, live card utilization and due dates, and recorded credit-report factors.' },
];

const sha256Hex = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function validatePublicUrl(raw) {
  if (raw === undefined) return { provided: false, value: undefined };
  if (raw === null) return { provided: true, value: null };
  if (typeof raw !== 'string') {
    return { provided: true, error: 'Public address must be text, like https://finance.example.com.' };
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return { provided: true, value: null };
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { provided: true, error: `That is not a valid address (got "${trimmed}").` };
  }
  if (url.protocol !== 'https:') {
    return { provided: true, error: 'Public address must start with https://.' };
  }
  if (url.pathname !== '/' || url.search || url.hash) {
    return { provided: true, error: 'Use just the address, like https://finance.example.com (no path).' };
  }
  return { provided: true, value: url.origin };
}

function checkStepUp(req, isRemoteRequest, isRecentSignIn) {
  if (isRemoteRequest?.(req) && !isRecentSignIn?.(req)) {
    return {
      statusCode: 403,
      body: {
        ok: false,
        code: 'REAUTH_REQUIRED',
        error: 'Please enter your password again to continue.',
      },
    };
  }
  return null;
}

export function createMcpSetupService({
  getSnapshot,
  saveSettingsAndReload,
  addToken,
  revokeToken,
  revokeClient,
  revokeAllClients,
  isRemoteRequest,
  isRecentSignIn,
  now = () => Date.now(),
}) {
  function getStatus(req) {
    const snap = getSnapshot();
    const effectivePublicUrl = snap.publicUrl || snap.knownHttpsUrl || null;
    const isPublicUrl = Boolean(effectivePublicUrl);
    const connectorUrl = effectivePublicUrl
      ? `${effectivePublicUrl}/mcp`
      : snap.mainPort
        ? `http://localhost:${snap.mainPort}/mcp`
        : 'http://localhost:3000/mcp';

    return {
      managedBy: snap.enabledManagedBy === 'environment' ? 'environment' : 'app',
      enabledManagedBy: snap.enabledManagedBy,
      publicUrlManagedBy: snap.publicUrlManagedBy,
      lockedReason: snap.lockedReason ?? null,
      enabled: Boolean(snap.enabled),
      configuredEnabled: Boolean(snap.configuredEnabled),
      hasPassword: Boolean(snap.hasPassword),
      publicUrl: snap.publicUrl ?? null,
      effectivePublicUrl,
      connectorUrl,
      isPublicUrl,
      localStdioPath: snap.localStdioPath,
      standalonePort: snap.standalonePort ?? null,
      envTokenSet: Boolean(snap.envTokenSet),
      mainPortActive: Boolean(snap.enabled && snap.hasPassword),
      remote: Boolean(isRemoteRequest?.(req)),
      clients: (snap.clients ?? []).map((c) => ({
        clientId: c.clientId,
        name: c.name,
        createdAt: c.createdAt,
        liveTokens: c.liveTokens,
      })),
      tokens: (snap.tokens ?? []).map((t) => ({
        id: t.id,
        name: t.name,
        createdAt: t.createdAt,
        lastUsedAt: t.lastUsedAt ?? null,
      })),
      tools: MCP_TOOL_CATALOG,
    };
  }

  async function updateSettings(req, body = {}) {
    const reauth = checkStepUp(req, isRemoteRequest, isRecentSignIn);
    if (reauth) return reauth;

    const snap = getSnapshot();
    const hasEnabled = body?.enabled !== undefined;
    if (hasEnabled && typeof body.enabled !== 'boolean') {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_INPUT', error: 'enabled must be true or false.' },
      };
    }

    const urlCheck = validatePublicUrl(body?.publicUrl);
    if (urlCheck.error) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_PUBLIC_URL', error: urlCheck.error },
      };
    }

    if (hasEnabled && body.enabled !== Boolean(snap.configuredEnabled) && snap.enabledManagedBy === 'environment') {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'MANAGED_BY_ENVIRONMENT',
          error: snap.lockedReason || 'MCP_ENABLED is managed by the environment.',
        },
      };
    }

    if (urlCheck.provided && (urlCheck.value ?? null) !== (snap.publicUrl ?? null) && snap.publicUrlManagedBy === 'environment') {
      return {
        statusCode: 409,
        body: {
          ok: false,
          code: 'MANAGED_BY_ENVIRONMENT',
          error: snap.lockedReason || 'MCP_PUBLIC_URL is managed by the environment.',
        },
      };
    }

    const nextEnabled = hasEnabled ? body.enabled : Boolean(snap.configuredEnabled);
    if (nextEnabled && !snap.hasPassword) {
      return {
        statusCode: 400,
        body: {
          ok: false,
          code: 'PASSWORD_REQUIRED',
          error: 'Set a dashboard password first before turning on AI agent access.',
        },
      };
    }

    const patch = {};
    if (hasEnabled && snap.enabledManagedBy !== 'environment') patch.enabled = body.enabled;
    if (urlCheck.provided && snap.publicUrlManagedBy !== 'environment') patch.publicUrl = urlCheck.value;

    try {
      if (Object.keys(patch).length > 0) {
        await saveSettingsAndReload(patch);
      }
    } catch (err) {
      if (err?.code === 'LINK_IN_PROGRESS') {
        return {
          statusCode: 409,
          body: { ok: false, code: 'LINK_IN_PROGRESS', error: err.message, ...(err.until ? { until: err.until } : {}) },
        };
      }
      return {
        statusCode: 500,
        body: {
          ok: false,
          error: err?.rollbackFailed
            ? 'Could not save AI agent settings, and restoring the previous settings also failed.'
            : 'Could not save AI agent settings. Previous settings were restored.',
        },
      };
    }

    return {
      statusCode: 200,
      body: { ok: true, status: getStatus(req) },
    };
  }

  function createToken(req, body = {}) {
    const reauth = checkStepUp(req, isRemoteRequest, isRecentSignIn);
    if (reauth) return reauth;

    const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!rawName) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_NAME', error: 'Give this token a short name, like "Claude Code laptop".' },
      };
    }
    if (rawName.length > 60) {
      return {
        statusCode: 400,
        body: { ok: false, code: 'INVALID_NAME', error: 'Token name must be 60 characters or fewer.' },
      };
    }

    const id = `tok_${crypto.randomBytes(8).toString('hex')}`;
    const token = `pfd_mcp_${crypto.randomBytes(32).toString('base64url')}`;
    const hash = sha256Hex(token);
    const createdAt = new Date(now()).toISOString();

    addToken({ id, name: rawName, hash, createdAt });

    // Raw token is returned ONCE and never stored or re-exposed.
    return {
      statusCode: 201,
      body: { ok: true, id, name: rawName, token, createdAt },
    };
  }

  function removeToken(req, tokenId) {
    const reauth = checkStepUp(req, isRemoteRequest, isRecentSignIn);
    if (reauth) return reauth;

    const cleanId = String(tokenId || '').trim();
    if (!cleanId || !revokeToken(cleanId)) {
      return {
        statusCode: 404,
        body: { ok: false, code: 'NOT_FOUND', error: 'Token not found.' },
      };
    }
    return {
      statusCode: 200,
      body: { ok: true, revoked: true, status: getStatus(req) },
    };
  }

  function removeClient(req, clientId) {
    const reauth = checkStepUp(req, isRemoteRequest, isRecentSignIn);
    if (reauth) return reauth;

    const cleanId = String(clientId || '').trim();
    const res = cleanId ? revokeClient(cleanId) : { clients: 0, tokens: 0, codes: 0 };
    if (!res || (res.clients === 0 && res.tokens === 0 && res.codes === 0)) {
      return {
        statusCode: 404,
        body: { ok: false, code: 'NOT_FOUND', error: 'Connected app not found.' },
      };
    }
    return {
      statusCode: 200,
      body: { ok: true, revoked: true, ...res, status: getStatus(req) },
    };
  }

  function removeAllClients(req, body = {}) {
    const reauth = checkStepUp(req, isRemoteRequest, isRecentSignIn);
    if (reauth) return reauth;

    const includeTokens = body?.includeTokens === true;
    const res = revokeAllClients({ includeTokens });
    return {
      statusCode: 200,
      body: { ok: true, ...res, status: getStatus(req) },
    };
  }

  return {
    getStatus,
    updateSettings,
    createToken,
    removeToken,
    removeClient,
    removeAllClients,
  };
}

/**
 * Registers the optional `/api/mcp/*` route group (D12).
 * Flat `app.get` / `app.post` handlers only, always `Cache-Control: no-store`.
 */
export function createMcpSetupRoutes({ mcpSetupService }) {
  return (app) => {
    app.get('/api/mcp/status', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json(mcpSetupService.getStatus(req));
    });

    app.post('/api/mcp/settings', async (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const result = await mcpSetupService.updateSettings(req, req.body ?? {});
        res.status(result.statusCode).json(result.body);
      } catch (err) {
        next(err);
      }
    });

    app.post('/api/mcp/tokens', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const result = mcpSetupService.createToken(req, req.body ?? {});
      res.status(result.statusCode).json(result.body);
    });

    app.post('/api/mcp/tokens/:id/revoke', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const result = mcpSetupService.removeToken(req, req.params.id);
      res.status(result.statusCode).json(result.body);
    });

    app.post('/api/mcp/clients/:clientId/revoke', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const result = mcpSetupService.removeClient(req, req.params.clientId);
      res.status(result.statusCode).json(result.body);
    });

    app.post('/api/mcp/clients/revoke-all', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const result = mcpSetupService.removeAllClients(req, req.body ?? {});
      res.status(result.statusCode).json(result.body);
    });
  };
}

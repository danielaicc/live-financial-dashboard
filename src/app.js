import path from 'node:path';
import express from 'express';
import { ROOT_DIR } from './config.js';
import {
  addPlaidConnection,
  getConnection,
  listConnections,
  productionConnectionsUsed,
} from './services/connections.js';
import { cashSummary, listAccounts, listTransactions } from './services/queries.js';
import { syncAll, syncConnection } from './services/sync.js';
import {
  ManualEntryError,
  addManualEntry,
  addRepayment,
  deleteManualEntry,
  deleteRepayment,
  getManualEntry,
  listManualEntries,
  manualEntriesSummary,
  updateManualEntry,
} from './services/manualEntries.js';
import { PlaidApiError } from './plaid/client.js';
import { explainPlaidError, parseInvalidProducts } from './plaid/errors.js';
import {
  SettingsError,
  deleteGroup,
  listGroups,
  resolveAccountIds,
  saveGroup,
  setNickname,
} from './services/accountSettings.js';
import {
  REPORT_TYPES,
  accountsDetailed,
  categoriesInUse,
  interestReport,
  listConnectionsWithLiabilities,
  overview,
  report,
  reportCsv,
} from './services/reports.js';
import * as manualEntries from './services/manualEntries.js';
import { ACCOUNT_KINDS, addFileAccount, deleteFileAccount, setFileAccountBalance } from './services/accounts.js';
import { UiSettingsError, getUiSetting, setUiSetting } from './services/uiSettings.js';
import { ImportError, commitImport, guessAccount, listImports, planImport, readFile, undoImport } from './services/imports.js';

const MONEY_RE = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;
const toCentsParam = (v, name) => {
  if (v == null || v === '') return undefined;
  if (Array.isArray(v)) throw new SettingsError(`${name} must be an amount like 25 or 25.50.`);
  const raw = String(v).trim().replace(/^\$\s*/, '');
  if (!raw) return undefined;
  if (!MONEY_RE.test(raw)) throw new SettingsError(`${name} must be an amount like 25 or 25.50.`);
  return Math.round(Number(raw.replace(/,/g, '')) * 100);
};

/** Report filters from a query string (?from=&to=&accounts=1,2&group=&type=...). */
function filterFromQuery(db, q) {
  return {
    from: q.from || undefined,
    to: q.to || undefined,
    accountIds: resolveAccountIds(db, { accounts: q.accounts, group: q.group, scope: q.scope }),
    type: q.type || 'all',
    category: q.category || undefined,
    text: q.text ? String(q.text).slice(0, 100) : undefined,
    minAmountCents: toCentsParam(q.min, 'Minimum amount'),
    maxAmountCents: toCentsParam(q.max, 'Maximum amount'),
    direction: q.direction === 'in' || q.direction === 'out' ? q.direction : undefined,
    detailed: q.detailed === '1' || q.detailed === 'true',
    sort: q.sort,
    limit: q.limit,
    offset: q.offset,
  };
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CAPABILITY_NAMES = ['plaidSetup', 'linkSessions', 'password', 'diagnostics', 'backups'];

/**
 * Checks whether an `Origin` header matches the request's `Host` header
 * (host and port) or one of the configured non-loopback public hostnames (D10).
 */
function isAllowedOrigin(originHeader, hostHeader, publicHostnames) {
  let originUrl;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;

  const originHostname = originUrl.hostname.toLowerCase();
  if (publicHostnames.has(originHostname)) return true;

  if (!hostHeader) return false;
  try {
    const expected = new URL(`${originUrl.protocol}//${hostHeader}`);
    return originUrl.host.toLowerCase() === expected.host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Builds the web app. `plaid` is the client from plaid/client.js (or a fake
 * in tests). `afterLink` lets the server schedule a follow-up sync.
 * `connectionLimit` is how many real Plaid bank logins your plan allows for
 * life (10 on the free Trial plan); 0 means no limit. `updates` is the
 * checker from updates.js; without it the app never looks for new versions.
 * `routes` is an optional list of route-group registrars handed in by the
 * runtime (architecture D12), and `capabilities` declares which optional
 * groups are active.
 */
export function createApp({
  db,
  plaid,
  allowedHosts = [],
  afterLink = () => {},
  webLogin,
  connectionLimit = 0,
  mode,
  clientFingerprint = null,
  getProductionConnectionsUsed,
  onProductionConnectionStored,
  onTrialLimitReached,
  onLiabilitiesProductStatus,
  updates,
  version,
  instanceId,
  routes = [],
  capabilities = {},
}) {
  const app = express();
  app.disable('x-powered-by');
  const env = plaid.env;
  const appMode = mode ?? (env === 'sandbox' ? 'sandbox' : 'real');
  const hosts = new Set([...LOCAL_HOSTS, ...allowedHosts.map((h) => h.toLowerCase())]);
  const publicHostnames = new Set(
    allowedHosts
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h && h !== '*' && !LOCAL_HOSTS.has(h))
  );
  const anyHost = hosts.has('*');
  const plaidEnabled = plaid.enabled !== false;
  const appVersion = version ?? updates?.currentVersion ?? null;
  const appInstanceId = typeof instanceId === 'string' && instanceId.trim() ? instanceId.trim() : null;
  const capFlags = Object.fromEntries(CAPABILITY_NAMES.map((name) => [name, Boolean(capabilities[name])]));
  const getUsedConnections =
    typeof getProductionConnectionsUsed === 'function'
      ? () => getProductionConnectionsUsed()
      : () => productionConnectionsUsed(db, clientFingerprint);

  // Setup, Plaid help, link session, and backup routes must NEVER be cached —
  // including 401, 403, 415, and 400 answers produced by guards before the route handler runs.
  app.use((req, res, next) => {
    if (
      req.path.startsWith('/api/setup/') ||
      req.path.startsWith('/api/plaid/') ||
      req.path === '/api/link/sessions' ||
      req.path.startsWith('/api/link/sessions/') ||
      req.path === '/api/backups' ||
      req.path.startsWith('/api/backups/')
    ) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // Only answer requests addressed to this machine by an expected name.
  // Blocks "DNS rebinding" tricks where a website tries to reach the app.
  app.use((req, res, next) => {
    const host = (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!anyHost && !hosts.has(host)) return res.status(403).send('Host not allowed. Add it to ALLOWED_HOSTS in .env.');
    next();
  });

  // Refuse cross-site state changes twice over (architecture D10).
  const CROSS_SITE_ERROR =
    'Cross-site request blocked. If you are using a reverse proxy or tunnel, set WEB_PUBLIC_URL to your public address, or add its host name to ALLOWED_HOSTS, and restart.';
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite.trim()) {
      const site = fetchSite.trim().toLowerCase();
      if (site !== 'same-origin' && site !== 'none') {
        return res.status(403).json({ error: CROSS_SITE_ERROR });
      }
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.trim()) {
      if (!isAllowedOrigin(origin.trim(), req.headers.host || '', publicHostnames)) {
        return res.status(403).json({ error: CROSS_SITE_ERROR });
      }
    }
    next();
  });

  // Every change goes through a JSON POST. Browsers will not send those from
  // other websites without permission, which this app never grants.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !req.is('application/json')) {
      return res.status(415).json({ error: 'Expected a JSON request.' });
    }
    next();
  });
  // Bank files for import can be a few MB; backup uploads can be larger; everything else stays small.
  // Large parsers run AFTER webLogin.guard so unauthenticated remote callers are rejected with 401
  // before the server reads or parses multi-megabyte request bodies.
  const smallJson = express.json({ limit: '100kb' });
  const importJson = express.json({ limit: '15mb' });
  const backupJson = express.json({ limit: '50mb' });
  const isLargeJsonPath = (p) =>
    p === '/api/backups/inspect' || p === '/api/backups/restore' || p.startsWith('/api/import');
  app.use((req, res, next) => {
    if (isLargeJsonPath(req.path)) return next();
    return smallJson(req, res, next);
  });

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Health check for the local launcher, Docker and cloud hosts. No sign-in
  // required, and reveals nothing except the app identifier, version, and
  // (when started by the local launcher) a random per-start instance id.
  app.get('/healthz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const payload = { ok: true, app: 'personal-finance-dashboard', version: appVersion };
    if (appInstanceId) payload.instance = appInstanceId;
    res.json(payload);
  });

  // Opened from another device through the public address: sign in first.
  if (webLogin) {
    webLogin.routes(app);
    app.use(webLogin.guard);
  }

  app.use((req, res, next) => {
    if (req.path === '/api/backups/inspect' || req.path === '/api/backups/restore') {
      return backupJson(req, res, next);
    }
    if (req.path.startsWith('/api/import')) {
      return importJson(req, res, next);
    }
    return next();
  });

  let syncInFlight = null;
  const runSyncAll = () => {
    syncInFlight ??= syncAll(db, plaid).finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  };
  app.locals.runSyncAll = runSyncAll;
  app.locals.getSyncInFlight = () => syncInFlight;

  app.get('/api/status', (req, res) => {
    res.json({
      environment: env,
      mode: appMode,
      plaidEnabled,
      connections: listConnectionsWithLiabilities(db, env),
      productionConnectionsUsed: getUsedConnections(),
      connectionLimit,
      syncing: Boolean(syncInFlight),
      capabilities: capFlags,
    });
  });

  // Step 1 of linking: get a Link token. With connectionId, opens Link in
  // update mode to fix a connection that needs a fresh bank login.
  app.post('/api/link/token', async (req, res, next) => {
    try {
      const { connectionId, addProducts } = req.body ?? {};
      let accessToken;
      if (connectionId != null) {
        const conn = getConnection(db, Number(connectionId));
        if (!conn || conn.environment !== env) return res.status(404).json({ error: 'Connection not found.' });
        accessToken = conn.access_token;
      } else if (env === 'production' && connectionLimit > 0 && getUsedConnections() >= connectionLimit) {
        return res.status(409).json({
          error: `All ${connectionLimit} Plaid connections on your plan are used. See docs/PLAID.md for options.`,
          code: 'TRIAL_CONNECTION_LIMIT',
          help: explainPlaidError('TRIAL_CONNECTION_LIMIT'),
        });
      }
      // Only "liabilities" (card APRs and statements) may be added this way.
      const extra = accessToken && Array.isArray(addProducts) ? addProducts.filter((p) => p === 'liabilities') : [];
      if (accessToken) {
        return res.json(await plaid.createLinkToken({ accessToken, ...(extra.length ? { addProducts: extra } : {}) }));
      }

      // New connection: ask for Liabilities first; if Plaid refuses only
      // Liabilities, retry once without it and record the status so turning
      // Liabilities on later heals by itself (plaid-wizard.md).
      try {
        const token = await plaid.createLinkToken({});
        onLiabilitiesProductStatus?.(env, 'ok');
        return res.json(token);
      } catch (err) {
        if (err instanceof PlaidApiError && err.code === 'INVALID_PRODUCT') {
          const missing = parseInvalidProducts(err.message);
          if (missing.length === 1 && missing[0] === 'liabilities') {
            const token = await plaid.createLinkToken({ includeLiabilities: false });
            onLiabilitiesProductStatus?.(env, 'missing');
            return res.json(token);
          }
        }
        if (err instanceof PlaidApiError && err.code === 'TRIAL_CONNECTION_LIMIT') {
          onTrialLimitReached?.();
        }
        throw err;
      }
    } catch (err) {
      next(err);
    }
  });

  // Step 2 of linking: Link succeeded in the browser; save the connection and sync it.
  app.post('/api/link/exchange', async (req, res, next) => {
    try {
      const { publicToken } = req.body ?? {};
      if (typeof publicToken !== 'string' || !publicToken) {
        return res.status(400).json({ error: 'publicToken is required.' });
      }
      let connectionId;
      try {
        connectionId = await addPlaidConnection(db, plaid, publicToken, {
          plaidClient: clientFingerprint,
          onStored: ({ isNew }) => {
            if (env === 'production') onProductionConnectionStored?.({ isNew });
          },
        });
      } catch (err) {
        if (err instanceof PlaidApiError && err.code === 'TRIAL_CONNECTION_LIMIT') {
          onTrialLimitReached?.();
        }
        throw err;
      }
      const result = await syncConnection(db, plaid, connectionId);
      afterLink(connectionId);
      res.json({ connectionId, sync: result });
    } catch (err) {
      next(err);
    }
  });

  // After an update-mode Link finishes, the connection works again: re-sync it.
  app.post('/api/link/repaired', async (req, res, next) => {
    try {
      const conn = getConnection(db, Number(req.body?.connectionId));
      if (!conn || conn.environment !== env) return res.status(404).json({ error: 'Connection not found.' });
      res.json({ sync: await syncConnection(db, plaid, conn.id, { forceLiabilities: true }) });
    } catch (err) {
      next(err);
    }
  });

  // Which version is installed, and whether a newer release is out.
  app.get('/api/version', (req, res) => {
    res.json(updates ? updates.status() : { current: null, checking: false, latest: null, updateAvailable: false, url: null, cloudHost: null });
  });

  app.post('/api/sync', async (req, res, next) => {
    try {
      res.json({ results: await runSyncAll() });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/accounts', (req, res) => {
    const accounts = listAccounts(db, env);
    res.json({ summary: cashSummary(accounts), accounts });
  });

  app.get('/api/transactions', (req, res) => {
    const { accountId, from, to, limit, offset } = req.query;
    res.json({ transactions: listTransactions(db, env, { accountId, from, to, limit, offset }) });
  });

  // Manual entries (loans and gifts that never pass through a linked account).
  // Changes are JSON POSTs, like everything else that changes data.
  app.get('/api/manual-entries', (req, res) => {
    const { type, counterparty, from, to, openOnly } = req.query;
    res.json({
      summary: manualEntriesSummary(db),
      entries: listManualEntries(db, { type, counterparty, from, to, openOnly }),
    });
  });

  app.get('/api/manual-entries/:id', (req, res) => {
    const entry = getManualEntry(db, req.params.id);
    if (!entry) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ entry });
  });

  app.post('/api/manual-entries', (req, res) => {
    res.status(201).json({ entry: addManualEntry(db, req.body ?? {}) });
  });

  app.post('/api/manual-entries/:id/update', (req, res) => {
    const entry = updateManualEntry(db, req.params.id, req.body ?? {});
    if (!entry) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ entry });
  });

  app.post('/api/manual-entries/:id/delete', (req, res) => {
    if (!deleteManualEntry(db, req.params.id)) return res.status(404).json({ error: 'Entry not found.' });
    res.json({ deleted: true });
  });

  app.post('/api/manual-entries/:id/repayments', (req, res) => {
    if (!getManualEntry(db, req.params.id)) return res.status(404).json({ error: 'Entry not found.' });
    res.status(201).json({ entry: addRepayment(db, req.params.id, req.body ?? {}) });
  });

  app.post('/api/manual-entries/repayments/:repaymentId/delete', (req, res) => {
    if (!deleteRepayment(db, req.params.repaymentId)) return res.status(404).json({ error: 'Repayment not found.' });
    res.json({ deleted: true });
  });

  // --- Dashboard and reports -------------------------------------------------
  app.get('/api/overview', (req, res) => {
    const accountIds = resolveAccountIds(db, { accounts: req.query.accounts, group: req.query.group, scope: req.query.scope });
    res.json(overview(db, env, { month: req.query.month || undefined, accountIds, manual: manualEntries }));
  });

  app.get('/api/report', (req, res) => {
    res.json(report(db, env, filterFromQuery(db, req.query)));
  });

  app.get('/api/report.csv', (req, res) => {
    const f = filterFromQuery(db, req.query);
    const name = `transactions-${f.from || 'start'}-to-${f.to || 'today'}.csv`.replace(/[^\w.-]/g, '');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(reportCsv(db, env, f));
  });

  app.get('/api/interest', (req, res) => {
    const accountIds = resolveAccountIds(db, { accounts: req.query.accounts, group: req.query.group, scope: req.query.scope });
    res.json(interestReport(db, env, { from: req.query.from || undefined, to: req.query.to || undefined, accountIds }));
  });

  app.get('/api/ui-settings/:key', (req, res) => {
    res.json({ value: getUiSetting(db, req.params.key) });
  });

  app.post('/api/ui-settings/:key', (req, res) => {
    res.json({ value: setUiSetting(db, req.params.key, req.body?.value ?? null) });
  });

  app.get('/api/meta', (req, res) => {
    res.json({
      accounts: accountsDetailed(db, env),
      groups: listGroups(db),
      categories: categoriesInUse(db, env),
      report_types: REPORT_TYPES,
      account_kinds: Object.entries(ACCOUNT_KINDS).map(([value, k]) => ({ value, label: k.label })),
    });
  });

  // Accounts you add yourself (no bank connection), for importing bank files.
  app.post('/api/accounts', (req, res) => {
    const id = addFileAccount(db, req.body ?? {});
    res.status(201).json({ id, accounts: accountsDetailed(db, env) });
  });

  app.post('/api/accounts/:id/balance', (req, res) => {
    if (!setFileAccountBalance(db, req.params.id, req.body?.balance)) {
      return res.status(404).json({ error: 'That is not an account you added yourself.' });
    }
    res.json({ accounts: accountsDetailed(db, env) });
  });

  app.post('/api/accounts/:id/delete', (req, res) => {
    const r = deleteFileAccount(db, req.params.id);
    if (!r) return res.status(404).json({ error: 'Only accounts you added yourself can be deleted here.' });
    res.json(r);
  });

  // Your short names for accounts, and your groups of accounts.
  app.post('/api/accounts/:id/nickname', (req, res) => {
    if (!setNickname(db, req.params.id, req.body?.nickname)) return res.status(404).json({ error: 'Account not found.' });
    res.json({ accounts: accountsDetailed(db, env) });
  });

  app.post('/api/groups', (req, res) => {
    res.status(201).json({ group: saveGroup(db, { name: req.body?.name, accountIds: req.body?.accountIds }) });
  });

  app.post('/api/groups/:id/update', (req, res) => {
    const group = saveGroup(db, { id: req.params.id, name: req.body?.name, accountIds: req.body?.accountIds });
    if (!group) return res.status(404).json({ error: 'Group not found.' });
    res.json({ group });
  });

  app.post('/api/groups/:id/delete', (req, res) => {
    if (!deleteGroup(db, req.params.id)) return res.status(404).json({ error: 'Group not found.' });
    res.json({ deleted: true });
  });

  // --- Importing older history from bank files (CSV, QFX/OFX) ---------------
  const prepareImport = (body) => {
    const { filename = '', content = '', accountId } = body ?? {};
    const accounts = accountsDetailed(db, env);
    const guessed = readFile({ filename, content });
    const isCard = accounts.find((a) => a.id === Number(accountId))?.is_card ?? null;
    const parsed = guessed.format === 'generic_csv' && isCard != null ? readFile({ filename, content }, { isCard }) : guessed;
    if (!parsed.rows.length) throw new ImportError('No transactions found in this file.');
    const guess = guessAccount(accounts, { filename, parsed });
    const chosen = accountId != null && accountId !== '' ? Number(accountId) : guess.account_id;
    const plan = chosen != null ? planImport(db, { accountId: chosen, parsed }) : null;
    return { filename, content, parsed, guess, plan };
  };
  const describePlan = ({ parsed, guess, plan }) => ({
    format: parsed.format,
    bank: parsed.bank,
    rows_in_file: parsed.rows.length,
    skipped_lines: parsed.skipped_lines.slice(0, 20),
    suggested_account_id: guess.account_id,
    suggestion_reason: guess.reason,
    account_id: plan?.account.id ?? null,
    first_date: plan?.first_date ?? null,
    last_date: plan?.last_date ?? null,
    plaid_history_starts: plan?.plaid_history_starts ?? null,
    new_count: plan?.new.length ?? null,
    already_imported: plan?.already_imported ?? null,
    already_synced: plan?.already_synced ?? null,
    sample: (plan?.new ?? []).slice(0, 15).map(({ key, fitid, ...r }) => r),
  });

  app.post('/api/import/preview', (req, res) => {
    res.json(describePlan(prepareImport(req.body)));
  });

  app.post('/api/import/commit', (req, res) => {
    const prepared = prepareImport(req.body);
    if (!prepared.plan) throw new ImportError('Pick which account this file belongs to.');
    const saved = commitImport(db, prepared);
    res.json({ ...describePlan(prepared), ...saved });
  });

  app.get('/api/imports', (req, res) => {
    res.json({ imports: listImports(db) });
  });

  app.post('/api/imports/:id/undo', (req, res) => {
    const r = undoImport(db, req.params.id);
    if (!r) return res.status(404).json({ error: 'Import not found.' });
    res.json(r);
  });

  // Optional server-only route groups handed in by the runtime (architecture D12).
  for (const register of routes) {
    register(app);
  }

  app.use(express.static(path.join(ROOT_DIR, 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.type === 'entity.too.large') {
      if (req.path.startsWith('/api/backups/')) {
        return res.status(413).json({
          ok: false,
          code: 'BACKUP_TOO_LARGE',
          error: 'This backup file is too large to restore here (maximum 35 MB).',
        });
      }
      return res.status(413).json({ error: 'That file is too big. Download a shorter date range.' });
    }
    // D6 rule 8 & D12 limit 4: malformed JSON returns a generic 400 and logs only
    // the error type, because Node's JSON SyntaxError message can quote raw input.
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
      console.error(err.name || 'SyntaxError');
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    if (err instanceof ManualEntryError || err instanceof SettingsError || err instanceof RangeError || err instanceof ImportError
      || err instanceof UiSettingsError) {
      return res.status(400).json({ error: err.message });
    }
    if (err instanceof PlaidApiError) {
      return res.status(502).json({
        error: err.message,
        code: err.code,
        help: explainPlaidError(err.code, { message: err.message }),
        ...(err.request_id ? { request_id: err.request_id } : {}),
      });
    }
    console.error(err instanceof Error ? err.message : err);
    res.status(500).json({ error: 'Something went wrong. Check the app log for details.' });
  });

  return app;
}

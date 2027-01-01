import path from 'node:path';
import express from 'express';
import { ROOT_DIR } from './config.js';
import { productionConnectionsUsed, removePlaidConnection, setConnectionNickname } from './services/connections.js';
import { cashSummary, listAccounts, listTransactions } from './services/queries.js';
import { syncAll } from './services/sync.js';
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
import { explainPlaidError } from './plaid/errors.js';
import {
  SettingsError,
  deleteGroup,
  listGroups,
  resolveAccountIds,
  saveGroup,
  setAccountHidden,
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
  reportCsvWithMeta,
} from './services/reports.js';
import * as manualEntries from './services/manualEntries.js';
import { ACCOUNT_KINDS, addFileAccount, deleteFileAccount, setFileAccountBalance } from './services/accounts.js';
import { UiSettingsError, getUiSetting, setUiSetting } from './services/uiSettings.js';
import { correctStatement } from './services/statements.js';
import { ImportError, commitImport, guessAccount, listImports, planImport, readFile, undoImport } from './services/imports.js';
import { mainCurrency } from './services/currency.js';
import { cardPayoffPlan } from './services/payoff.js';
import { LoanError, addLoan, loansOverview, updateLoan } from './services/loans.js';
import {
  InvestmentError,
  addHolding,
  investmentsOverview,
  previewHoldingsFile,
  removeHolding,
  saveHoldingsFile,
  updateHolding,
  updatePrices,
  useHoldingsAsBalance,
} from './services/investments.js';
import {
  CorrectionError,
  accountsForTyping,
  addTransaction,
  confirmCategories,
  correctMany, correctTransaction,
  deleteRule,
  deleteTransaction,
  listChanges,
  listRules,
  orderRules,
  previewRule,
  previewRules,
  resetCategory,
  saveRule,
  toCheck,
  transactionForFixing,
  undoChange,
  updateTransaction,
} from './services/corrections.js';
import { addPeople, deletePerson, listPeople, renamePerson, setAccountOwner } from './services/people.js';
import { approveSuggestion, dismissSuggestion, listSuggestions } from './services/suggestions.js';
import { CATEGORY_OPTIONS } from './services/classification.js';
import { balanceHistoryDetailed } from './services/dashboard.js';
import {
  ESTIMATE_STRATEGIES,
  PROPERTY_TYPES,
  PropertyError,
  VALUATION_SOURCES,
  addPropertyValuation,
  createProperty,
  deleteProperty,
  deletePropertyValuation,
  listProperties,
  netWorthBreakdown,
  updateProperty,
} from './services/properties.js';
import {
  CreditProfileError,
  addCreditFactors,
  addCreditScore,
  deleteCreditFactors,
  deleteCreditScore,
  getCreditProfile,
  updateCreditFactors,
  updateCreditScore,
} from './services/creditProfile.js';

import {
  UpcomingError,
  addScheduledPayment,
  deleteScheduledPayment,
  hideRecurring,
  unhideRecurring,
  upcomingPayments,
  updateScheduledPayment,
} from './services/upcoming.js';
import { spendingPace } from './services/pace.js';
import { okUntilPayday } from './services/payday.js';
import { BudgetError, budgetOverview, saveBudget } from './services/budget.js';
import { moneyBriefing } from './services/briefing.js';
import { GoalError, addGoal, deleteGoal, goalsOverview, updateGoal } from './services/goals.js';

import { AttentionError, needsAttention, putAway, restoreAll, saveAttentionSettings } from './services/attention.js';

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
    accountIds: resolveAccountIds(db, { accounts: q.accounts, group: q.group, scope: q.scope, person: q.person }),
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
const CAPABILITY_NAMES = [
  'plaidSetup',
  'linkSessions',
  'password',
  'diagnostics',
  'backups',
  'mcpSetup',
  'realEstateSetup',
  'inAppUpdates',
  'sampleData',
  'folders',
  'bankFeeds',
];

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
 * in tests). `connectionLimit` is how many real Plaid bank logins your plan
 * allows for life (10 on the free Trial plan); 0 means no limit. `updates` is
 * the checker from updates.js; without it the app never looks for new versions.
 * `sampleData` ({ start, handle }) answers visits to the made-up data, which
 * lives in a database of its own; without it the choice is not offered.
 * `folderAlerts` reports on the weekly backup and the watched folder, where
 * the app runs on a computer with folders (services/folders.js).
 * `bankFeeds` (services/bankFeeds.js) adds banks that arrive through SimpleFIN.
 * `routes` is an optional list of route-group registrars handed in by the
 * runtime (architecture D12), `preAuthRoutes` mounts protocol endpoints such
 * as `/mcp` and OAuth 2.1 after the Host allow-list and security headers but
 * before the dashboard JSON-only gate and `webLogin.guard`, and `capabilities`
 * declares which optional groups are active.
 */
export function createApp({
  db,
  plaid,
  allowedHosts = [],
  webLogin,
  connectionLimit = 0,
  mode,
  linkMode = 'auto',
  clientFingerprint = null,
  getProductionConnectionsUsed,
  onBeforeConnectionRemoved,
  refreshProperty,
  addressSuggest,
  updates,
  sampleData = null,
  folderAlerts = null,
  bankFeeds = null,
  version,
  instanceId,
  preAuthRoutes = [],
  routes = [],
  capabilities = {},
}) {
  const app = express();
  app.disable('x-powered-by');
  // Reverse proxies / tunnels / cloud hosts connect from loopback and pass the
  // visitor's address in X-Forwarded-For; trust only that local hop.
  app.set('trust proxy', 'loopback');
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
  if (sampleData) capFlags.sampleData = true;
  if (bankFeeds) capFlags.bankFeeds = true;
  const getUsedConnections =
    typeof getProductionConnectionsUsed === 'function'
      ? () => getProductionConnectionsUsed()
      : () => productionConnectionsUsed(db, clientFingerprint);

  // Setup, Plaid help, link session, backup, and MCP/OAuth routes must NEVER be cached —
  // including 401, 403, 415, and 400 answers produced by guards before the route handler runs.
  app.use((req, res, next) => {
    const p = req.path;
    if (
      p.startsWith('/api/setup/') ||
      p.startsWith('/api/plaid/') ||
      p === '/api/link/sessions' ||
      p.startsWith('/api/link/sessions/') ||
      p.startsWith('/api/connections/') ||
      p === '/api/backups' ||
      p.startsWith('/api/backups/') ||
      p.startsWith('/api/auto-backup') ||
      p.startsWith('/api/watched-folder') ||
      p.startsWith('/api/folders/') ||
      p === '/api/version' ||
      p.startsWith('/api/updates/') ||
      p === '/api/mcp' ||
      p.startsWith('/api/mcp/') ||
      p === '/mcp' ||
      p === '/authorize' ||
      p.startsWith('/authorize/') ||
      p === '/token' ||
      p === '/register' ||
      p === '/revoke' ||
      p.startsWith('/.well-known/oauth-')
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

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    next();
  });

  // Protocol routes mounted before dashboard JSON-only & cookie-login guards
  // (e.g. Bearer-authenticated /mcp and OAuth 2.1 form-encoded endpoints).
  for (const register of preAuthRoutes) {
    register(app);
  }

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
  } else {
    app.get('/api/session', (req, res) => {
      res.json({ remote: false, signedIn: false, authEnabled: false });
    });
  }

  // Looking around with sample data is a visit by one browser tab, not a mode of
  // the server: the tab marks its requests, and every marked API request is
  // answered from the sample database. None of the real routes below ever see it.
  if (sampleData) {
    app.post('/api/sample-data/start', async (req, res, next) => {
      try {
        await sampleData.start();
        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    });
    app.use(async (req, res, next) => {
      if (req.headers['x-sample-data'] !== '1' || !req.path.startsWith('/api/')) return next();
      try {
        res.setHeader('Cache-Control', 'no-store');
        await sampleData.handle(req, res);
      } catch (err) {
        next(err);
      }
    });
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

  const syncBanks = async (opts = {}) => [...(await syncAll(db, plaid, opts)), ...(bankFeeds ? await bankFeeds.sync(opts) : [])];
  let syncInFlight = null;
  const runSyncAll = (opts = {}) => {
    if (opts?.fullHistory || opts?.connectionId != null) {
      const run = () => syncBanks(opts);
      const p = (syncInFlight ? syncInFlight.catch(() => {}).then(run) : run()).finally(() => {
        if (syncInFlight === p) syncInFlight = null;
      });
      syncInFlight = p;
      return p;
    }
    syncInFlight ??= syncBanks().finally(() => {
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
      linkMode: linkMode || 'auto',
      connections: listConnectionsWithLiabilities(db, env),
      productionConnectionsUsed: getUsedConnections(),
      connectionLimit,
      syncing: Boolean(syncInFlight),
      capabilities: capFlags,
    });
  });

  // Which version is installed, and whether a newer release is out.
  app.get('/api/version', async (req, res) => {
    if (!updates) {
      return res.json({
        current: null,
        checking: false,
        latest: null,
        updateAvailable: false,
        url: null,
        repo: null,
        releasesUrl: null,
        cloudHost: null,
        installMethod: null,
        deployRepo: null,
        deployRepoUrl: null,
        syncActionsUrl: null,
        syncWorkflowUrl: null,
        manageUrl: null,
        checkedAt: null,
        lastCheckOk: null,
        checkError: null,
      });
    }
    const wantRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    if (typeof updates.refresh === 'function') {
      if (wantRefresh) {
        await updates.refresh({ force: true });
      } else if (updates.awaitRefresh && typeof updates.needsRefresh === 'function' && updates.needsRefresh()) {
        await updates.refresh();
      }
    }
    res.json(updates.status());
  });

  app.post('/api/sync', async (req, res, next) => {
    try {
      const fullHistory = req.body?.fullHistory === true || req.query?.fullHistory === '1';
      const rawConnId = req.body?.connectionId ?? req.query?.connectionId;
      let connectionId = null;
      if (rawConnId != null && rawConnId !== '') {
        connectionId = Number(rawConnId);
        if (!Number.isInteger(connectionId) || connectionId <= 0) {
          return res.status(400).json({ error: 'Invalid connectionId.' });
        }
      }
      const results =
        fullHistory || connectionId != null
          ? await runSyncAll({ fullHistory, connectionId })
          : await runSyncAll();
      res.json({ results });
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

  // --- Fixing categories, names and notes ------------------------------------
  // Rules, the "to check" list and recent changes, for the Categories page.
  app.get('/api/corrections', (req, res) => {
    res.json({
      to_check: toCheck(db, env),
      rules: listRules(db),
      changes: listChanges(db),
      typing_accounts: accountsForTyping(db),
    });
  });

  app.post('/api/corrections/confirm', (req, res) => {
    res.json(confirmCategories(db, env, req.body?.transaction_ids));
  });

  app.post('/api/corrections/:id/undo', (req, res) => {
    res.json(undoChange(db, req.params.id));
  });

  // --- Changes AI apps suggested ----------------------------------------------
  // The only way a suggestion takes effect. AI apps cannot reach these routes:
  // their access works on /mcp alone, and these need the dashboard's sign-in.
  app.get('/api/suggestions', (req, res) => {
    res.json({ waiting: listSuggestions(db, env) });
  });

  app.post('/api/suggestions/:id/approve', (req, res) => {
    res.json(approveSuggestion(db, env, req.params.id, { transactionIds: req.body?.transaction_ids }));
  });

  app.post('/api/suggestions/:id/dismiss', (req, res) => {
    res.json(dismissSuggestion(db, req.params.id));
  });

  app.post('/api/category-rules', (req, res) => {
    res.status(201).json(saveRule(db, req.body ?? {}));
  });

  // What a rule would change among transactions already here; saves nothing.
  app.post('/api/category-rules/preview', (req, res) => {
    res.json(previewRule(db, env, req.body ?? {}, { id: req.body?.id }));
  });

  app.post('/api/category-rules/order', (req, res) => {
    res.json({ ...orderRules(db, req.body?.ids), rules: listRules(db) });
  });

  app.post('/api/category-rules/:id/update', (req, res) => {
    res.json(saveRule(db, req.body ?? {}, { id: req.params.id }));
  });

  app.post('/api/category-rules/:id/delete', (req, res) => {
    res.json(deleteRule(db, req.params.id));
  });

  app.post('/api/transactions', (req, res) => {
    res.status(201).json({ transaction: addTransaction(db, env, req.body ?? {}) });
  });

  app.post('/api/transactions/correct', (req, res) => {
    res.json(correctMany(db, env, req.body?.transaction_ids, req.body?.category));
  });

  app.get('/api/transactions/:id', (req, res) => {
    res.json(transactionForFixing(db, env, req.params.id));
  });

  app.post('/api/transactions/:id/correct', (req, res) => {
    res.json(correctTransaction(db, env, req.params.id, req.body ?? {}));
  });

  app.post('/api/transactions/:id/reset-category', (req, res) => {
    res.json(resetCategory(db, env, req.params.id));
  });

  app.post('/api/transactions/:id/update', (req, res) => {
    res.json({ transaction: updateTransaction(db, env, req.params.id, req.body ?? {}) });
  });

  app.post('/api/transactions/:id/delete', (req, res) => {
    res.json(deleteTransaction(db, env, req.params.id));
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
    const accountIds = resolveAccountIds(db, { accounts: req.query.accounts, group: req.query.group, scope: req.query.scope, person: req.query.person });
    res.json(overview(db, env, { month: req.query.month || undefined, accountIds, ownerAccountIds: resolveAccountIds(db, { person: req.query.person }), manual: manualEntries }));
  });

  // --- Upcoming payments (Calendar) --------------------------------------------
  app.get('/api/upcoming', (req, res) => {
    const { month, from, to, accounts, group, scope, person } = req.query;
    const accountIds = resolveAccountIds(db, { accounts, group, scope, person });
    res.json(upcomingPayments(db, env, { month: month || undefined, from: from || undefined, to: to || undefined, accountIds }));
  });

  // Its choices (amount to keep, accounts to count) are the 'payday' ui-setting.
  app.get('/api/payday', (req, res) => {
    const accountIds = resolveAccountIds(db, { person: req.query.person });
    res.json(okUntilPayday(db, env, { amountCents: toCentsParam(req.query.amount, 'amount') ?? null, accountIds }));
  });

  app.post('/api/upcoming/scheduled', (req, res) => {
    res.status(201).json({ payment: addScheduledPayment(db, req.body ?? {}) });
  });

  app.post('/api/upcoming/scheduled/:id/update', (req, res) => {
    const payment = updateScheduledPayment(db, req.params.id, req.body ?? {});
    if (!payment) return res.status(404).json({ error: 'Payment not found.' });
    res.json({ payment });
  });

  app.post('/api/upcoming/scheduled/:id/delete', (req, res) => {
    if (!deleteScheduledPayment(db, req.params.id)) return res.status(404).json({ error: 'Payment not found.' });
    res.json({ deleted: true });
  });

  app.post('/api/upcoming/hide', (req, res) => {
    hideRecurring(db, req.body ?? {});
    res.json({ hidden: true });
  });

  app.post('/api/upcoming/unhide', (req, res) => {
    unhideRecurring(db, req.body?.key);
    res.json({ hidden: false });
  });

  // --- Budget ----------------------------------------------------------------------
  app.get('/api/budget', (req, res) => {
    res.json(budgetOverview(db, env, { month: req.query.month || undefined }));
  });

  // Sets, changes and removes amounts, from this month on.
  app.post('/api/budget', (req, res) => {
    res.json(saveBudget(db, req.body?.changes));
  });

  // --- Weekly briefing ---------------------------------------------------------------
  app.get('/api/briefing', async (req, res, next) => {
    try {
      const folders = folderAlerts ? await folderAlerts() : null;
      res.json(moneyBriefing(db, env, { manual: manualEntries, folders }));
    } catch (err) {
      next(err);
    }
  });

  // --- Goals and cushion -------------------------------------------------------------
  // The cushion's choices (months to aim for, accounts to count) are the 'cushion' ui-setting.
  app.get('/api/goals', (req, res) => {
    res.json(goalsOverview(db, env));
  });

  app.post('/api/goals', (req, res) => {
    res.status(201).json({ id: addGoal(db, env, req.body ?? {}) });
  });

  app.post('/api/goals/:id/update', (req, res) => {
    if (!updateGoal(db, env, req.params.id, req.body ?? {})) return res.status(404).json({ error: 'Goal not found.' });
    res.json({ updated: true });
  });

  app.post('/api/goals/:id/delete', (req, res) => {
    if (!deleteGoal(db, req.params.id)) return res.status(404).json({ error: 'Goal not found.' });
    res.json({ deleted: true });
  });

  // --- Needs attention (Overview) ------------------------------------------------
  app.get('/api/attention', async (req, res, next) => {
    try {
      const folders = folderAlerts ? await folderAlerts() : null;
      res.json(needsAttention(db, env, { folders, accountIds: resolveAccountIds(db, { person: req.query.person }) }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/attention/put-away', (req, res) => {
    res.json(putAway(db, { key: req.body?.key, snooze: req.body?.snooze === true }));
  });

  app.post('/api/attention/restore', (req, res) => {
    restoreAll(db);
    res.json({ restored: true });
  });

  app.post('/api/attention/settings', (req, res) => {
    saveAttentionSettings(db, req.body ?? {});
    res.json({ saved: true });
  });

  app.get('/api/report', (req, res) => {
    res.json(report(db, env, filterFromQuery(db, req.query)));
  });

  app.get('/api/spending-pace', (req, res) => {
    const q = req.query;
    res.json(spendingPace(db, env, { accountIds: resolveAccountIds(db, { accounts: q.accounts, group: q.group, scope: q.scope, person: q.person }) }));
  });

  app.get('/api/report.csv', (req, res) => {
    const f = filterFromQuery(db, req.query);
    const name = `transactions-${f.from || 'start'}-to-${f.to || 'today'}.csv`.replace(/[^\w.-]/g, '');
    const { csv, total, exported, truncated } = reportCsvWithMeta(db, env, f);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('X-Total-Rows', String(total));
    res.setHeader('X-Exported-Rows', String(exported));
    res.setHeader('X-Truncated', String(truncated));
    res.send(csv);
  });

  app.get('/api/interest', (req, res) => {
    const accountIds = resolveAccountIds(db, { accounts: req.query.accounts, group: req.query.group, scope: req.query.scope, person: req.query.person });
    res.json(interestReport(db, env, { from: req.query.from || undefined, to: req.query.to || undefined, accountIds }));
  });

  app.post('/api/cards/payoff-plan', (req, res) => {
    const b = req.body ?? {};
    const own = resolveAccountIds(db, { person: b.person });
    const asked =
      b.accounts || b.group
        ? resolveAccountIds(db, { accounts: b.accounts, group: b.group, scope: 'cards' })
        : Array.isArray(b.accountIds)
          ? b.accountIds.map(Number).filter(Number.isInteger)
          : null;
    const accountIds = own && asked ? asked.filter((id) => own.includes(id)) : own ?? asked;
    res.json(
      cardPayoffPlan(db, env, {
        monthlyBudget: b.monthlyBudget,
        monthlyBudgetCents: b.monthlyBudgetCents,
        extraDelta: b.extraDelta,
        extraDeltaCents: b.extraDeltaCents,
        aprOverrides: b.aprOverrides,
        accountIds,
        startMonth: b.startMonth || undefined,
      })
    );
  });

  // --- Loan payoff (mortgages, car loans, student loans) -----------------------
  app.get('/api/loans', (req, res) => {
    res.json(loansOverview(db, env, { extra: req.query.extra, accountIds: resolveAccountIds(db, { person: req.query.person }) }));
  });

  app.post('/api/loans', (req, res) => {
    res.status(201).json({ id: addLoan(db, req.body ?? {}) });
  });

  app.post('/api/loans/:id/update', (req, res) => {
    if (!updateLoan(db, env, req.params.id, req.body ?? {})) return res.status(404).json({ error: 'Loan not found.' });
    res.json({ updated: true });
  });

  // --- Investments: what each account holds ------------------------------------
  app.get('/api/investments', (req, res) => {
    res.json(investmentsOverview(db, env, { accountIds: resolveAccountIds(db, { person: req.query.person }) }));
  });

  app.post('/api/investments/holdings', (req, res) => {
    res.status(201).json({ id: addHolding(db, env, req.body ?? {}) });
  });

  app.post('/api/investments/holdings/:id/update', (req, res) => {
    if (!updateHolding(db, env, req.params.id, req.body ?? {})) return res.status(404).json({ error: 'Holding not found.' });
    res.json({ updated: true });
  });

  app.post('/api/investments/holdings/:id/delete', (req, res) => {
    if (!removeHolding(db, env, req.params.id)) return res.status(404).json({ error: 'Holding not found.' });
    res.json({ deleted: true });
  });

  app.post('/api/investments/accounts/:id/prices', (req, res) => {
    updatePrices(db, env, req.params.id, req.body ?? {});
    res.json({ updated: true });
  });

  app.post('/api/investments/accounts/:id/use-total', (req, res) => {
    useHoldingsAsBalance(db, env, req.params.id);
    res.json({ updated: true });
  });

  // Under /api/import so that files get the larger size limit.
  app.post('/api/import/holdings/preview', (req, res) => {
    res.json(previewHoldingsFile(db, env, req.body ?? {}));
  });

  app.post('/api/import/holdings/save', (req, res) => {
    res.json(saveHoldingsFile(db, env, req.body ?? {}));
  });

  app.get('/api/ui-settings/:key', (req, res) => {
    res.json({ value: getUiSetting(db, req.params.key) });
  });

  app.post('/api/ui-settings/:key', (req, res) => {
    res.json({ value: setUiSetting(db, req.params.key, req.body?.value ?? null) });
  });

  app.get('/api/meta', (req, res) => {
    const all = accountsDetailed(db, env, { includeHidden: true });
    const visible = all.filter((a) => !a.is_hidden);
    res.json({
      currency: mainCurrency(visible),
      accounts: visible,
      hidden_accounts: all.filter((a) => a.is_hidden),
      groups: listGroups(db),
      people: listPeople(db),
      categories: categoriesInUse(db, env),
      category_options: CATEGORY_OPTIONS,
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

  // Your short names, visibility, bank connections, and groups of accounts.
  app.post('/api/accounts/:id/nickname', (req, res) => {
    if (!setNickname(db, req.params.id, req.body?.nickname)) return res.status(404).json({ error: 'Account not found.' });
    res.json({ accounts: accountsDetailed(db, env) });
  });

  app.post('/api/accounts/:id/hidden', (req, res) => {
    if (!setAccountHidden(db, req.params.id, req.body?.hidden)) return res.status(404).json({ error: 'Account not found.' });
    const all = accountsDetailed(db, env, { includeHidden: true });
    res.json({
      accounts: all.filter((a) => !a.is_hidden),
      hidden_accounts: all.filter((a) => a.is_hidden),
    });
  });

  // --- Yours, mine, ours: who each account belongs to ---------------------------
  app.post('/api/people', (req, res) => {
    res.status(201).json({ people: addPeople(db, req.body?.names) });
  });

  app.post('/api/people/:id/update', (req, res) => {
    if (!renamePerson(db, req.params.id, req.body?.name)) return res.status(404).json({ error: 'Person not found.' });
    res.json({ people: listPeople(db) });
  });

  app.post('/api/people/:id/delete', (req, res) => {
    if (!deletePerson(db, req.params.id)) return res.status(404).json({ error: 'Person not found.' });
    res.json({ people: listPeople(db) });
  });

  app.post('/api/accounts/:id/owner', (req, res) => {
    if (!setAccountOwner(db, req.params.id, req.body?.owner)) return res.status(404).json({ error: 'Account not found.' });
    res.json({ accounts: accountsDetailed(db, env) });
  });

  app.post('/api/connections/:id/nickname', (req, res) => {
    if (!setConnectionNickname(db, req.params.id, req.body?.nickname)) {
      return res.status(404).json({ error: 'Bank connection not found.' });
    }
    res.json({ connections: listConnectionsWithLiabilities(db, env) });
  });

  app.post('/api/connections/:id/remove', async (req, res, next) => {
    try {
      if (webLogin && !webLogin.checkRecentSignIn(req)) {
        return res.status(403).json({
          code: 'REAUTH_REQUIRED',
          error: 'Please enter your password again to continue.',
        });
      }
      const keepHistory = req.body?.keepHistory !== false;
      if (bankFeeds?.owns(req.params.id)) {
        const r = await bankFeeds.remove(req.params.id, { keepHistory });
        return res.json({ ...r, connections: listConnectionsWithLiabilities(db, env), productionConnectionsUsed: getUsedConnections() });
      }
      const forceLocal = Boolean(req.body?.forceLocal);
      const r = await removePlaidConnection(db, plaid, req.params.id, {
        environment: env,
        keepHistory,
        forceLocal,
        onBeforeDelete: onBeforeConnectionRemoved,
      });
      if (!r) return res.status(404).json({ error: 'Bank connection not found.' });
      if (!r.removed) {
        return res.status(502).json({
          code: r.error_code,
          error: r.error,
          plaid_revoked: false,
          can_force_local: Boolean(r.can_force_local),
        });
      }
      res.json({
        ...r,
        connections: listConnectionsWithLiabilities(db, env),
        productionConnectionsUsed: getUsedConnections(),
      });
    } catch (err) {
      next(err);
    }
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

  // --- Importing older history from bank files (CSV, QFX/OFX, PDF text) -----
  const prepareImport = (body) => {
    const { filename = '', content = '', accountId, includeSyncedOverlap = false, balance } = body ?? {};
    const accounts = accountsDetailed(db, env);
    const fixes = body?.statement ?? {}; // a PDF statement: which account in it, and corrections
    const guessed = readFile({ filename, content }, { part: fixes.part });
    const isCard = accounts.find((a) => a.id === Number(accountId))?.is_card ?? null;
    const reread = guessed.format === 'generic_csv' || (guessed.statement && !guessed.statement.adds_up && guessed.is_card !== isCard);
    const parsed = reread && isCard != null ? readFile({ filename, content }, { isCard, part: fixes.part }) : guessed;
    if (parsed.statement) correctStatement(parsed, fixes);
    // A statement whose rows could not be read can still be typed in.
    if (!parsed.rows.length && parsed.statement?.opening_cents == null && parsed.statement?.closing_cents == null && !parsed.balance) {
      throw new ImportError('No transactions found in this file (check that dates use YYYY-MM-DD, MM/DD/YYYY, or DD/MM/YYYY and amounts are numeric).');
    }
    const guess = guessAccount(accounts, { filename, parsed });
    const chosen = accountId != null && accountId !== '' ? Number(accountId) : guess.account_id;
    const plan = chosen != null ? planImport(db, { accountId: chosen, parsed, includeSyncedOverlap: Boolean(includeSyncedOverlap) }) : null;
    if (parsed.statement && plan && parsed.is_card !== (plan.account.type === 'credit')) Object.assign(parsed.statement, { wrong_kind: true, ready: false });
    return { filename, content, parsed, guess, plan, balance, checked: fixes.checked === true };
  };
  const describePlan = ({ parsed, guess, plan }) => ({
    format: parsed.format,
    bank: parsed.bank,
    is_card: parsed.is_card ?? null,
    account_last4: /^\d{4}$/.test(parsed.account_hint ?? '') ? parsed.account_hint : null,
    rows_in_file: parsed.rows.length,
    skipped_lines: parsed.skipped_lines.slice(0, 20),
    suggested_account_id: guess.account_id,
    suggestion_reason: guess.reason,
    account_id: plan?.account.id ?? null,
    first_date: plan?.first_date ?? null,
    last_date: plan?.last_date ?? null,
    plaid_history_starts: plan?.plaid_history_starts ?? null,
    include_synced_overlap: plan?.include_synced_overlap ?? false,
    new_count: plan?.new.length ?? null,
    already_imported: plan?.already_imported ?? null,
    already_synced: plan?.already_synced ?? null,
    synced_range_unmatched: plan?.synced_range_unmatched ?? null,
    balance: plan?.balance ? { ...plan.balance, daily: undefined, history_days: plan.balance.daily.length } : null,
    statement: parsed.statement
      ? { ...parsed.statement, rows: parsed.rows.map((r) => ({ date: r.date, description: r.description, amount_cents: r.amount_cents })) } : null,
    sample: previewRules(db, plan?.account.id, (plan?.new ?? []).slice(0, parsed.statement ? 500 : 15).map(({ key, fitid, ...r }) => r)),
  });

  app.post('/api/import/preview', (req, res) => {
    res.json(describePlan(prepareImport(req.body)));
  });

  app.post('/api/import/commit', (req, res) => {
    const prepared = prepareImport(req.body);
    if (!prepared.plan) throw new ImportError('Pick which account this file belongs to.');
    if (prepared.parsed.statement && !prepared.parsed.statement.ready && !prepared.checked) {
      throw new ImportError('This statement does not add up yet. Check its rows first.');
    }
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

  // --- Credit score & credit report profile (Issue #74) ---------------------
  app.get('/api/credit-profile', (req, res) => {
    res.json(getCreditProfile(db, env));
  });

  app.post('/api/credit-profile/scores', (req, res) => {
    res.status(201).json({ score: addCreditScore(db, req.body ?? {}) });
  });

  app.post('/api/credit-profile/scores/:id/update', (req, res) => {
    const score = updateCreditScore(db, req.params.id, req.body ?? {});
    if (!score) return res.status(404).json({ error: 'Credit score entry not found.' });
    res.json({ score });
  });

  app.post('/api/credit-profile/scores/:id/delete', (req, res) => {
    if (!deleteCreditScore(db, req.params.id)) return res.status(404).json({ error: 'Credit score entry not found.' });
    res.json({ deleted: true });
  });

  app.post('/api/credit-profile/factors', (req, res) => {
    res.status(201).json({ factors: addCreditFactors(db, req.body ?? {}) });
  });

  app.post('/api/credit-profile/factors/:id/update', (req, res) => {
    const factors = updateCreditFactors(db, req.params.id, req.body ?? {});
    if (!factors) return res.status(404).json({ error: 'Credit factors entry not found.' });
    res.json({ factors });
  });

  app.post('/api/credit-profile/factors/:id/delete', (req, res) => {
    if (!deleteCreditFactors(db, req.params.id)) return res.status(404).json({ error: 'Credit factors entry not found.' });
    res.json({ deleted: true });
  });

  // --- Net worth history & real estate properties ----------------------------
  app.get('/api/balance-history', (req, res) => {
    const rawDays = req.query.days;
    const days = rawDays === 'all' ? 'all' : rawDays != null && rawDays !== '' ? Number(rawDays) : 90;
    const accountId = req.query.accountId != null && req.query.accountId !== '' ? Number(req.query.accountId) : null;
    if (accountId != null && (!Number.isInteger(accountId) || accountId <= 0)) {
      throw new SettingsError('Account id must be a positive whole number.');
    }
    res.json(balanceHistoryDetailed(db, env, { days, accountId, accountIds: resolveAccountIds(db, { person: req.query.person }), manual: manualEntries }));
  });

  app.get('/api/properties', (req, res) => {
    const own = resolveAccountIds(db, { person: req.query.person });
    const properties = listProperties(db, env).filter((p) => !own || own.includes(p.id));
    const summary = netWorthBreakdown(db, env, { manual: manualEntries, accountIds: own });
    const liabilityAccounts = accountsDetailed(db, env)
      .filter((a) => a.kind === 'liability')
      .map((a) => ({
        id: a.id,
        name: a.display_name,
        institution: a.institution,
        type: a.type,
        subtype: a.subtype,
        balance_cents: a.balance_cents,
      }));
    res.json({
      properties,
      summary,
      property_types: PROPERTY_TYPES,
      estimate_strategies: ESTIMATE_STRATEGIES,
      valuation_sources: VALUATION_SOURCES,
      liability_accounts: liabilityAccounts,
    });
  });

  app.get('/api/properties/address-suggest', async (req, res, next) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const rawLimit = req.query.limit != null && req.query.limit !== '' ? Number(req.query.limit) : 6;
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(8, rawLimit) : 6;
      if (typeof addressSuggest !== 'function') {
        return res.json({ suggestions: [], degraded: false });
      }
      const result = await addressSuggest(q, { limit });
      res.json({
        suggestions: Array.isArray(result?.suggestions) ? result.suggestions : [],
        degraded: Boolean(result?.degraded),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/properties', (req, res) => {
    const property = createProperty(db, req.body ?? {}, { environment: env });
    res.status(201).json({ property });
  });

  app.post('/api/properties/:id/update', (req, res) => {
    const property = updateProperty(db, req.params.id, req.body ?? {}, { environment: env });
    if (!property) return res.status(404).json({ error: 'Property not found.' });
    res.json({ property });
  });

  app.post('/api/properties/:id/valuations', (req, res) => {
    const saved = addPropertyValuation(db, req.params.id, req.body ?? {}, { environment: env });
    if (!saved) return res.status(404).json({ error: 'Property not found.' });
    res.status(201).json(saved);
  });

  app.post('/api/properties/:id/valuations/:valId/delete', (req, res) => {
    const property = deletePropertyValuation(db, req.params.id, req.params.valId, { environment: env });
    if (!property) return res.status(404).json({ error: 'Valuation not found.' });
    res.json({ property });
  });

  app.post('/api/properties/:id/refresh', async (req, res, next) => {
    try {
      if (typeof refreshProperty !== 'function') {
        return res.status(409).json({
          code: 'RENTCAST_NOT_CONFIGURED',
          error: 'Add your free RentCast API key in Settings (or enter estimates manually).',
        });
      }
      const syncPropertyType = Boolean(req.body?.sync_property_type);
      const r = await refreshProperty(req.params.id, { syncPropertyType });
      res.status(r.status).json(r.body);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/properties/:id/delete', (req, res) => {
    if (!deleteProperty(db, req.params.id)) return res.status(404).json({ error: 'Property not found.' });
    res.json({ deleted: true });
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
    if (err instanceof CorrectionError) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err instanceof PropertyError) {
      return res.status(err.status || 400).json({ error: err.message, code: err.code });
    }
    if (err instanceof ManualEntryError || err instanceof SettingsError || err instanceof RangeError || err instanceof ImportError
      || err instanceof UiSettingsError || err instanceof CreditProfileError || err instanceof UpcomingError || err instanceof AttentionError || err instanceof LoanError || err instanceof BudgetError || err instanceof GoalError || err instanceof InvestmentError) {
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

import { loadConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { createPlaidClient } from './plaid/client.js';
import { createApp } from './app.js';
import { createMcpHttpApp } from './mcp/http.js';
import { createWebLogin } from './webAuth.js';
import { createUpdateChecker, readPackageInfo } from './updates.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const plaid = createPlaidClient(config.plaid);

const logResults = (label, results) => {
  for (const r of results) {
    if (r.ok) {
      console.log(`[${label}] connection ${r.connectionId}: +${r.added} new, ${r.modified} updated, ${r.removed} removed`);
    } else {
      console.warn(`[${label}] connection ${r.connectionId}: ${r.status} (${r.errorCode ?? r.error})`);
    }
  }
};

// Sign-in is needed when the app is reachable from other devices: on the
// public port (WEB_PUBLIC_URL), and on the main port too when HOST is not
// this computer only (Docker, a home network, a server).
const webLogin = config.web.enabled || config.web.loginOnMainPort
  ? createWebLogin({
      db,
      password: config.web.password,
      publicPort: config.web.enabled ? config.web.port : undefined,
      always: config.web.loginOnMainPort,
    })
  : undefined;

const pkg = readPackageInfo();
const updates = createUpdateChecker({ currentVersion: pkg.version, repo: pkg.repo, enabled: config.updateCheck, cloudHost: config.cloudHost });

const instanceId = (process.env.DASHBOARD_INSTANCE_ID || '').trim() || undefined;

const app = createApp({
  db,
  updates,
  version: pkg.version,
  instanceId,
  plaid,
  webLogin,
  connectionLimit: config.plaid.connectionLimit,
  allowedHosts: config.allowedHosts,
  // Plaid often needs a minute or two after linking to gather history,
  // so sync again shortly after a new account is added.
  afterLink: () => {
    for (const delayMs of [60_000, 5 * 60_000]) {
      setTimeout(() => app.locals.runSyncAll().then((r) => logResults('follow-up sync', r)), delayMs).unref();
    }
  },
});

const activeServers = [];
const failListen = (label, host, port, err) => {
  console.error(`Could not start ${label} on ${host}:${port}: ${err?.message || err}`);
  process.exit(1);
};

const onMainListenError = (err) => failListen('Personal Finance Dashboard', config.host, config.port, err);
const mainServer = app.listen(config.port, config.host, (err) => {
  if (err) return onMainListenError(err);
  mainServer.off('error', onMainListenError);
  const banner = !config.plaid.enabled
    ? 'off (bank files only; add Plaid keys to .env to link banks, see docs/PLAID.md)'
    : config.plaid.env === 'sandbox' ? 'SANDBOX (test data only)' : 'PRODUCTION (real accounts)';
  console.log(`Personal Finance Dashboard ${pkg.version} running at http://localhost:${config.port}`);
  console.log(`Plaid: ${banner}`);
  if (config.web.loginOnMainPort) console.log('Sign-in: password required (APP_PASSWORD in .env).');
  console.log(`Database: ${config.databasePath}`);
});
mainServer.once('error', onMainListenError);
activeServers.push(mainServer);

// Other devices: the same app on its own port, password always required.
// Point your tunnel or reverse proxy at this port (see docs/HOSTING.md).
if (config.web.enabled) {
  const onPublicListenError = (err) => failListen('web public port', config.host, config.web.port, err);
  const publicServer = app.listen(config.web.port, config.host, (err) => {
    if (err) return onPublicListenError(err);
    publicServer.off('error', onPublicListenError);
    console.log(`Web app from other devices (password required): ${config.web.publicUrl}`);
  });
  publicServer.once('error', onPublicListenError);
  activeServers.push(publicServer);
}

if (config.syncIntervalHours > 0) {
  const tick = () =>
    app.locals
      .runSyncAll()
      .then((r) => logResults('scheduled sync', r))
      .catch((err) => console.error('[scheduled sync] failed:', err));
  setTimeout(tick, 10_000);
  setInterval(tick, config.syncIntervalHours * 60 * 60 * 1000);
  console.log(`Automatic sync every ${config.syncIntervalHours} hour(s).`);
}

// AI agent access (MCP). Its own port, so only it is shared on the internet.
if (config.mcp.enabled) {
  const { app: mcpApp, mcpUrl } = createMcpHttpApp({ db, environment: config.plaid.env, ...config.mcp });
  const mcpServer = mcpApp.listen(config.mcp.port, config.mcp.host, (err) => {
    if (err) return failListen('AI agent (MCP) server', config.mcp.host, config.mcp.port, err);
    console.log(`AI agent (MCP) server: ${mcpUrl.href}`);
    if (!config.mcp.publicUrl) console.log('  (this computer only; set MCP_PUBLIC_URL to use it from anywhere, see docs/MCP.md)');
  });
  mcpServer.on('error', (err) => failListen('AI agent (MCP) server', config.mcp.host, config.mcp.port, err));
  activeServers.push(mcpServer);
} else {
  console.log('AI agent (MCP) server is off. Run `npm run mcp:setup` to turn it on (see docs/MCP.md).');
}

const shutdown = () => {
  for (const s of activeServers) {
    try {
      s.close();
    } catch {
      // Ignore close errors during shutdown.
    }
  }
  try {
    db.close();
  } catch {
    // Ignore if already closed.
  }
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

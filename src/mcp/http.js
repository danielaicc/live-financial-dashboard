/**
 * The MCP server over HTTPS, for AI apps on any device.
 *
 * Runs on its own port (MCP_PORT, default 3100), separate from the web app,
 * so you choose exactly what is put on the internet (through a tunnel or
 * reverse proxy, see docs/MCP.md).
 *
 * Every request to /mcp needs a valid sign-in (see auth.js).
 */
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { createOAuthProvider } from './auth.js';
import { createMcpServer } from './server.js';
import { appName } from './core.js';

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

const MCP_EXACT_PATHS = new Set([
  '/mcp',
  '/authorize',
  '/authorize/approve',
  '/token',
  '/register',
  '/revoke',
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
]);

/** Returns true when `pathname` belongs to the MCP or OAuth 2.1 endpoint surface. */
export function isMcpPath(pathname) {
  return MCP_EXACT_PATHS.has(pathname);
}

/**
 * Builds the Express router + dispatch middleware for `/mcp` and OAuth 2.1
 * routes without creating a separate HTTP server. When `publicUrl` is absent
 * and `port === 0` (ephemeral test port), `getBaseUrl` resolves the issuer and
 * resource URL on the first request.
 */
export function createMcpRouter({
  db,
  environment,
  publicUrl,
  getBaseUrl,
  ownerPassphrase,
  verifyPassword,
  passwordChangedAt = null,
  getPasswordChangedAt,
  rateLimiter,
  now,
  apiToken,
  staticTokens = [],
  getStaticTokens,
  publicHostnames,
  port = 3100,
  manual,
}) {
  const staticBaseUrl = publicUrl ? new URL(publicUrl) : port > 0 ? new URL(`http://localhost:${port}`) : null;
  const resolveBaseUrl = () => {
    if (staticBaseUrl) return staticBaseUrl;
    if (typeof getBaseUrl === 'function') {
      const val = getBaseUrl();
      if (val) return new URL(val);
    }
    return new URL(`http://localhost:${port || 3100}`);
  };

  const { provider, approveRouter } = createOAuthProvider({
    db,
    ownerPassphrase,
    verifyPassword,
    passwordChangedAt,
    getPasswordChangedAt,
    rateLimiter,
    now,
    apiToken,
    staticTokens,
    getStaticTokens,
    publicHostnames,
  });

  function buildInnerRouter(baseUrl) {
    const mcpUrl = new URL('/mcp', baseUrl);
    const router = express.Router();
    router.use(approveRouter);
    router.use(
      mcpAuthRouter({
        provider,
        issuerUrl: baseUrl,
        resourceServerUrl: mcpUrl,
        resourceName: 'Personal Finance Dashboard',
      })
    );

    const auth = requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    });

    // Stateless: a fresh MCP server per request, so restarts never break a chat.
    router.post('/mcp', auth, express.json({ limit: '1mb' }), async (req, res) => {
      try {
        const server = await createMcpServer({
          db,
          environment,
          manual,
          app: appName(db, req.auth?.clientId, getStaticTokens?.() ?? staticTokens),
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on('close', () => {
          transport.close();
          server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        console.error('[mcp]', err instanceof Error ? err.message : err);
        if (!res.headersSent) {
          res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
        }
      }
    });
    const notAllowed = (req, res) =>
      res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
    router.get('/mcp', auth, notAllowed);
    router.delete('/mcp', auth, notAllowed);
    return router;
  }

  // Build eagerly at init time (and only rebuild via explicit refresh() after
  // listening on an ephemeral port) so express-rate-limit instances are never
  // created inside a request handler.
  const initialBaseUrl = resolveBaseUrl();
  let cachedHref = initialBaseUrl.href;
  let cachedRouter = buildInnerRouter(initialBaseUrl);

  function refresh() {
    const baseUrl = resolveBaseUrl();
    if (cachedHref !== baseUrl.href) {
      cachedHref = baseUrl.href;
      cachedRouter = buildInnerRouter(baseUrl);
    }
    return cachedRouter;
  }

  const mcpUrl = new URL('/mcp', initialBaseUrl);

  // Single root-level dispatch middleware so Express 5 route enumerators (canary
  // tests) don't trip on mcpAuthRouter's internal path-mounted sub-routers.
  const middleware = (req, res, next) => {
    if (!isMcpPath(req.path)) return next();
    return cachedRouter(req, res, next);
  };

  return {
    provider,
    mcpUrl,
    getMcpUrl: () => new URL('/mcp', resolveBaseUrl()),
    refresh,
    middleware,
  };
}

/**
 * Mounts `/mcp` and OAuth 2.1 routes onto an existing Express app using a
 * single root middleware (used on the main port via `preAuthRoutes`).
 */
export function mountMcpRoutes(app, opts) {
  const created = createMcpRouter(opts);
  app.use(created.middleware);
  return created;
}

/**
 * Standalone MCP Express app for `MCP_PORT` (default 3100).
 * `publicUrl` is the https address AI apps use (e.g. your Tailscale Funnel
 * URL). Without it, the server only works from this computer.
 */
export function createMcpHttpApp({
  db,
  environment,
  publicUrl,
  getBaseUrl,
  ownerPassphrase,
  verifyPassword,
  passwordChangedAt = null,
  getPasswordChangedAt,
  rateLimiter,
  now,
  apiToken,
  staticTokens,
  getStaticTokens,
  publicHostnames,
  port = 3100,
  manual,
}) {
  const baseUrl = new URL(publicUrl || `http://localhost:${port}`);
  const allowedHosts = new Set([...LOCAL_HOSTS, baseUrl.hostname.toLowerCase()]);

  const app = express();
  app.disable('x-powered-by');
  // Tailscale Funnel / Cloudflare Tunnel connect from this machine and pass
  // the visitor's address in X-Forwarded-For; trust only that local hop.
  app.set('trust proxy', 'loopback');

  // Blocks DNS-rebinding tricks: only answer to expected host names.
  app.use((req, res, next) => {
    const host = (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!allowedHosts.has(host)) return res.status(403).send('Host not allowed. Set MCP_PUBLIC_URL in .env.');
    next();
  });

  const { mcpUrl } = mountMcpRoutes(app, {
    db,
    environment,
    publicUrl,
    getBaseUrl,
    ownerPassphrase,
    verifyPassword,
    passwordChangedAt,
    getPasswordChangedAt,
    rateLimiter,
    now,
    apiToken,
    staticTokens,
    getStaticTokens,
    publicHostnames,
    port,
    manual,
  });

  app.get('/', (req, res) => res.type('text').send('Personal Finance Dashboard MCP server. Connect your AI app to /mcp.'));

  return { app, mcpUrl };
}

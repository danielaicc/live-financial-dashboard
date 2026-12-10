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

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * `publicUrl` is the https address AI apps use (e.g. your Tailscale Funnel
 * URL). Without it, the server only works from this computer.
 */
export function createMcpHttpApp({
  db,
  environment,
  publicUrl,
  ownerPassphrase,
  verifyPassword,
  passwordChangedAt = null,
  getPasswordChangedAt,
  rateLimiter,
  now,
  apiToken,
  port = 3100,
  manual,
}) {
  const baseUrl = new URL(publicUrl || `http://localhost:${port}`);
  const mcpUrl = new URL('/mcp', baseUrl);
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

  const { provider, approveRouter } = createOAuthProvider({
    db,
    ownerPassphrase,
    verifyPassword,
    passwordChangedAt,
    getPasswordChangedAt,
    rateLimiter,
    now,
    apiToken,
  });
  app.use(approveRouter);
  app.use(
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
  app.post('/mcp', auth, express.json({ limit: '1mb' }), async (req, res) => {
    try {
      const server = await createMcpServer({ db, environment, manual });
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
  app.get('/mcp', auth, notAllowed);
  app.delete('/mcp', auth, notAllowed);

  app.get('/', (req, res) => res.type('text').send('Personal Finance Dashboard MCP server. Connect your AI app to /mcp.'));

  return { app, mcpUrl };
}

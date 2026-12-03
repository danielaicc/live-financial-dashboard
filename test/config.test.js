import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const load = (env) => loadConfig(env, { loadDotenv: false });
const keys = { PLAID_CLIENT_ID: 'id', PLAID_SECRET: 'secret' };

test('defaults to Sandbox, localhost only, and a sandbox-only database file', () => {
  const c = load(keys);
  assert.equal(c.plaid.env, 'sandbox');
  assert.equal(c.host, '127.0.0.1');
  assert.match(c.databasePath, /data[/\\]finance-sandbox\.db$/);
});

test('production uses its own database file', () => {
  assert.match(load({ ...keys, PLAID_ENV: 'production' }).databasePath, /finance-production\.db$/);
});

test('Plaid is optional: without keys the app runs from bank files, as real data', () => {
  const c = load({ PLAID_ENV: 'sandbox' });
  assert.equal(c.plaid.enabled, false);
  assert.equal(c.plaid.env, 'production');
  assert.match(c.databasePath, /finance-production\.db$/);
  assert.equal(load(keys).plaid.enabled, true);
});

test('rejects half-set keys, unknown environments and a bad connection limit', () => {
  assert.throws(() => load({ PLAID_CLIENT_ID: 'id' }), /both PLAID_CLIENT_ID and PLAID_SECRET/);
  assert.throws(() => load({ ...keys, PLAID_ENV: 'development' }), /sandbox" or "production/);
  assert.throws(() => load({ ...keys, PLAID_CONNECTION_LIMIT: 'ten' }), /whole number/);
  assert.equal(load(keys).plaid.connectionLimit, 0);
  assert.equal(load({ ...keys, PLAID_CONNECTION_LIMIT: '10' }).plaid.connectionLimit, 10);
});

test('listening beyond this computer needs a password and turns sign-in on', () => {
  assert.equal(load(keys).web.loginOnMainPort, false);
  assert.throws(() => load({ ...keys, HOST: '0.0.0.0' }), /needs a password/);
  const c = load({ ...keys, HOST: '0.0.0.0', APP_PASSWORD: 'a-long-enough-pass' });
  assert.equal(c.web.loginOnMainPort, true);
  assert.equal(c.web.password, 'a-long-enough-pass');
  assert.equal(load({ ...keys, REQUIRE_LOGIN: 'true', APP_PASSWORD: 'a-long-enough-pass' }).web.loginOnMainPort, true);
});

test('MCP server is off until it is turned on, and checks its settings', () => {
  assert.equal(load(keys).mcp.enabled, false);
  assert.equal(load({ ...keys, APP_PASSWORD: 'a-long-enough-pass' }).mcp.enabled, false);
  assert.throws(() => load({ ...keys, MCP_ENABLED: 'true' }), /password/);
  const c = load({ ...keys, APP_PASSWORD: 'a-long-enough-pass', MCP_ENABLED: 'true', MCP_PUBLIC_URL: 'https://finance.example.com/' });
  assert.equal(c.mcp.enabled, true);
  assert.equal(c.mcp.ownerPassphrase, 'a-long-enough-pass');
  assert.equal(c.mcp.publicUrl, 'https://finance.example.com');
  assert.equal(c.mcp.port, 3100);
  assert.equal(c.mcp.host, '127.0.0.1');
  assert.throws(() => load({ ...keys, APP_PASSWORD: 'short' }), /at least 12/);
  assert.throws(() => load({ ...keys, MCP_PUBLIC_URL: 'http://finance.example.com' }), /https/);
  assert.throws(() => load({ ...keys, MCP_PUBLIC_URL: 'https://finance.example.com/mcp' }), /no path/);
  assert.throws(() => load({ ...keys, MCP_API_TOKEN: 'abc' }), /32 characters/);
});

test('cloud hosts: the address the host assigns is accepted without extra settings', () => {
  const base = { HOST: '0.0.0.0', APP_PASSWORD: 'a-long-test-password' };
  assert.ok(load({ ...base, RENDER_EXTERNAL_HOSTNAME: 'my-app.onrender.com' }).allowedHosts.includes('my-app.onrender.com'));
  assert.ok(load({ ...base, RAILWAY_PUBLIC_DOMAIN: 'my-app.up.railway.app' }).allowedHosts.includes('my-app.up.railway.app'));
  assert.ok(load({ ...base, FLY_APP_NAME: 'my-app' }).allowedHosts.includes('my-app.fly.dev'));
  assert.deepEqual(load(base).allowedHosts, []);
  // Reachable from the internet, so the password is required on every page.
  assert.equal(load({ ...base, RENDER_EXTERNAL_HOSTNAME: 'my-app.onrender.com' }).web.loginOnMainPort, true);
});

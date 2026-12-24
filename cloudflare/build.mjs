// Bundles `cloudflare/worker.js` into `cloudflare/dist/worker.js` for Cloudflare Workers.
// Run with: npm run cf:build
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { normalizeGithubRepo } from '../src/updatesCore.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const outDir = path.join(here, 'dist');
const outfile = path.join(outDir, 'worker.js');

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url || '';
const repoName = normalizeGithubRepo(repoUrl);

function detectDeployRepo() {
  const fromEnv = normalizeGithubRepo(process.env.DEPLOY_REPO || process.env.DEPLOY_REPO_URL || '');
  if (fromEnv) return fromEnv;
  try {
    const origin = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return normalizeGithubRepo(origin);
  } catch {
    return null;
  }
}
const deployRepoName = detectDeployRepo();

function buildDashboardUiHtml() {
  const templatePath = path.join(root, 'src/mcp/ui/dashboard.html');
  const template = fs.readFileSync(templatePath, 'utf8');
  const bundleUrl = import.meta.resolve('@modelcontextprotocol/ext-apps/app-with-deps');
  const bundlePath = fileURLToPath(bundleUrl);
  const src = fs.readFileSync(bundlePath, 'utf8');
  const at = src.lastIndexOf('export{');
  if (at < 0) throw new Error('Unexpected MCP Apps bundle format.');
  const body = src.slice(at + 'export{'.length, src.indexOf('}', at));
  const entries = body.split(',').map((part) => {
    const [local, exported = local] = part.trim().split(/\s+as\s+/);
    return `${JSON.stringify(exported)}:${local}`;
  });
  const globalScript = `${src.slice(0, at)}globalThis.McpApps={${entries.join(',')}};`;
  return template.replace('/*__MCP_APPS_BUNDLE__*/', () => globalScript.replace(/<\/script/gi, '<\\/script'));
}

function loadMigrations() {
  const dir = path.join(root, 'src/db/migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  return files.map((name) => ({
    name,
    sql: fs.readFileSync(path.join(dir, name), 'utf8'),
  }));
}

const migrations = loadMigrations();
const dashboardHtml = buildDashboardUiHtml();

const swaps = {
  name: 'cf-swaps',
  setup(b) {
    // Swap Express -> Cloudflare Workers adapter
    b.onResolve({ filter: /^express$/ }, () => ({
      path: path.join(here, 'express-adapter.js'),
    }));

    // Swap src/plaid/client.js -> native fetch() client (avoids bundling plaid/axios)
    b.onResolve({ filter: /plaid\/client\.js$/ }, () => ({
      path: path.join(here, 'plaid-fetch.js'),
    }));
    b.onResolve({ filter: /^\.\/client\.js$/ }, (a) =>
      a.importer.includes(path.join('src', 'plaid'))
        ? { path: path.join(here, 'plaid-fetch.js') }
        : null
    );
    b.onResolve({ filter: /^\.\.\/plaid\/client\.js$/ }, () => ({
      path: path.join(here, 'plaid-fetch.js'),
    }));
    b.onResolve({ filter: /^plaid$/ }, () => ({
      path: path.join(here, 'plaid-fetch.js'),
    }));

    // Swap src/config.js -> tiny stub (no dotenv / fs / import.meta.url filesystem paths)
    b.onResolve({ filter: /\/config\.js$/ }, (a) =>
      a.importer.includes(path.join(root, 'src')) ? { path: 'cf:config', namespace: 'cf-virtual' } : null
    );
    b.onResolve({ filter: /^\.\/config\.js$/ }, (a) =>
      a.importer.includes(path.join(root, 'src')) ? { path: 'cf:config', namespace: 'cf-virtual' } : null
    );

    // Virtual modules
    b.onResolve({ filter: /^cf:migrations$/ }, () => ({ path: 'cf:migrations', namespace: 'cf-virtual' }));
    b.onResolve({ filter: /^\.\/stubs\/package-info\.js$/ }, () => ({ path: 'cf:package-info', namespace: 'cf-virtual' }));
    b.onResolve({ filter: /^\.\/stubs\/mcp-ui\.js$/ }, () => ({ path: 'cf:mcp-ui', namespace: 'cf-virtual' }));

    b.onLoad({ filter: /.*/, namespace: 'cf-virtual' }, (a) => {
      if (a.path === 'cf:config') {
        return { contents: 'export const ROOT_DIR = "";' };
      }
      if (a.path === 'cf:migrations') {
        return { contents: `export default ${JSON.stringify(migrations)};` };
      }
      if (a.path === 'cf:package-info') {
        return {
          contents: `export const APP_VERSION = ${JSON.stringify(pkg.version)};\nexport const APP_REPO = ${JSON.stringify(repoName)};\nexport const APP_DEPLOY_REPO = ${JSON.stringify(deployRepoName)};`,
        };
      }
      if (a.path === 'cf:mcp-ui') {
        return {
          contents: [
            `export const DASHBOARD_UI_URI = "ui://personal-finance/dashboard.html";`,
            `export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";`,
            `const HTML = ${JSON.stringify(dashboardHtml)};`,
            `export function dashboardHtml() { return HTML; }`,
          ].join('\n'),
        };
      }
      return null;
    });
  },
};

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(here, 'worker.js')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker', 'browser', 'import'],
  target: 'es2022',
  external: ['cloudflare:workers', 'node:*'],
  plugins: [swaps],
  minify: false,
  logLevel: 'warning',
});

console.log(`Cloudflare Worker built in ${path.relative(process.cwd(), outfile) || outfile} (${migrations.length} migrations embedded)`);

/**
 * The visual dashboard, as an "MCP App": a small web page that AI apps which
 * support MCP Apps (Claude, ChatGPT, ...) show inline in the chat when
 * show_dashboard runs. Agents without that support get the text summary.
 *
 * The page is one self-contained HTML file. The MCP Apps client library is
 * inlined into it at runtime, so nothing loads from the internet.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DASHBOARD_UI_URI = 'ui://personal-finance/dashboard.html';
export const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

const TEMPLATE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui', 'dashboard.html');

let cachedHtml;

/**
 * The ext-apps browser bundle is an ES module ending in `export{a as App,...}`.
 * An inline script can't import from it, so we turn that export into a global.
 */
export function appsBundleAsGlobal() {
  const bundlePath = fileURLToPath(import.meta.resolve('@modelcontextprotocol/ext-apps/app-with-deps'));
  const src = fs.readFileSync(bundlePath, 'utf8');
  const at = src.lastIndexOf('export{');
  if (at < 0) throw new Error('Unexpected MCP Apps bundle format.');
  const body = src.slice(at + 'export{'.length, src.indexOf('}', at));
  const entries = body.split(',').map((part) => {
    const [local, exported = local] = part.trim().split(/\s+as\s+/);
    return `${JSON.stringify(exported)}:${local}`;
  });
  return `${src.slice(0, at)}globalThis.McpApps={${entries.join(',')}};`;
}

export function dashboardHtml() {
  if (cachedHtml) return cachedHtml;
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  // Keep "</script" from ending the inline script early.
  const bundle = appsBundleAsGlobal().replace(/<\/script/gi, '<\\/script');
  cachedHtml = template.replace('/*__MCP_APPS_BUNDLE__*/', () => bundle);
  return cachedHtml;
}

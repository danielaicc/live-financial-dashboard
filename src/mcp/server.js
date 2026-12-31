/**
 * The MCP server for Node: lets any AI agent (Claude, ChatGPT, ...) show your
 * finance dashboard and answer questions about your money.
 *
 * This only connects the shared tools and prompts to the MCP SDK. The tools
 * are in tools.js, the prompts in prompts.js, and what happens to every
 * answer is in core.js. The Cloudflare version uses the same three files.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { hasManualEntriesTable, loadManualEntries } from '../services/manualEntriesBridge.js';
import { readPackageInfo } from '../updates.js';
import {
  DASHBOARD_UI,
  DASHBOARD_UI_URI,
  INSTRUCTIONS,
  PROMPTS,
  RESOURCE_MIME_TYPE,
  SERVER_NAME,
  SERVER_TITLE,
  TOOLS,
  runPrompt,
  runTool,
  toolConfig,
} from './core.js';
import { dashboardHtml } from './ui.js';

export { SERVER_NAME };
export const SERVER_VERSION = readPackageInfo().version;

/**
 * Builds the MCP server. `environment` is 'sandbox' or 'production'.
 * `manual` overrides the manual entries module (tests); by default it is
 * loaded from src/services/manualEntries.js when installed.
 */
export async function createMcpServer({ db, environment, manual, today } = {}) {
  const manualModule = manual !== undefined ? manual : await loadManualEntries();
  const getManual = () => (manualModule && hasManualEntriesTable(db) ? manualModule : null);

  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS }
  );

  const { name: uiName, ...uiConfig } = DASHBOARD_UI;
  server.registerResource(uiName, DASHBOARD_UI_URI, uiConfig, async () => ({
    contents: [{ uri: DASHBOARD_UI_URI, mimeType: RESOURCE_MIME_TYPE, text: dashboardHtml() }],
  }));

  for (const tool of TOOLS) {
    server.registerTool(tool.name, { ...toolConfig(tool), inputSchema: tool.input }, async (args) =>
      runTool(tool, args, { db, environment, manual: getManual(), today })
    );
  }

  for (const prompt of PROMPTS) {
    server.registerPrompt(
      prompt.name,
      { title: prompt.title, description: prompt.summary, argsSchema: prompt.args },
      async (args) => runPrompt(prompt, args, today)
    );
  }

  return server;
}

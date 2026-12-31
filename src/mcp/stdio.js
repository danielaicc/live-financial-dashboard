// Runs the MCP server for an AI app on this same computer (for example the
// Claude desktop app). No sign-in is needed because it never leaves the
// machine. See docs/MCP.md, "On the same computer".
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { createMcpServer } from './server.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const server = await createMcpServer({ db, environment: config.plaid.env, app: 'An AI app on this computer' });
await server.connect(new StdioServerTransport());
// Logs go to stderr; stdout is reserved for the MCP protocol.
console.error(`Finance MCP server ready (${config.plaid.env}, ${config.databasePath})`);

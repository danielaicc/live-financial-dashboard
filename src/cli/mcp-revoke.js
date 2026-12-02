// Usage: npm run mcp:revoke            (list AI apps that have access)
//        npm run mcp:revoke -- --all   (remove access for all of them)
// Apps removed this way must sign in with your password again.
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { listAuthorizedApps, revokeAllAccess } from '../mcp/auth.js';

const config = loadConfig();
const db = openDatabase(config.databasePath);

if (process.argv.includes('--all')) {
  const r = revokeAllAccess(db);
  console.log(`Removed ${r.clients} app(s) and ${r.tokens} token(s). Connected AI apps will ask you to sign in again.`);
  if (config.mcp.apiToken) console.log('MCP_API_TOKEN in .env still works; delete that line and restart to turn it off.');
} else {
  const apps = listAuthorizedApps(db);
  if (!apps.length) console.log('No AI apps have signed in yet.');
  for (const a of apps) console.log(`- ${a.name}  (added ${a.createdAt} UTC, ${a.liveTokens ? 'has access' : 'no active access'})`);
  if (apps.length) console.log('\nTo remove access for all of them: npm run mcp:revoke -- --all');
}

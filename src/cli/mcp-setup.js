// Usage: npm run mcp:setup                          (turns AI agent access on)
//        npm run mcp:setup -- https://your-address   (saves your public address)
//        npm run mcp:setup -- --new-password         (replace the app password)
// Writes the AI agent (MCP) settings into .env. Secrets stay on this computer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../config.js';

const ENV_PATH = path.join(ROOT_DIR, '.env');
const args = process.argv.slice(2);
const newPassphrase = args.includes('--new-password');
const publicUrl = args.find((a) => a.startsWith('https://'))?.replace(/\/+$/, '');
const badUrl = args.find((a) => !a.startsWith('--') && !a.startsWith('https://'));
if (badUrl) {
  console.error(`The address must start with https:// (got "${badUrl}").`);
  process.exit(1);
}

if (!fs.existsSync(ENV_PATH)) {
  console.error('No .env file yet. Run ./setup.sh first.');
  process.exit(1);
}

let text = fs.readFileSync(ENV_PATH, 'utf8');
const get = (key) => text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim();
const set = (key, value) => {
  const line = `${key}=${value}`;
  const re = new RegExp(`^#?\\s*${key}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n*$/, '\n')}${line}\n`;
};

// 25 characters from an unambiguous alphabet, about 125 bits: easy to type, impossible to guess.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function makePassphrase() {
  const chars = [];
  while (chars.length < 25) {
    const b = crypto.randomBytes(1)[0];
    if (b < 248) chars.push(ALPHABET[b % ALPHABET.length]);
  }
  return chars.join('').match(/.{5}/g).join('-');
}

let shownPassphrase = null;
if (!get('APP_PASSWORD') || newPassphrase) {
  shownPassphrase = makePassphrase();
  set('APP_PASSWORD', shownPassphrase);
}
set('MCP_ENABLED', 'true');
if (!get('MCP_API_TOKEN')) set('MCP_API_TOKEN', crypto.randomBytes(32).toString('base64url'));
if (publicUrl) set('MCP_PUBLIC_URL', publicUrl);

fs.writeFileSync(ENV_PATH, text, { mode: 0o600 });
fs.chmodSync(ENV_PATH, 0o600);

console.log('Saved AI agent settings to .env.');
if (shownPassphrase) {
  console.log('\nYour app password (save it in your password manager now):\n');
  console.log(`    ${shownPassphrase}\n`);
  console.log('You type it to sign in to the web app from other devices and once each time you connect a new AI app. Never paste it into a chat.');
  if (newPassphrase) console.log('Apps already connected keep working. To cut them off, run: npm run mcp:revoke -- --all');
}
if (publicUrl) console.log(`\nPublic address saved: ${publicUrl}\nConnector URL for your AI apps: ${publicUrl}/mcp`);
else if (!get('MCP_PUBLIC_URL')) console.log('\nNext: give this computer an https address (docs/HOSTING.md), then run this again with that address.');
console.log('\nRestart the app to apply (Control C, then npm start; or restart your background service).');

// Usage: npm run mcp:setup                          (turns AI agent access on)
//        npm run mcp:setup -- https://your-address   (saves your public address)
//        npm run mcp:setup -- --new-password         (replace the .env app password)
// Writes the AI agent (MCP) settings into .env. Secrets stay on this computer.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { ROOT_DIR, loadConfig } from '../config.js';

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

export function runMcpSetup({
  args = process.argv.slice(2),
  rootDir = ROOT_DIR,
  dataDir,
  env = process.env,
  log = console.log,
  error = console.error,
} = {}) {
  const envPath = path.join(rootDir, '.env');
  const newPassphrase = args.includes('--new-password');
  const publicUrl = args.find((a) => a.startsWith('https://'))?.replace(/\/+$/, '');
  const badUrl = args.find((a) => !a.startsWith('--') && !a.startsWith('https://'));
  if (badUrl) {
    error(`The address must start with https:// (got "${badUrl}").`);
    return { ok: false, exitCode: 1 };
  }

  let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const parsedDotenv = text ? dotenv.parse(text) : {};
  const mergedEnv = { ...parsedDotenv, ...env };

  const get = (key) => text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim();
  const set = (key, value) => {
    const line = `${key}=${value}`;
    const re = new RegExp(`^#?\\s*${key}=.*$`, 'm');
    if (re.test(text)) {
      text = text.replace(re, line);
    } else if (!text) {
      text = `${line}\n`;
    } else {
      text = `${text.replace(/\n*$/, '\n')}${line}\n`;
    }
  };

  // Ask loadConfig whether a password already exists in .env, environment, or settings.json
  // without failing if MCP_ENABLED/HOST/WEB_PUBLIC_URL is set before a password exists.
  const resolvedDataDir = dataDir
    ? path.resolve(dataDir)
    : mergedEnv.DATABASE_PATH
      ? path.dirname(path.resolve(rootDir, mergedEnv.DATABASE_PATH))
      : path.join(rootDir, 'data');

  const cfg = loadConfig(
    {
      ...mergedEnv,
      MCP_ENABLED: 'false',
      HOST: '127.0.0.1',
      REQUIRE_LOGIN: 'false',
      WEB_PUBLIC_URL: '',
    },
    { loadDotenv: false, dataDir: resolvedDataDir }
  );

  const hasPassword = Boolean(cfg.web?.hasPassword);
  const passwordInApp = hasPassword && cfg.sources?.password === 'app';

  let shownPassphrase = null;
  let keptAppPassword = false;
  if (passwordInApp) {
    // D8: never write APP_PASSWORD into .env when a password is set in the app;
    // doing so would silently override the app password and lock the user out.
    keptAppPassword = true;
  } else if (!hasPassword || newPassphrase) {
    shownPassphrase = makePassphrase();
    set('APP_PASSWORD', shownPassphrase);
  }

  set('MCP_ENABLED', 'true');
  if (!get('MCP_API_TOKEN')) set('MCP_API_TOKEN', crypto.randomBytes(32).toString('base64url'));
  if (publicUrl) set('MCP_PUBLIC_URL', publicUrl);

  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, text, { mode: 0o600 });
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    // Windows does not use POSIX file modes.
  }

  log('Saved AI agent settings to .env.');
  if (keptAppPassword) {
    if (newPassphrase) {
      log('\nYour password is set in the app (Banks & sync), so APP_PASSWORD was not written to .env.');
      log('Change your password in Banks & sync instead.');
    } else {
      log('\nUsing the password you already set in the app (APP_PASSWORD was not written to .env).');
    }
  } else if (shownPassphrase) {
    log('\nYour app password (save it in your password manager now):\n');
    log(`    ${shownPassphrase}\n`);
    log('You type it to sign in to the web app from other devices and once each time you connect a new AI app. Never paste it into a chat.');
    if (newPassphrase) log('Apps already connected keep working. To cut them off, run: npm run mcp:revoke -- --all');
  }
  if (publicUrl) log(`\nPublic address saved: ${publicUrl}\nConnector URL for your AI apps: ${publicUrl}/mcp`);
  else if (!get('MCP_PUBLIC_URL')) log('\nNext: give this computer an https address (docs/HOSTING.md), then run this again with that address.');
  log('\nRestart the app to apply (Control C, then npm start; or restart your background service).');

  return { ok: true, exitCode: 0, shownPassphrase, keptAppPassword };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const result = runMcpSetup();
  if (!result.ok) process.exit(result.exitCode || 1);
}

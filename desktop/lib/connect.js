// Lets the desktop app show a dashboard that runs somewhere else (Cloudflare,
// Docker, a home server) instead of running its own. Zero Electron imports so
// every function runs directly in standard `npm test`.
import fs from 'node:fs';
import path from 'node:path';

const CHOICE_FILE = 'dashboard-choice.json';
const APP_ID = 'personal-finance-dashboard';

/** An address problem to show to the person as it is. */
export class AddressError extends Error {}

/** True for this computer and home networks, where plain http is normal. */
function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
  if (/\.(local|lan|internal|localhost)$/.test(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (!v4) return !host.includes('.') && !host.includes(':');
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    || (a === 100 && b >= 64 && b <= 127); // Tailscale
}

/**
 * Turns what a person typed or pasted into the dashboard's address. Without
 * http(s), home-network addresses get http and all others https. Plain http on
 * the internet is refused, because the password would travel unprotected.
 */
export function normalizeDashboardAddress(raw) {
  const typed = String(raw ?? '').trim();
  if (!typed) throw new AddressError('Type the address you use to open your dashboard.');
  const bad = () => new AddressError('That does not look like a web address. Copy it from the browser where you open your dashboard.');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed);
  let url;
  try {
    url = new URL(hasScheme ? typed : `https://${typed}`);
    if (!hasScheme && isPrivateHost(url.hostname)) url = new URL(`http://${typed}`);
  } catch {
    throw bad();
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw bad();
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    throw new AddressError('This address is not secure (http). Use one that starts with https, so nobody can read your password on the way.');
  }
  return url.origin;
}

/** Checks that a dashboard answers there. Returns its address, which a redirect may have changed. */
export async function findDashboard(origin, { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = {}) {
  let res;
  try {
    res = await fetchImpl(`${origin}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new AddressError('Nothing answered at that address. Check that the dashboard is running and that this computer is online.');
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Not the dashboard.
  }
  if (!res.ok || body?.app !== APP_ID) {
    throw new AddressError('Something answered at that address, but it is not this dashboard. If an extra sign-in page such as Cloudflare Access protects it, open it in your browser instead.');
  }
  return normalizeDashboardAddress(res.url || origin);
}

/** The saved choice: { address } with null for "on this computer", or null when nothing was chosen yet. */
export function readChoice(userDataPath) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(userDataPath, CHOICE_FILE), 'utf8'));
    return { address: saved.address ? normalizeDashboardAddress(saved.address) : null };
  } catch {
    return null;
  }
}

export function saveChoice(userDataPath, { address }) {
  fs.mkdirSync(userDataPath, { recursive: true });
  const file = path.join(userDataPath, CHOICE_FILE);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ address: address ?? null })}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export function hasLocalData(dataDir) {
  try {
    return fs.readdirSync(dataDir).some((name) => name.endsWith('.db'));
  } catch {
    return false;
  }
}

/** What to open at start. Null means: ask first. Copies that already have data here are never asked. */
export function startingChoice({ userDataPath, dataDir, env = process.env }) {
  const saved = readChoice(userDataPath);
  if (saved) return saved;
  return env.PFD_DATA_DIR?.trim() || hasLocalData(dataDir) ? { address: null } : null;
}

// Live demo: runs the app's real routes (src/app.js) in the browser against
// an in-memory SQLite database filled with made-up data. Nothing leaves the
// page and nothing is saved: reloading starts over.
import { createApp } from '../../src/app.js';
import { PlaidApiError } from '../../src/plaid/client.js';
import migrations from 'demo:migrations';
import { seedDemo } from '../seed.js';
import { adaptDatabase } from './sqlite-adapter.js';

const base = new URL('.', document.currentScript.src);
const realFetch = window.fetch.bind(window);

const DEMO_LINK_MESSAGE = "Linking a real bank is turned off in this demo. In your own copy, this opens your bank's sign-in.";
// A pretend bank link: "Sync now" finds nothing new, and linking is turned off.
const noLinking = async () => {
  throw new PlaidApiError('DEMO', DEMO_LINK_MESSAGE);
};
const demoPlaid = {
  env: 'sandbox',
  enabled: true,
  createLinkToken: noLinking,
  exchangePublicToken: noLinking,
  getInstitution: noLinking,
  getAccounts: async () => [],
  syncTransactions: async (accessToken, cursor) => ({ added: [], modified: [], removed: [], nextCursor: cursor ?? 'demo', hasMore: false }),
};

const demoLinkRoutes = (app) => {
  app.post('/api/link/sessions', (req, res) => {
    res.status(502).json({ error: DEMO_LINK_MESSAGE, code: 'DEMO' });
  });
  app.get('/api/link/sessions', (req, res) => res.json({ recent: [] }));
};

const DEMO_ADDRESSES = [
  { label: '742 Maple Ridge Dr, Austin, TX 78704', address_line1: '742 Maple Ridge Dr', city: 'Austin', state: 'TX', postal_code: '78704', country: 'US', source: 'demo' },
  { label: '1600 Pennsylvania Ave NW, Washington, DC 20500', address_line1: '1600 Pennsylvania Ave NW', city: 'Washington', state: 'DC', postal_code: '20500', country: 'US', source: 'demo' },
  { label: '2100 Congress Ave, Austin, TX 78701', address_line1: '2100 Congress Ave', city: 'Austin', state: 'TX', postal_code: '78701', country: 'US', source: 'demo' },
  { label: '1250 Ocean Pkwy, Brooklyn, NY 11230', address_line1: '1250 Ocean Pkwy', city: 'Brooklyn', state: 'NY', postal_code: '11230', country: 'US', source: 'demo' },
];

const demoAddressSuggest = async (q) => {
  const needle = String(q || '').trim().toLowerCase();
  if (needle.length < 3) return { suggestions: [], degraded: false };
  const tokens = needle.split(/\s+/).filter(Boolean);
  const suggestions = DEMO_ADDRESSES.filter((a) =>
    tokens.every((t) => a.label.toLowerCase().includes(t))
  );
  return { suggestions, degraded: false };
};

const ready = (async () => {
  const SQL = await window.initSqlJs({ locateFile: (file) => new URL(file, base).href });
  const raw = new SQL.Database();
  for (const sql of migrations) raw.exec(sql);
  const db = adaptDatabase(raw);
  seedDemo(db, { environment: demoPlaid.env });
  return createApp({
    db,
    plaid: demoPlaid,
    addressSuggest: demoAddressSuggest,
    routes: [demoLinkRoutes],
    capabilities: { linkSessions: true },
  });
})();

const isApi = (url) => url.origin === location.origin && (url.pathname.startsWith('/api/') || url.pathname === '/logout');

async function answer(url, method = 'GET', bodyText) {
  if (url.pathname === '/api/session') return { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{"remote":false}' };
  const app = await ready;
  let body;
  try {
    body = bodyText ? JSON.parse(bodyText) : undefined;
  } catch {
    body = undefined;
  }
  return app.handle({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
}

window.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
  if (!isApi(url)) return realFetch(input, init);
  const method = (init.method || (typeof input === 'object' && input.method) || 'GET').toUpperCase();
  const r = await answer(url, method, typeof init.body === 'string' ? init.body : undefined);
  return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
};

// Links that download straight from the server (the report CSV) have no
// server to go to here, so build the file in the page instead.
document.addEventListener(
  'click',
  async (event) => {
    const link = event.target.closest?.('a[href]');
    if (!link) return;
    const url = new URL(link.getAttribute('href'), location.href);
    if (!isApi(url)) return;
    event.preventDefault();
    const r = await answer(url);
    const name = /filename="([^"]+)"/.exec(r.headers['Content-Disposition'] || '')?.[1] || 'download.csv';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r.body], { type: r.headers['Content-Type'] || 'text/plain' }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
  true
);

const REPO_URL = 'https://github.com/danielaicc/live-financial-dashboard';
const GITHUB_MARK =
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

function showBanner() {
  const bar = document.createElement('div');
  bar.id = 'demo-banner';
  bar.setAttribute('role', 'note');
  bar.innerHTML = `<style>
    #demo-banner { display: flex; align-items: center; gap: 12px; background: #1e293b; color: #f8fafc; font: 14px/1.4 system-ui, sans-serif; padding: 6px 16px; }
    #demo-banner .demo-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    #demo-banner .demo-more { opacity: .8; }
    #demo-banner a { flex: none; display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; background: #f8fafc; color: #0f172a; font-weight: 600; text-decoration: none; white-space: nowrap; }
    #demo-banner a:hover { background: #5eead4; }
    @media (max-width: 700px) { #demo-banner .demo-more { display: none; } }
  </style>
  <span class="demo-text"><b>Live demo</b> with made-up data.<span class="demo-more"> Try anything: nothing is saved, and reloading the page starts over.</span></span>
  <a href="${REPO_URL}" target="_blank" rel="noopener">${GITHUB_MARK}Get it on GitHub</a>`;
  document.body.prepend(bar);
}
if (document.body) showBanner();
else document.addEventListener('DOMContentLoaded', showBanner);

window.__demo = { ready, answer };

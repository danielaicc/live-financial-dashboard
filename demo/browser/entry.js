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

// A pretend bank link: "Sync now" finds nothing new, and linking is turned off.
const noLinking = async () => {
  throw new PlaidApiError('DEMO', 'Linking a real bank is turned off in this demo. In your own copy, this opens your bank\'s sign-in.');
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

const ready = (async () => {
  const SQL = await window.initSqlJs({ locateFile: (file) => new URL(file, base).href });
  const raw = new SQL.Database();
  for (const sql of migrations) raw.exec(sql);
  const db = adaptDatabase(raw);
  seedDemo(db, { environment: demoPlaid.env });
  return createApp({ db, plaid: demoPlaid });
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

function showBanner() {
  const bar = document.createElement('div');
  bar.id = "demo-banner";
  bar.setAttribute('role', 'note');
  bar.style.cssText =
    'background:#1e293b;color:#f8fafc;font:14px/1.4 system-ui,sans-serif;padding:8px 16px;text-align:center';
  bar.innerHTML =
    'Live demo with made-up data. Try anything: nothing is saved, and reloading the page starts over. ' +
    '<a href="https://github.com/danielaicc/live-financial-dashboard" style="color:#5eead4;font-weight:600">Get your own copy</a>';
  document.body.prepend(bar);
}
if (document.body) showBanner();
else document.addEventListener('DOMContentLoaded', showBanner);

window.__demo = { ready, answer };

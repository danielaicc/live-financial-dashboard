// First page load in a fresh Chrome, two at a time, with and without proxy lookup.
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createSampleApp } from './src/sample/app.js'; import { openDatabase } from './src/db/index.js';
import { findChrome } from './test/cdp-helper.js';
const chrome = findChrome(); const N = Number(process.env.N || 30);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function once(flags) {
  const hits = []; const t00 = Date.now();
  const app = createSampleApp({ db: openDatabase(':memory:'), linkMessage: 'x' });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  srv.prependListener('request', (q, s) => { const t = Date.now(); const h = [q.url, t, 0]; hits.push(h); s.on('close', () => { h[2] = Date.now(); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-'));
  const p = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--remote-debugging-port=0', `--user-data-dir=${dir}`, ...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const url = await new Promise((r) => { let b = ''; p.stderr.on('data', (d) => { b += d; const m = b.match(/listening on (ws:\S+)/); if (m) r(m[1]); }); });
  const list = await (await fetch(`http://${new URL(url).host}/json/list`)).json();
  const ws = new WebSocket(list.find((x) => x.type === 'page').webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r));
  let id = 0; const pend = new Map(); const ev = []; const reqs = new Map();
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id) { pend.get(d.id)?.(d.result); return; }
    const q = d.params; if (d.method === 'Network.requestWillBeSent') reqs.set(q.requestId, q.request.url); if (d.method === 'Network.loadingFinished') reqs.delete(q.requestId);
    if (d.method === 'Network.loadingFailed') ev.push(`failed ${reqs.get(q.requestId)} ${q.errorText}`); if (d.method === 'Runtime.exceptionThrown') ev.push(`exception ${q.exceptionDetails.exception?.description?.slice(0, 200)}`); });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Network.enable'); await send('Runtime.enable'); await send('Page.enable');
  const t0 = Date.now(); await send('Page.navigate', { url: `http://127.0.0.1:${srv.address().port}/` }); const nav = Date.now() - t0;
  let ms = null;
  while (Date.now() - t0 < 40000) { const r = await send('Runtime.evaluate', { expression: `document.querySelectorAll('#ov-tiles .stat').length >= 3`, returnByValue: true }); if (r?.result?.value) { ms = Date.now() - t0; break; } await wait(40); }
  const slow = ms == null || ms > 6000;
  const info = slow ? { nav, ms, ev, open: [...reqs.values()].map((u) => u.replace(/.*:\d+/, '')), hits: hits.map(([u, a, b]) => `${u} +${a - t0} ${b ? b - a + 'ms' : 'OPEN'}`) } : null;
  ws.close(); p.kill('SIGKILL'); srv.closeAllConnections(); srv.close(); await wait(200); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  return { nav, ms, info };
}
for (const [name, flags] of [['as now', []], ['no proxy', ['--no-proxy-server']], ['as now again', []]]) {
  const out = []; const q = Array.from({ length: N }); 
  await Promise.all([0, 1, 2].map(async () => { while (q.length) { q.pop(); out.push(await once(flags)); } }));
  const s = out.map((o) => o.ms ?? 99999).sort((a, b) => a - b);
  console.log(name, 'median', s[s.length >> 1], 'slowest', s.slice(-5).join(' '), 'nav max', Math.max(...out.map((o) => o.nav)));
  for (const o of out.filter((x) => x.info).slice(0, 3)) console.log(JSON.stringify(o.info, null, 1));
}
process.exit(0);

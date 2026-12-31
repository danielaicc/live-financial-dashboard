// The live demo runs the app's own code in the browser on a different SQLite
// build. These tests check its stand-ins behave like the real thing.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';
import { openDatabase } from '../src/db/index.js';
import { overview, report, interestReport } from '../src/services/reports.js';
import * as manual from '../src/services/manualEntries.js';
import { seedDemo } from '../demo/seed.js';
import { adaptDatabase } from '../demo/browser/sqlite-adapter.js';
import { sha256Hex } from '../demo/browser/crypto-shim.js';
import { SCENES, LEFT_OUT } from '../demo/tour-scenes.mjs';
import express from '../demo/browser/express-shim.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function browserStyleDatabase() {
  const SQL = await initSqlJs();
  const raw = new SQL.Database();
  const dir = path.join(root, 'src/db/migrations');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) raw.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  return adaptDatabase(raw);
}

const TIMESTAMP_KEYS = new Set(['created_at', 'updated_at', 'last_synced_at', 'liabilities_updated_at']);
const SQLITE_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function withoutTimestamps(value) {
  if (Array.isArray(value)) return value.map(withoutTimestamps);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (TIMESTAMP_KEYS.has(k) && typeof v === 'string') {
        assert.match(v, SQLITE_TIMESTAMP, `expected SQLite timestamp for ${k}`);
        out[k] = '<timestamp>';
      } else {
        out[k] = withoutTimestamps(v);
      }
    }
    return out;
  }
  return value;
}

test('demo database gives the same answers as the real one', async () => {
  const today = new Date();
  const real = openDatabase(':memory:');
  seedDemo(real, { today });
  const demo = await browserStyleDatabase();
  seedDemo(demo, { today });

  assert.deepEqual(
    withoutTimestamps(overview(demo, 'production', { manual })),
    withoutTimestamps(overview(real, 'production', { manual }))
  );
  assert.deepEqual(
    withoutTimestamps(report(demo, 'production', { type: 'all', limit: 50 })),
    withoutTimestamps(report(real, 'production', { type: 'all', limit: 50 }))
  );
  assert.deepEqual(
    withoutTimestamps(interestReport(demo, 'production', {})),
    withoutTimestamps(interestReport(real, 'production', {}))
  );
});

test('demo database rolls back a failed change', async () => {
  const demo = await browserStyleDatabase();
  seedDemo(demo);
  const count = () => demo.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
  const before = count();
  assert.throws(() =>
    demo.transaction(() => {
      demo.prepare('DELETE FROM transactions').run();
      throw new Error('stop');
    })()
  );
  assert.equal(count(), before);
});

test('sha256 stand-in matches Node', () => {
  for (const text of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(200), 'café 2026-01-03|-4.50']) {
    assert.equal(sha256Hex(text), crypto.createHash('sha256').update(text).digest('hex'));
  }
});

test('route stand-in matches paths, reads :params and reports errors', async () => {
  const app = express();
  app.use((req, res, next) => next());
  app.get('/api/things/:id', (req, res) => res.json({ id: req.params.id, q: req.query.q }));
  app.post('/api/fail', () => {
    throw new RangeError('bad');
  });
  app.post('/api/later', async () => {
    throw new RangeError('later');
  });
  app.use((err, req, res, next) => res.status(400).json({ error: err.message })); // eslint-disable-line no-unused-vars

  const ok = await app.handle({ method: 'GET', path: '/api/things/7', query: { q: 'a' } });
  assert.deepEqual([ok.status, JSON.parse(ok.body)], [200, { id: '7', q: 'a' }]);
  assert.equal((await app.handle({ method: 'GET', path: '/api/nope' })).status, 404);
  assert.equal(JSON.parse((await app.handle({ method: 'POST', path: '/api/fail' })).body).error, 'bad');
  assert.equal((await app.handle({ method: 'POST', path: '/api/later' })).status, 400);
});

test('demo build produces a page that loads the demo before the app', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-build-'));
  execFileSync(process.execPath, [path.join(root, 'demo/build.mjs'), out], { stdio: 'pipe' });
  for (const f of ['index.html', 'demo.js', 'sql-wasm.js', 'sql-wasm.wasm']) assert.ok(fs.existsSync(path.join(out, f)), f);
  const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.ok(html.indexOf('src="demo.js"') < html.indexOf('src="app.js"'));
  assert.doesNotMatch(html, /(src|href)="\/[^/]/);
  // The link preview needs full addresses and its picture.
  assert.match(html, /<meta property="og:image" content="https:\/\/[^"]+\/share\.png">/);
  assert.doesNotMatch(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.equal(fs.existsSync(path.join(out, 'robots.txt')), false);
  assert.ok(fs.existsSync(path.join(out, 'share.png')));
  // The tour page lists every screen the video shows.
  const tour = fs.readFileSync(path.join(out, 'tour/index.html'), 'utf8');
  for (const scene of SCENES.filter((s) => s.view)) assert.ok(tour.includes(`src="${scene.id}.png"`), scene.id);
  assert.doesNotMatch(tour, /\{\{/);
  fs.rmSync(out, { recursive: true, force: true });
});

test('every page in the menu is in the tour, or left out for a stated reason', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const nav = html.slice(html.indexOf('id="nav"'), html.indexOf('</nav>', html.indexOf('id="nav"')));
  const pages = [...nav.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(pages.length > 5);
  const toured = SCENES.filter((s) => s.view).map((s) => s.view);
  const missing = pages.filter((p) => !toured.includes(p) && !LEFT_OUT[p]);
  assert.deepEqual(missing, [], `Add a scene for ${missing.join(', ')} in demo/tour-scenes.mjs`);
  const gone = [...toured, ...Object.keys(LEFT_OUT)].filter((p) => !pages.includes(p));
  assert.deepEqual(gone, [], `${gone.join(', ')} is in demo/tour-scenes.mjs but no longer in the menu`);
});

test('README pictures all come from the tour', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const made = new Set([...SCENES.filter((s) => s.id).map((s) => `${s.id}.png`), 'phone.png', 'tour.gif']);
  const used = [...readme.matchAll(/\/tour\/([\w-]+\.\w+)/g)].map((m) => m[1]);
  assert.ok(used.length > 5);
  for (const file of used) assert.ok(made.has(file), `${file} is in the README but the tour does not make it`);
});

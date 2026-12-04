// Retakes the README pictures from the live demo build, so they always show
// the current look with made-up data. Run with: npm run screenshots
// Needs Playwright (npx playwright install chromium) and, for the animated
// tour, ffmpeg. Neither is needed to run the app itself.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(path.dirname(here), 'docs/screenshots');
const site = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-site-'));
execFileSync(process.execPath, [path.join(here, 'build.mjs'), site], { stdio: 'inherit' });

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  try {
    // A copy installed for the whole computer rather than this folder.
    ({ chromium } = createRequire(import.meta.url)('playwright'));
  } catch {
    chromium = null;
  }
}
if (!chromium) {
  console.error('Playwright is not installed. Run: npm install --no-save playwright && npx playwright install chromium');
  process.exit(1);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.join(site, name);
  if (!file.startsWith(site) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}/`;

// The tour plays these in order; add a screen here to add it everywhere.
const SCREENS = [
  ['overview', '#/overview'],
  ['reports', '#/reports?range=last_90'],
  ['interest', '#/interest'],
  ['cards', '#/cards'],
  ['import', '#/import'],
  ['settings', '#/settings'],
];

const browser = await chromium.launch();
const shoot = async (page, hash, file) => {
  await page.goto(base + hash);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(800);
  await page.evaluate(() => document.getElementById('demo-banner')?.remove());
  await page.screenshot({ path: path.join(outDir, file) });
};
const desktop = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })).newPage();
for (const [name, hash] of SCREENS) await shoot(desktop, hash, `${name}.png`);
const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true })).newPage();
await shoot(phone, '#/overview', 'phone.png');

// The picture shown when the demo's address is shared (demo/share.png).
const card = await (await browser.newContext({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 })).newPage();
const shot = fs.readFileSync(path.join(outDir, 'overview.png')).toString('base64');
await card.setContent(fs.readFileSync(path.join(here, 'share-card.html'), 'utf8').replace('{{SCREENSHOT}}', `data:image/png;base64,${shot}`));
await card.screenshot({ path: path.join(here, 'share.png') });
await browser.close();
server.close();

// Animated tour for the top of the README.
const frames = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-frames-'));
SCREENS.forEach(([name], i) => fs.copyFileSync(path.join(outDir, `${name}.png`), path.join(frames, `f${i}.png`)));
const made = spawnSync(
  'ffmpeg',
  ['-y', '-loglevel', 'error', '-framerate', '0.4', '-i', path.join(frames, 'f%d.png'),
    '-vf', 'scale=1280:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none',
    '-loop', '0', path.join(outDir, 'tour.gif')],
  { stdio: 'inherit' }
);
console.log(made.status === 0 ? 'Saved screenshots and tour.gif in docs/screenshots' : 'Saved screenshots. Skipped tour.gif (ffmpeg not found).');

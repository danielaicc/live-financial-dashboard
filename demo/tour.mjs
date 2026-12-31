// Builds the live demo, then makes the tour video, the README pictures and the
// link preview from it, so they always show the app as it is right now.
// What the tour shows is listed in demo/tour-scenes.mjs.
//
//   npm run tour             everything, into demo/dist
//   npm run tour -- calendar only that scene's video, for a quick look
//
// Needs Playwright (npm install --no-save playwright, then
// npx playwright install chromium) and ffmpeg. Running the app needs neither.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SCENES } from './tour-scenes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const site = path.join(here, 'dist');
const outDir = path.join(site, 'tour');
const only = process.argv[2];
if (only && !SCENES.some((s) => s.id === only)) {
  console.error(`No scene called "${only}". Scenes: ${SCENES.filter((s) => s.id).map((s) => s.id).join(', ')}`);
  process.exit(1);
}

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  try {
    // A copy installed for the whole computer rather than this folder.
    ({ chromium } = createRequire(import.meta.url)('playwright'));
  } catch {
    console.error('Playwright is not installed. Run: npm install --no-save playwright && npx playwright install chromium');
    process.exit(1);
  }
}

execFileSync(process.execPath, [path.join(here, 'build.mjs'), site], { stdio: 'inherit' });
fs.mkdirSync(outDir, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  const file = name === 'tour-stage.html' ? path.join(here, name) : path.join(site, name);
  if (!(file.startsWith(site + path.sep) || name === 'tour-stage.html') || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tour-'));

try {
  await makeVideo();
  if (!only) await makePictures();
} finally {
  await browser.close();
  server.close();
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(`Saved ${path.relative(process.cwd(), outDir)}`);

/** Waits are short, so a screen that no longer loads stops the run instead of being filmed. */
async function openPage(options) {
  const page = await (await browser.newContext({ colorScheme: 'light', reducedMotion: 'reduce', ...options })).newPage();
  page.setDefaultTimeout(15000);
  // A scene's setup request goes in as soon as the demo exists, ahead of the
  // app's own first requests, so the app starts out knowing the result.
  await page.addInitScript(() => {
    const setup = JSON.parse(new URLSearchParams(location.search).get('setup'));
    if (!setup) return;
    let demo;
    Object.defineProperty(window, '__demo', {
      get: () => demo,
      set(value) {
        demo = value;
        demo.answer(new URL(setup.path, location.href), 'POST', JSON.stringify(setup.body)).then((r) => {
          if (r.status >= 400) document.body.replaceChildren(`Setup failed: ${r.body}`);
        });
      },
    });
  });
  return page;
}

async function openView(frame, { view, setup }) {
  // The changing address makes each scene start from a fresh copy of the demo.
  const query = new URLSearchParams({ scene: view, ...(setup && { setup: JSON.stringify(setup) }) });
  await frame.goto(`${base}index.html?${query}#/${view}`);
  await frame.locator(`.view[data-view="${view}"]`).waitFor({ state: 'visible' });
  await frame.evaluate(() => document.getElementById('demo-banner')?.remove());
  await frame.addStyleTag({ content: '* { scrollbar-width: none !important; }' });
  await settle(frame);
}

async function settle(frame) {
  await frame.page().waitForLoadState('networkidle');
  await frame.evaluate(() => document.fonts.ready);
  await frame.page().waitForTimeout(400);
}

/**
 * Runs a scene's steps on the app. The video films them: `shoot` keeps the
 * screen for some seconds, `glide` films a movement and `point` places the
 * pointer. A still picture only needs where they end up.
 */
async function play(scene, frame, { shoot = async () => {}, glide = async (seconds, draw) => draw(1), point = async () => {} } = {}) {
  let pointer = { x: 855, y: 470 };
  const steps = {
    hold: (seconds) => shoot(seconds),
    async scrollTo(selector) {
      const [from, to] = await frame.locator(selector).evaluate((el) => {
        const max = document.documentElement.scrollHeight - innerHeight;
        return [scrollY, Math.min(max, Math.max(0, el.getBoundingClientRect().top + scrollY - 24))];
      });
      await glide(1.1, (t) => frame.evaluate((y) => scrollTo(0, y), from + (to - from) * t));
    },
    async click(selector) {
      const target = frame.locator(selector).first();
      const from = pointer;
      pointer = await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      await glide(0.8, (t) => point(from.x + (pointer.x - from.x) * t, from.y + (pointer.y - from.y) * t));
      await target.click();
      await settle(frame);
      await shoot(0.2);
    },
    async file({ name, content }) {
      await frame.locator('#im-file').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(content()) });
      await frame.locator('#im-previews > *').first().waitFor();
      await settle(frame);
      await steps.scrollTo('#im-previews');
    },
  };
  for (const step of scene.steps) {
    const [name, value] = Object.entries(step)[0];
    if (!steps[name]) throw new Error(`Scene "${scene.id}": there is no step called "${name}".`);
    await steps[name](value);
  }
}

async function makeVideo() {
  const FPS = 30;
  const page = await openPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
  const shots = []; // { file, seconds }
  const stills = []; // one per scene, for the README's animated picture
  const shoot = async (seconds) => {
    const file = path.join(work, `f${String(shots.length).padStart(5, '0')}.jpg`);
    await page.screenshot({ path: file, type: 'jpeg', quality: 95 });
    shots.push({ file, seconds });
  };
  const glide = async (seconds, draw) => {
    const count = Math.round(seconds * FPS);
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      await draw(t * t * (3 - 2 * t));
      await shoot(1 / FPS);
    }
  };
  const stage = (name, ...args) => page.evaluate(([n, a]) => window.stage[n](...a), [name, args]);

  await page.goto(`${base}tour-stage.html`);
  await page.evaluate(() => document.fonts.ready);
  const frame = await (await page.locator('#app').elementHandle()).contentFrame();
  const scale = 1280 / 1440;
  const point = (x, y) => stage('pointer', x * scale, y * scale);
  let poster;

  for (const scene of only ? SCENES.filter((s) => s.id === only) : SCENES) {
    if (shots.length) await stage('fadeFrom', `data:image/jpeg;base64,${fs.readFileSync(shots.at(-1).file, 'base64')}`);
    const words = { title: scene.title, text: scene.text, end: scene.end };
    if (scene.card) await stage('card', words);
    else {
      await openView(frame, scene);
      await stage('screen', words);
    }
    if (shots.length) await glide(0.35, (t) => stage('fade', 1 - t));
    poster ??= scene.card ? undefined : shots.length;
    if (scene.card) await shoot(3.2);
    else await play(scene, frame, { shoot, glide, point });
    stills.push(shots.at(-1).file);
  }

  const list = (items) => {
    const file = path.join(work, 'list.txt');
    // ffmpeg ignores the last length unless the last picture is named twice.
    fs.writeFileSync(file, [...items.flatMap((s) => [`file '${s.file}'`, `duration ${s.seconds}`]), `file '${items.at(-1).file}'`].join('\n'));
    return ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', file];
  };
  execFileSync('ffmpeg', [...list(shots), '-vf', `fps=${FPS},format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '21', '-movflags', '+faststart', path.join(outDir, 'tour.mp4')], { stdio: 'inherit' });
  // GitHub shows moving pictures in a README only as GIFs under 5 MB, so that
  // one is a still per scene; clicking it opens the video.
  execFileSync('ffmpeg', [...list(stills.map((file) => ({ file, seconds: 2.8 }))), '-vf', 'fps=5,scale=1280:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', path.join(outDir, 'tour.gif')], { stdio: 'inherit' });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', shots[poster ?? 0].file, '-frames:v', '1', path.join(outDir, 'poster.jpg')], { stdio: 'inherit' });
  await page.context().close();
}

async function makePictures() {
  const desktop = await openPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  for (const scene of SCENES.filter((s) => s.view)) {
    await openView(desktop.mainFrame(), scene);
    if (!scene.stillFirst) await play(scene, desktop.mainFrame());
    await settle(desktop.mainFrame());
    await desktop.screenshot({ path: path.join(outDir, `${scene.id}.png`) });
  }
  const phone = await openPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
  await openView(phone.mainFrame(), { view: 'overview' });
  await phone.screenshot({ path: path.join(outDir, 'phone.png') });

  // The picture shown when the website's address is shared.
  const card = await openPage({ viewport: { width: 1200, height: 630 } });
  const shot = fs.readFileSync(path.join(outDir, 'overview.png'), 'base64');
  await card.setContent(fs.readFileSync(path.join(here, 'share-card.html'), 'utf8').replace('{{SCREENSHOT}}', `data:image/png;base64,${shot}`));
  await card.screenshot({ path: path.join(site, 'share.png') });
}

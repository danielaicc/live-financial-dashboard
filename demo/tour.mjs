// Films the tour video from the live demo, and makes the website's tour page,
// the README pictures and the link preview. Nothing here is part of the tests:
// a scene that no longer works is cut short with a warning, never a failure.
// How to add or change a scene: demo/TOUR.md.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SCENES, SITE_URL, REPO_URL } from './tour-scenes.mjs';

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
  if (!only) {
    await makePictures();
    makePage();
  }
} finally {
  await browser.close();
  server.close();
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(`Saved ${path.relative(process.cwd(), outDir)}`);

async function openPage(options) {
  const page = await (await browser.newContext({ colorScheme: 'light', reducedMotion: 'reduce', ...options })).newPage();
  page.setDefaultTimeout(8000);
  // A scene's setup request goes in as soon as the demo exists, ahead of the
  // app's own first requests, so the app starts out knowing the result.
  await page.addInitScript(() => {
    const query = new URLSearchParams(location.search);
    // What one scene picked, such as whose accounts to show, must not carry over.
    if (query.has('scene')) sessionStorage.clear();
    const setup = JSON.parse(query.get('setup'));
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

/** Shows up on the run's page on GitHub, and does not stop anything. */
function warn(message) {
  console.warn(`${process.env.GITHUB_ACTIONS ? '::warning::' : 'Warning: '}${message}`);
}

/**
 * Reads every sentence aloud up front, into one sound file each. The good voice
 * is Kokoro (tour-voice.py). Without it, the computer's own plain voice is used,
 * and without that the video is silent.
 */
function readAloud(lines) {
  const good = spawnSync('python3', [path.join(here, 'tour-voice.py')], { input: JSON.stringify(lines), encoding: 'utf8', timeout: 240_000 });
  if (good.status === 0) return;
  warn(`The good voice is not available, so a plain one is used (demo/TOUR.md says how to add it). ${(good.stderr || good.error?.message || '').trim().split('\n').at(-1)}`);
  for (const { words, file } of lines) {
    const made = process.platform === 'darwin'
      ? spawnSync('say', ['-o', file, '--data-format=LEI16@22050', words])
      : spawnSync('pico2wave', ['-l', 'en-US', '-w', file, words]);
    if (made.status !== 0) {
      fs.rmSync(file, { force: true });
      return warn('No voice found, so the tour has no voiceover.');
    }
  }
}

/** How long a sound file lasts, in seconds. 0 when there is none. */
function lengthOf(file) {
  if (!fs.existsSync(file)) return 0;
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));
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
    async type({ into, text }) {
      for (const letter of text) {
        await frame.locator(into).pressSequentially(letter);
        await shoot(0.15);
      }
    },
    async choose({ from, option }) {
      await frame.locator(from).selectOption({ label: option });
      await settle(frame);
    },
    async file({ name, content }) {
      await frame.locator('#im-file').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: Buffer.from(content()) });
      await frame.locator('#im-previews > *').first().waitFor();
      await settle(frame);
      await steps.scrollTo('#im-previews');
    },
  };
  for (const step of scene.steps ?? []) {
    const [name, value] = Object.entries(step)[0];
    try {
      if (!steps[name]) throw new Error('there is no such step');
      await steps[name](value);
    } catch (error) {
      warn(`Tour scene "${scene.id}": the step "${name}" was skipped (${error.message.split('\n')[0]}).`);
    }
  }
}

async function makeVideo() {
  const FPS = 30;
  const filmed = only ? SCENES.filter((s) => s.id === only) : SCENES.filter((s) => !s.stillOnly);
  const voiceOf = (scene) => path.join(work, `voice${filmed.indexOf(scene)}.wav`);
  // Before the browser opens: reading aloud takes a while, and holds up everything else.
  readAloud(filmed.filter((s) => s.say).map((s) => ({ words: s.say, file: voiceOf(s) })));
  let missing = 0;
  const page = await openPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
  const shots = []; // { file, seconds }
  const voices = []; // { file, start }
  let clock = 0; // seconds filmed so far
  const stills = []; // one per scene, for the README's animated picture
  const shoot = async (seconds) => {
    const file = path.join(work, `f${String(shots.length).padStart(5, '0')}.jpg`);
    await page.screenshot({ path: file, type: 'jpeg', quality: 95 });
    // Whole frames only, so the voice and the picture stay together.
    const length = Math.round(seconds * FPS) / FPS;
    shots.push({ file, seconds: length });
    clock += length;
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

  for (const scene of filmed) {
    if (shots.length) await stage('fadeFrom', `data:image/jpeg;base64,${fs.readFileSync(shots.at(-1).file, 'base64')}`);
    const began = clock;
    const words = { title: scene.title, text: scene.text, end: scene.end };
    if (scene.card) await stage('card', words);
    else {
      try {
        await openView(frame, scene);
      } catch (error) {
        warn(`Tour scene "${scene.id}" was left out: its page did not open (${error.message.split('\n')[0]}).`);
        await stage('fade', 0);
        missing++;
        continue;
      }
      await stage('screen', words);
    }
    if (shots.length) await glide(0.35, (t) => stage('fade', 1 - t));
    poster ??= scene.card ? undefined : shots.length;
    const first = shots.length;
    const spoken = lengthOf(voiceOf(scene));
    if (spoken) voices.push({ file: voiceOf(scene), start: began + 0.4 });
    if (scene.card) await shoot(2.5);
    else await play(scene, frame, { shoot, glide, point });
    // Stay on the last picture until the sentence is finished.
    const left = began + 0.4 + spoken + 0.6 - clock;
    if (spoken && left > 0) await shoot(left);
    stills.push((scene.stillFirst ? shots[first] : shots.at(-1)).file);
  }

  // The website then keeps the last good video.
  if (missing > filmed.length / 3) throw new Error(`${missing} scenes did not open, so no video was made.`);

  const list = (items) => {
    const file = path.join(work, 'list.txt');
    // ffmpeg ignores the last length unless the last picture is named twice.
    fs.writeFileSync(file, [...items.flatMap((s) => [`file '${s.file}'`, `duration ${s.seconds}`]), `file '${items.at(-1).file}'`].join('\n'));
    return ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', file];
  };
  const sound = voices.length ? [
    ...voices.flatMap((v) => ['-i', v.file]),
    '-filter_complex', `${voices.map((v, i) => `[${i + 1}:a]aresample=44100,adelay=${Math.round(v.start * 1000)}:all=1[v${i}]`).join(';')};${voices.map((v, i) => `[v${i}]`).join('')}amix=inputs=${voices.length}:normalize=0,loudnorm=I=-16:TP=-1.5,apad[voice]`,
    '-map', '0:v', '-map', '[voice]', '-c:a', 'aac', '-b:a', '96k', '-ar', '44100', '-t', clock.toFixed(3),
  ] : [];
  execFileSync('ffmpeg', [...list(shots), ...sound, '-vf', `fps=${FPS},format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '21', '-movflags', '+faststart', path.join(outDir, 'tour.mp4')], { stdio: 'inherit' });
  // GitHub shows moving pictures in a README only as GIFs under 5 MB, so that
  // one is a still per scene; clicking it opens the video.
  execFileSync('ffmpeg', [...list(stills.map((file) => ({ file, seconds: 2.8 }))), '-vf', 'fps=5,scale=1280:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=160[p];[b][p]paletteuse=dither=none:diff_mode=rectangle', '-loop', '0', path.join(outDir, 'tour.gif')], { stdio: 'inherit' });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', shots[poster ?? 0].file, '-frames:v', '1', path.join(outDir, 'poster.jpg')], { stdio: 'inherit' });
  await page.context().close();
}

async function makePictures() {
  const desktop = await openPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  for (const scene of SCENES.filter((s) => s.view)) {
    await openView(desktop.mainFrame(), scene).catch(() => warn(`The picture of "${scene.id}" may be wrong: its page did not open.`));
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

function makePage() {
  const esc = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const features = SCENES.filter((s) => s.view).map((s) => `
      <li>
        <a href="../#/${s.view}"><img src="${s.id}.png" width="1280" height="800" loading="lazy" alt="${esc(s.picture)}"></a>
        <h2>${esc(s.title)}</h2>
        <p>${esc(s.text)}</p>
      </li>`).join('');
  fs.writeFileSync(path.join(outDir, 'index.html'), fs.readFileSync(path.join(here, 'tour-page.html'), 'utf8')
    .replaceAll('{{SITE_URL}}', SITE_URL).replaceAll('{{REPO_URL}}', REPO_URL).replace('{{FEATURES}}', features));
}

// Builds the live demo into demo/dist: the normal front end from public/,
// plus one script that runs the app's routes in the browser on made-up data.
// Run with: npm run demo:build   (then serve demo/dist with any static server)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { SCENES, SITE_URL, REPO_URL } from './tour-scenes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const out = process.argv[2] ? path.resolve(process.argv[2]) : path.join(here, 'dist');
const require = createRequire(import.meta.url);

// Server-only modules are swapped for small browser stand-ins.
const STUBS = {
  express: { path: path.join(here, 'browser/express-shim.js') },
  'node:crypto': { path: path.join(here, 'browser/crypto-shim.js') },
  'node:path': { contents: 'export default { join: (...parts) => parts.join("/") };' },
  plaid: { contents: 'export class Configuration {} export class PlaidApi {} export const PlaidEnvironments = {};' },
};
const swaps = {
  name: 'demo-swaps',
  setup(b) {
    b.onResolve({ filter: /^(express|plaid|node:crypto|node:path)$/ }, (a) =>
      STUBS[a.path].path ? { path: STUBS[a.path].path } : { path: a.path, namespace: 'demo-stub' }
    );
    b.onResolve({ filter: /\/config\.js$/ }, (a) =>
      a.importer.endsWith(path.join('src', 'app.js')) ? { path: 'config', namespace: 'demo-stub' } : null
    );
    b.onResolve({ filter: /^demo:migrations$/ }, () => ({ path: 'migrations', namespace: 'demo-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'demo-stub' }, (a) => {
      if (a.path === 'config') return { contents: 'export const ROOT_DIR = "";' };
      if (a.path === 'migrations') {
        const dir = path.join(root, 'src/db/migrations');
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
        return { contents: `export default ${JSON.stringify(files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')))};` };
      }
      return { contents: STUBS[a.path].contents };
    });
  },
};

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, 'public'), out, { recursive: true });
for (const f of ['login.html', 'login.js', 'link-done.html', 'link-done.js', 'offline.html', 'sw.js', 'manifest.webmanifest', 'robots.txt']) {
  fs.rmSync(path.join(out, f), { force: true });
}

await build({
  entryPoints: [path.join(here, 'browser/entry.js')],
  outfile: path.join(out, 'demo.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  plugins: [swaps],
  logLevel: 'warning',
});

const sqlDist = path.dirname(require.resolve('sql.js/dist/sql-wasm.js'));
for (const f of ['sql-wasm.js', 'sql-wasm.wasm']) fs.copyFileSync(path.join(sqlDist, f), path.join(out, f));

// The demo is served from a sub-folder (GitHub Pages), so local files must be
// linked relatively, and the demo script has to load before the app's own.
const rel = (text) => text.replace(/\b(src|href)="\/(?!\/)/g, '$1="').replace(/url\((['"]?)\/(?!\/)/g, 'url($1');
const indexPath = path.join(out, 'index.html');
let html = rel(fs.readFileSync(indexPath, 'utf8'))
  .replace(/\s*<meta name="robots" content="noindex, nofollow">/g, '')
  .replace(/\s*<link rel="manifest" href="manifest\.webmanifest">/g, '');
const tags = '<script src="sql-wasm.js"></script>\n  <script src="demo.js"></script>\n  ';
const at = html.search(/<script\b[^>]*\bsrc="(?!https?:)[^"]*"/);
if (at === -1) throw new Error('Could not find a local <script> tag in public/index.html.');
html = html.slice(0, at) + tags + html.slice(at);

// Link preview (the card shown when the demo address is shared). These need
// full addresses; set DEMO_URL when publishing somewhere else.
const siteUrl = (process.env.DEMO_URL || SITE_URL).replace(/\/*$/, '/');
const title = 'Live Financial Dashboard: try the demo';
const description = 'Click around a self-hosted personal finance dashboard filled with made-up data. Free and open source; your own copy runs on your machine.';
if (fs.existsSync(path.join(here, 'share.png'))) fs.copyFileSync(path.join(here, 'share.png'), path.join(out, 'share.png'));
else console.warn('demo/share.png is missing; run npm run tour, then copy demo/dist/share.png there.');
const meta = [
  `<title>${title}</title>`,
  `<meta name="description" content="${description}">`,
  `<meta property="og:type" content="website">`,
  `<meta property="og:title" content="${title}">`,
  `<meta property="og:description" content="${description}">`,
  `<meta property="og:url" content="${siteUrl}">`,
  `<meta property="og:image" content="${siteUrl}share.png">`,
  `<meta property="og:image:width" content="1200">`,
  `<meta property="og:image:height" content="630">`,
  `<meta property="og:image:alt" content="The dashboard's overview screen with made-up data">`,
  `<meta name="twitter:card" content="summary_large_image">`,
  // Setup hints for pretend banks do not apply here: linking is turned off.
  '<style>#practice-banner, #env-badge, #env-badge-2 { display: none !important; }</style>',
  `<meta name="twitter:image" content="${siteUrl}share.png">`,
].join('\n  ');
if (!/<title>[^<]*<\/title>/.test(html)) throw new Error('Could not find <title> in public/index.html.');
fs.writeFileSync(indexPath, html.replace(/<title>[^<]*<\/title>/, meta));
for (const f of fs.readdirSync(out).filter((n) => n.endsWith('.css'))) {
  fs.writeFileSync(path.join(out, f), rel(fs.readFileSync(path.join(out, f), 'utf8')));
}

// The tour page (tour/). Its video and pictures are added by demo/tour.mjs.
const esc = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const features = SCENES.filter((s) => s.view).map((s) => `
      <li>
        <a href="../#/${s.view}"><img src="${s.id}.png" width="1280" height="800" loading="lazy" alt="${esc(s.picture)}"></a>
        <h2>${esc(s.title)}</h2>
        <p>${esc(s.text)}</p>
      </li>`).join('');
fs.mkdirSync(path.join(out, 'tour'), { recursive: true });
fs.writeFileSync(path.join(out, 'tour/index.html'), fs.readFileSync(path.join(here, 'tour-page.html'), 'utf8')
  .replaceAll('{{SITE_URL}}', siteUrl).replaceAll('{{REPO_URL}}', REPO_URL).replace('{{FEATURES}}', features));
console.log(`Demo built in ${path.relative(process.cwd(), out) || '.'}`);

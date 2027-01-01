import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/runtime.js';
import {
  buildMenuSpec,
  buildTraySpec,
  checkDesktopDataDirWarnings,
  isSafeExternalUrl,
  isSameAppOrigin,
  pickAvailablePort,
  resolveAppRoot,
  resolveDesktopDataDir,
  startDesktopRuntime,
} from '../desktop/lib/launcher.js';
import { findDashboard, normalizeDashboardAddress, saveChoice, startingChoice } from '../desktop/lib/connect.js';
import { pruneSqliteBuilds, stageAppBundle } from '../desktop/scripts/stage.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP_DIR = path.join(ROOT_DIR, 'desktop');

function makeTempDir(prefix = 'pfd-desktop-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readPngInfo(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(buf.length >= 24, `${filePath} is too short to be a valid PNG`);
  assert.deepEqual(buf.subarray(0, 8), sig, `${filePath} has invalid PNG signature`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${filePath} missing IHDR chunk`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
  };
}

test('resolveDesktopDataDir places data inside userData and supports PFD_DATA_DIR override', () => {
  const base = path.join(os.tmpdir(), 'fake-userdata');
  assert.equal(
    resolveDesktopDataDir({ userDataPath: base, env: {} }),
    path.join(path.resolve(base), 'data')
  );

  const custom = path.join(os.tmpdir(), 'custom-pfd-data');
  assert.equal(
    resolveDesktopDataDir({ userDataPath: base, env: { PFD_DATA_DIR: `  ${custom}  ` } }),
    path.resolve(custom)
  );

  assert.throws(() => resolveDesktopDataDir({ userDataPath: '', env: {} }), /userDataPath/);
});

test('checkDesktopDataDirWarnings flags cloud-synced override paths and ignores safe app data', () => {
  assert.deepEqual(
    checkDesktopDataDirWarnings('/Users/alice/Library/Application Support/Personal Finance Dashboard/data', { env: {} }),
    []
  );
  assert.equal(
    checkDesktopDataDirWarnings('/Users/alice/OneDrive/FinanceData', { env: {} }).length,
    1
  );
  assert.equal(
    checkDesktopDataDirWarnings('/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/Finance', { env: {} }).length,
    1
  );
  assert.equal(
    checkDesktopDataDirWarnings('/Users/alice/Dropbox/Finance', { env: {} }).length,
    1
  );
});

test('isSafeExternalUrl enforces strict external http/https allow-list', () => {
  const appOrigin = 'http://127.0.0.1:3000';

  // Allowed external links
  assert.equal(isSafeExternalUrl('https://cdn.plaid.com/link/v2/stable/link.html', appOrigin), true);
  assert.equal(isSafeExternalUrl('https://www.zillow.com/homedetails/123', appOrigin), true);
  assert.equal(isSafeExternalUrl('https://www.redfin.com/CA/123', appOrigin), true);
  assert.equal(isSafeExternalUrl('https://github.com/danielaicc/live-financial-dashboard/releases', appOrigin), true);
  assert.equal(isSafeExternalUrl('https://www.annualcreditreport.com/index.action', appOrigin), true);
  assert.equal(isSafeExternalUrl('http://example.org/docs', appOrigin), true);

  // Blocked same-origin links
  assert.equal(isSafeExternalUrl('http://127.0.0.1:3000/', appOrigin), false);
  assert.equal(isSafeExternalUrl('http://127.0.0.1:3000/api/status', appOrigin), false);

  // Blocked dangerous or non-web schemes and malformed URLs
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ftp://example.com/file',
    'mailto:user@example.com',
    'electron://settings',
    'not a url',
    '',
    null,
    undefined,
    'https://example.com/\nnewline',
  ]) {
    assert.equal(isSafeExternalUrl(bad, appOrigin), false, `expected ${String(bad)} to be rejected`);
  }

  // Malformed appOrigin fails closed
  assert.equal(isSafeExternalUrl('https://example.com', 'not-an-origin'), false);
  assert.equal(isSafeExternalUrl('https://example.com', ''), false);
});

test('isSameAppOrigin rejects prefix spoofing', () => {
  const appOrigin = 'http://127.0.0.1:3000';
  assert.equal(isSameAppOrigin('http://127.0.0.1:3000/', appOrigin), true);
  assert.equal(isSameAppOrigin('http://127.0.0.1:3000/accounts?tab=1', appOrigin), true);
  assert.equal(isSameAppOrigin('http://127.0.0.1:3000.evil.example/', appOrigin), false);
  assert.equal(isSameAppOrigin('http://127.0.0.1:3001/', appOrigin), false);
  assert.equal(isSameAppOrigin('https://127.0.0.1:3000/', appOrigin), false);
  assert.equal(isSameAppOrigin('javascript:void(0)', appOrigin), false);
});

test('pickAvailablePort uses preferred port when free and falls back when occupied', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const occupiedPort = blocker.address().port;

  try {
    const fallbackPort = await pickAvailablePort(occupiedPort, '127.0.0.1');
    assert.notEqual(fallbackPort, occupiedPort);
    assert.ok(Number.isInteger(fallbackPort) && fallbackPort > 0 && fallbackPort <= 65535);
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }

  const freePort = await pickAvailablePort(occupiedPort, '127.0.0.1');
  assert.equal(freePort, occupiedPort);
});

test('startDesktopRuntime boots real createRuntime on isolated dataDir, serves /healthz & /api/status, and stops cleanly', async () => {
  const tmpDir = makeTempDir();
  const dataDir = path.join(tmpDir, 'user-data', 'data');
  const strayDbPath = path.join(tmpDir, 'stray.db');

  // Ensure a stray .env in the appRoot is NOT loaded when loadDotenv defaults to false.
  const desktop = await startDesktopRuntime({
    dataDir,
    preferredPort: 0,
    env: { DATABASE_PATH: strayDbPath },
    appRoot: ROOT_DIR,
    createRuntimeImpl: createRuntime,
    runtimeOptions: {
      log: () => {},
      warn: () => {},
      error: () => {},
      updates: { status: () => ({ current: '1.1.0', checking: false, latest: null, updateAvailable: false, url: null, cloudHost: null }) },
    },
  });

  try {
    assert.match(desktop.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(desktop.origin, desktop.url);
    assert.equal(desktop.dataDir, dataDir);
    assert.ok(fs.existsSync(dataDir));

    // Confirm DATABASE_PATH override from env was ignored so DB lives inside dataDir.
    assert.equal(fs.existsSync(strayDbPath), false);
    assert.equal(path.dirname(desktop.runtime.current.config.databasePath), dataDir);

    const healthRes = await fetch(`${desktop.url}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.app, 'personal-finance-dashboard');

    const statusRes = await fetch(`${desktop.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(typeof status.plaidEnabled, 'boolean');
    assert.ok(Array.isArray(status.connections));
  } finally {
    await desktop.stop();
    // Second stop is idempotent.
    await desktop.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('startDesktopRuntime respects loadDotenv: false by default', async () => {
  const tmpDir = makeTempDir();
  let capturedOpts = null;
  const fakeRuntime = {
    async start() {
      return { main: { port: 4321 } };
    },
    async stop() {},
    addresses() {
      return { main: { port: 4321 } };
    },
  };

  try {
    const res = await startDesktopRuntime({
      dataDir: tmpDir,
      preferredPort: 0,
      createRuntimeImpl: (opts) => {
        capturedOpts = opts;
        return fakeRuntime;
      },
    });
    assert.equal(capturedOpts.loadDotenv, false);
    assert.equal(capturedOpts.env.HOST, '127.0.0.1');
    assert.equal(res.port, 4321);
    await res.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildTraySpec and buildMenuSpec include required actions and wire Start at Login checkbox', () => {
  const noop = () => {};
  const handlers = {
    showDashboard: noop,
    openInBrowser: noop,
    syncBanksNow: noop,
    openDataFolder: noop,
    toggleStartAtLogin: noop,
    checkForUpdates: noop,
    openGuide: noop,
    quit: noop,
  };

  const tray = buildTraySpec({ url: 'http://127.0.0.1:3000', openAtLogin: true, version: '1.1.0', handlers });
  const trayLabels = tray.filter((item) => item.label).map((item) => item.label);
  for (const required of [
    'Show Dashboard',
    'Open in Default Browser',
    'Sync Banks Now',
    'Open Data Folder',
    'Start at Login',
    'Check for Updates',
    'Quit Personal Finance Dashboard',
  ]) {
    assert.ok(trayLabels.includes(required), `tray missing "${required}"`);
  }
  const loginItem = tray.find((item) => item.label === 'Start at Login');
  assert.equal(loginItem.type, 'checkbox');
  assert.equal(loginItem.checked, true);

  const macMenu = buildMenuSpec({ url: 'http://127.0.0.1:3000', openAtLogin: false, version: '1.1.0', platform: 'darwin', handlers });
  assert.equal(macMenu[0].label, 'Personal Finance Dashboard');
  const winMenu = buildMenuSpec({ url: 'http://127.0.0.1:3000', openAtLogin: false, version: '1.1.0', platform: 'win32', handlers });
  assert.equal(winMenu[0].label, 'Dashboard');

  const dashSub = winMenu[0].submenu;
  assert.equal(dashSub.find((i) => i.label === 'Start at Login').checked, false);
  assert.equal(dashSub.find((i) => i.label === 'Show Dashboard').click, noop);
  assert.equal(dashSub.find((i) => i.label === 'Quit Personal Finance Dashboard').click, noop);
});

test('the menus drop what only works for a dashboard on this computer', () => {
  const labels = (items) => items.flatMap((i) => [i.label, ...(i.submenu ? labels(i.submenu) : [])]);
  for (const build of [buildTraySpec, buildMenuSpec]) {
    const here = labels(build({ url: 'http://127.0.0.1:3000' }));
    const elsewhere = labels(build({ url: 'https://money.example.com', remote: true }));
    for (const label of ['Sync Banks Now', 'Open Data Folder']) {
      assert.ok(here.includes(label));
      assert.ok(!elsewhere.includes(label));
    }
    assert.ok(here.includes('Choose Another Dashboard…') && elsewhere.includes('Choose Another Dashboard…'));
  }
});

test('a typed dashboard address is understood, and plain http on the internet is refused', () => {
  for (const [typed, origin] of [
    ['my-dash.workers.dev', 'https://my-dash.workers.dev'],
    [' https://Money.example.com/login.html#/plan ', 'https://money.example.com'],
    ['localhost:3000', 'http://localhost:3000'],
    ['192.168.1.20:3000/', 'http://192.168.1.20:3000'],
    ['homeserver:3000', 'http://homeserver:3000'],
    ['mini.local:3000', 'http://mini.local:3000'],
    ['http://100.101.1.2:3000', 'http://100.101.1.2:3000'],
    ['home.tail1234.ts.net', 'https://home.tail1234.ts.net'],
  ]) assert.equal(normalizeDashboardAddress(typed), origin, typed);
  assert.throws(() => normalizeDashboardAddress(''), /Type the address/);
  assert.throws(() => normalizeDashboardAddress('http://money.example.com'), /not secure/);
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'https://me:pw@example.com', 'not an address']) {
    assert.throws(() => normalizeDashboardAddress(bad), /does not look like/, bad);
  }
});

test('the app opens only an address where this dashboard answers', async () => {
  const answer = (body, url, ok = true) => async () => ({ ok, url, json: async () => body });
  const mine = { ok: true, app: 'personal-finance-dashboard', version: '1.4.0' };
  const at = 'https://money.example.com';
  assert.equal(await findDashboard(at, { fetchImpl: answer(mine, `${at}/healthz`) }), at);
  assert.equal(
    await findDashboard(at, { fetchImpl: answer(mine, 'https://new.example.com/healthz') }),
    'https://new.example.com',
    'follows a moved address'
  );
  await assert.rejects(findDashboard(at, { fetchImpl: answer(mine, 'http://money.example.com/healthz') }), /not secure/);
  await assert.rejects(findDashboard(at, { fetchImpl: answer({ app: 'other' }, `${at}/healthz`) }), /not this dashboard/);
  await assert.rejects(findDashboard(at, { fetchImpl: async () => { throw new Error('offline'); } }), /Nothing answered/);
});

test('only a truly new app asks where the dashboard is, and the choice is kept', () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-choice-'));
  const dataDir = path.join(userDataPath, 'data');
  const start = (env = {}) => startingChoice({ userDataPath, dataDir, env });
  try {
    assert.equal(start(), null);
    assert.deepEqual(start({ PFD_DATA_DIR: '/x' }), { address: null });
    fs.mkdirSync(dataDir);
    fs.writeFileSync(path.join(dataDir, 'finance-production.db'), '');
    assert.deepEqual(start(), { address: null }, 'people who already use the app are not asked');
    saveChoice(userDataPath, { address: 'https://money.example.com' });
    assert.deepEqual(start(), { address: 'https://money.example.com' });
    saveChoice(userDataPath, { address: null });
    assert.deepEqual(start(), { address: null });
    fs.writeFileSync(path.join(userDataPath, 'dashboard-choice.json'), '{"address":"file:///etc"}');
    assert.deepEqual(start(), { address: null }, 'a damaged choice falls back to the data here');
  } finally {
    fs.rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('the installers include the window that asks for the address', () => {
  const builder = fs.readFileSync(path.join(DESKTOP_DIR, 'electron-builder.yml'), 'utf8').split(/\r?\n/);
  for (const name of ['connect.html', 'connect-page.js', 'connect-preload.js']) {
    assert.ok(builder.includes(`  - ${name}`), name);
    assert.ok(fs.existsSync(path.join(DESKTOP_DIR, name)));
  }
});

test('resolveAppRoot handles packaged resources and dev checkout', () => {
  assert.equal(
    resolveAppRoot({ isPackaged: true, resourcesPath: '/opt/app/resources', desktopDir: '/tmp/desktop' }),
    path.join('/opt/app/resources', 'app-bundle')
  );
  assert.equal(
    resolveAppRoot({ isPackaged: false, resourcesPath: '', desktopDir: DESKTOP_DIR }),
    ROOT_DIR
  );
});

test('stageAppBundle copies runtime files without data or .env', () => {
  const tmpDir = makeTempDir('pfd-stage-test-');
  const outDir = path.join(tmpDir, 'app-bundle');
  try {
    const result = stageAppBundle({ repoRoot: ROOT_DIR, outDir, installDeps: false });
    assert.equal(result.installedDeps, false);
    assert.ok(fs.existsSync(path.join(outDir, 'src', 'runtime.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'public', 'index.html')));
    assert.ok(fs.existsSync(path.join(outDir, 'package.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'package-lock.json')));
    assert.equal(fs.existsSync(path.join(outDir, '.env')), false);
    assert.equal(fs.existsSync(path.join(outDir, 'data')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pruneSqliteBuilds keeps every chip for this OS, drops the rest, and fails when none fits', () => {
  const tmpDir = makeTempDir('pfd-prune-test-');
  const sqliteDir = path.join(tmpDir, 'node_modules', 'better-sqlite3');
  try {
    for (const dir of ['prebuilds', 'deps', 'src', 'lib']) fs.mkdirSync(path.join(sqliteDir, dir), { recursive: true });
    for (const name of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linuxmusl-x64', 'win32-x64']) {
      fs.writeFileSync(path.join(sqliteDir, 'prebuilds', `${name}.node`), '');
    }
    assert.deepEqual(pruneSqliteBuilds(tmpDir, 'darwin'), ['darwin-arm64.node', 'darwin-x64.node']);
    assert.deepEqual(fs.readdirSync(path.join(sqliteDir, 'prebuilds')).sort(), ['darwin-arm64.node', 'darwin-x64.node']);
    assert.deepEqual(fs.readdirSync(sqliteDir).sort(), ['lib', 'prebuilds']);
    assert.throws(() => pruneSqliteBuilds(tmpDir, 'win32'), /no ready-made build for win32/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('README download links match the files a release must contain', () => {
  const release = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'release.yml'), 'utf8');
  const required = new Set(release.match(/Personal-Finance-Dashboard-[\w-]+\.\w+/g));
  assert.equal(required.size, 7);
  for (const doc of ['README.md', 'docs/DESKTOP.md']) {
    const text = fs.readFileSync(path.join(ROOT_DIR, doc), 'utf8');
    const linked = [...text.matchAll(/releases\/latest\/download\/([^)\s]+)/g)].map((m) => m[1]);
    assert.equal(linked.length, 5, `${doc} should link each installer`);
    for (const name of linked) assert.ok(required.has(name), `${doc} links ${name}, which releases do not contain`);
  }
});

test('publishing the Docker image asks for permission to write packages where it runs', () => {
  const docker = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'docker.yml'), 'utf8');
  const [before, publish] = docker.split(/^  publish:$/m);
  assert.equal(/packages:\s*write|docker login|--push/.test(before), false, 'trial builds must not be able to publish');
  assert.match(publish, /if: inputs\.version != ''/);
  assert.match(publish, /packages:\s*write/);
});

test('the Cloudflare deploy page asks only for the password', () => {
  const example = fs.readFileSync(path.join(ROOT_DIR, '.env.example'), 'utf8');
  assert.deepEqual(example.match(/^[A-Z_]+(?==)/gm), ['APP_PASSWORD']);
});

test('root package.json stays free of Electron while desktop config and workflow are valid', () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const allRootDeps = { ...rootPkg.dependencies, ...rootPkg.devDependencies };
  assert.equal('electron' in allRootDeps, false);
  assert.equal('electron-builder' in allRootDeps, false);
  assert.equal('@electron/rebuild' in allRootDeps, false);

  const desktopPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
  assert.equal(desktopPkg.type, 'module');
  assert.equal(desktopPkg.main, 'main.js');
  assert.equal(desktopPkg.version, rootPkg.version);
  assert.match(desktopPkg.devDependencies.electron, /^\d+\.\d+\.\d+$/);
  assert.match(desktopPkg.devDependencies['electron-builder'], /^\d+\.\d+\.\d+$/);
  assert.match(desktopPkg.homepage, /^https:/, 'the .deb cannot be built without a homepage');

  const builderYml = fs.readFileSync(path.join(DESKTOP_DIR, 'electron-builder.yml'), 'utf8');
  assert.match(builderYml, /appId:\s*com\.danielaicc\.personal-finance-dashboard/);
  assert.match(builderYml, /productName:\s*Personal Finance Dashboard/);
  assert.match(builderYml, /artifactName:\s*"Personal-Finance-Dashboard-\$\{os\}-\$\{arch\}\.\$\{ext\}"/);
  assert.match(builderYml, /perMachine:\s*false/);
  assert.match(builderYml, /oneClick:\s*true/);
  assert.match(builderYml, /target:\s*AppImage/);
  assert.match(builderYml, /target:\s*dmg/);
  assert.match(builderYml, /entitlements:\s*assets\/entitlements\.mac\.plist/);

  const plist = fs.readFileSync(path.join(DESKTOP_DIR, 'assets', 'entitlements.mac.plist'), 'utf8');
  assert.match(plist, /com\.apple\.security\.cs\.disable-library-validation/);
  assert.match(plist, /com\.apple\.security\.cs\.allow-jit/);

  const workflow = fs.readFileSync(path.join(ROOT_DIR, '.github', 'workflows', 'desktop.yml'), 'utf8');
  assert.match(workflow, /macos-latest/);
  assert.match(workflow, /windows-latest/);
  assert.match(workflow, /ubuntu-latest/);
  assert.match(workflow, /timeout-minutes:\s*30/);
  assert.equal(/contents:\s*write|gh release/.test(workflow), false, 'only release.yml may publish');

  const preload = fs.readFileSync(path.join(DESKTOP_DIR, 'preload.js'), 'utf8');
  assert.match(preload, /contextBridge\.exposeInMainWorld/);
  assert.match(preload, /isDesktop:\s*true/);
  assert.equal(/ipcRenderer/.test(preload), false);
  assert.equal(/child_process/.test(preload), false);
  assert.equal(/require\(['"]fs['"]\)|require\(['"]node:fs['"]\)/.test(preload), false);
  assert.equal(/require\(['"]\.\/package\.json['"]\)/.test(preload), false);

  const mainSrc = fs.readFileSync(path.join(DESKTOP_DIR, 'main.js'), 'utf8');
  assert.match(mainSrc, /contextIsolation:\s*true/);
  assert.match(mainSrc, /nodeIntegration:\s*false/);
  assert.match(mainSrc, /sandbox:\s*true/);
  assert.match(mainSrc, /webSecurity:\s*true/);
  assert.match(mainSrc, /requestSingleInstanceLock/);
  assert.match(mainSrc, /setWindowOpenHandler/);
  assert.match(mainSrc, /will-navigate/);
});

test('bundled desktop icon assets are valid PNGs and SVG', () => {
  const assetsDir = path.join(DESKTOP_DIR, 'assets');
  const svg = fs.readFileSync(path.join(assetsDir, 'icon.svg'), 'utf8');
  assert.match(svg, /<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);

  const icon = readPngInfo(path.join(assetsDir, 'icon.png'));
  assert.equal(icon.width, 512);
  assert.equal(icon.height, 512);

  const tray = readPngInfo(path.join(assetsDir, 'tray.png'));
  assert.equal(tray.width, 32);
  assert.equal(tray.height, 32);

  const trayTpl = readPngInfo(path.join(assetsDir, 'trayTemplate.png'));
  assert.equal(trayTpl.width, 32);
  assert.equal(trayTpl.height, 32);

  const trayTpl2x = readPngInfo(path.join(assetsDir, 'trayTemplate@2x.png'));
  assert.equal(trayTpl2x.width, 64);
  assert.equal(trayTpl2x.height, 64);
});

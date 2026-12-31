// Opens a built desktop app the way a person would and checks that the
// dashboard inside it really works: the server answers, reports the expected
// version, has created its database, and is showing in the app's window.
//
//   node scripts/smoke-test.mjs <path to the app's executable> [extra app arguments]
//
// Uses a temporary data folder, so it never touches real data.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const START_TIMEOUT_MS = 90_000;
const PORT = 3000; // The app uses 3000 whenever it is free.
const DEBUG_PORT = 9333; // Lets this check read what the app's window shows.

const [executable, ...appArgs] = process.argv.slice(2);
if (!executable) {
  console.error('Usage: node scripts/smoke-test.mjs <executable> [app arguments]');
  process.exit(2);
}

// Inside this repository, an app that was packaged without its node_modules
// would quietly borrow the repository's own copy and look fine.
const appFolder = path.dirname(path.resolve(executable));
const fromRepo = path.relative(path.dirname(DESKTOP_DIR), appFolder);
// On Windows, a path on another drive comes back absolute.
const insideRepo = !fromRepo.startsWith('..') && !path.isAbsolute(fromRepo);
if (insideRepo && fs.existsSync(path.join(appFolder, 'resources'))) {
  console.error('Copy the unpacked app outside this repository first; in here it can pass even when it is broken.');
  process.exit(2);
}

const expectedVersion = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8')).version;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function assertPortFree(port) {
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`Port ${port} is in use, so this check could be answered by another program.`)));
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });
}

function stopApp(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL'); // The app and its helper processes.
  } catch {
    child.kill('SIGKILL');
  }
}

/** Repeats `check` until it returns something, the app closes, or time runs out. */
async function waitFor(child, what, check) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.spawnError) throw child.spawnError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`The app closed while starting (exit code ${child.exitCode}, signal ${child.signalCode}).`);
    }
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // Not up yet.
    }
    await sleep(500);
  }
  throw new Error(`${what} did not happen within ${START_TIMEOUT_MS / 1000} seconds.`);
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
  return res.ok ? res.json() : null;
}

/** Reads the text the app's window is showing. */
async function readWindowText() {
  const targets = await getJson(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const page = targets?.find((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${PORT}/`));
  if (!page) return null;
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No answer from the window.')), 3_000);
      socket.onerror = () => reject(new Error('Could not read the window.'));
      socket.onopen = () =>
        socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.body.innerText' } }));
      socket.onmessage = (event) => {
        clearTimeout(timer);
        resolve(JSON.parse(event.data).result?.result?.value ?? null);
      };
    });
  } finally {
    socket.close();
  }
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-smoke-'));
let child = null;
let failure = null;
try {
  await assertPortFree(PORT);
  await assertPortFree(DEBUG_PORT);
  child = spawn(executable, [`--remote-debugging-port=${DEBUG_PORT}`, ...appArgs], {
    env: { ...process.env, PFD_DATA_DIR: dataDir, UPDATE_CHECK: 'false' },
    stdio: 'inherit',
    detached: process.platform !== 'win32',
  });
  child.once('error', (err) => {
    child.spawnError = err;
  });

  const health = await waitFor(child, 'The dashboard answering', () => getJson(`http://127.0.0.1:${PORT}/healthz`));
  if (health.version !== expectedVersion) {
    throw new Error(`Expected version ${expectedVersion}, but the app reports ${health.version}.`);
  }
  await waitFor(child, 'The dashboard showing in the window', async () => /overview/i.test((await readWindowText()) ?? ''));
  if (!fs.readdirSync(dataDir).some((name) => name.endsWith('.db'))) {
    throw new Error('The app did not create its database.');
  }
  console.log(`OK: version ${health.version} opened, showed the dashboard in its window and created its database.`);
} catch (err) {
  failure = err;
} finally {
  if (child) stopApp(child);
  await sleep(1_000); // Windows releases the database file shortly after the app ends.
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

if (failure) {
  console.error(`FAILED: ${failure.message}`);
  process.exit(1);
}
process.exit(0);

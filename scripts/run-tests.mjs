import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TEST_DIR = path.join(ROOT_DIR, 'test');
const BROWSER_IMPORT_RE = /\bfrom\s+['"][^'"]*cdp-helper\.js['"]|\bimport\s*\(\s*['"][^'"]*cdp-helper\.js['"]\s*\)/;
const BROWSER_CONCURRENCY = '2';

function runNodeTest(args) {
  const res = spawnSync(process.execPath, ['--test', ...args], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  if (res.signal) {
    console.error(`node --test terminated by signal ${res.signal}`);
    return 1;
  }
  return res.status ?? 1;
}

const extraArgs = process.argv.slice(2);
if (extraArgs.length > 0) {
  process.exit(runNodeTest(extraArgs));
}

const allTestFiles = fs
  .readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

const unitFiles = [];
const browserFiles = [];
for (const relPath of allTestFiles) {
  const src = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
  if (BROWSER_IMPORT_RE.test(src)) {
    browserFiles.push(relPath);
  } else {
    unitFiles.push(relPath);
  }
}

let exitCode = 0;

if (unitFiles.length > 0) {
  const unitStatus = runNodeTest(unitFiles);
  if (unitStatus !== 0) exitCode = unitStatus;
}

if (browserFiles.length > 0) {
  const browserStatus = runNodeTest([`--test-concurrency=${BROWSER_CONCURRENCY}`, ...browserFiles]);
  if (browserStatus !== 0 && exitCode === 0) exitCode = browserStatus;
}

process.exit(exitCode);

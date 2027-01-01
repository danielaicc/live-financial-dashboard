// Refreshes public/vendor/pdfjs, Mozilla's PDF reader, which reads PDF
// statements. It is kept in the repository so it works the same on a computer,
// in Docker, on Cloudflare and in the live demo, and nothing is ever loaded
// from another website.
// Run with: node scripts/update-pdfjs.mjs [version]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'public/vendor/pdfjs');
const wanted = process.argv[2] || 'latest';
if (!/^(latest|\d+\.\d+\.\d+)$/.test(wanted)) throw new Error('Give a version such as 6.5.438.');

const info = await (await fetch(`https://registry.npmjs.org/pdfjs-dist/${wanted}`)).json();
const archive = Buffer.from(await (await fetch(info.dist.tarball)).arrayBuffer());
const digest = `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}`;
if (digest !== info.dist.integrity) throw new Error('The download does not match its published checksum.');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfjs-'));
fs.writeFileSync(path.join(tmp, 'a.tgz'), archive);
execFileSync('tar', ['xzf', 'a.tgz'], { cwd: tmp });
fs.mkdirSync(out, { recursive: true });
// The "legacy" build also runs in older browsers. Saved as .js, which every
// web server knows how to send.
const files = { 'legacy/build/pdf.min.mjs': 'pdf.js', 'legacy/build/pdf.worker.min.mjs': 'pdf.worker.js', LICENSE: 'LICENSE' };
const sums = {};
for (const [from, to] of Object.entries(files)) {
  const bytes = fs.readFileSync(path.join(tmp, 'package', from));
  fs.writeFileSync(path.join(out, to), bytes);
  sums[to] = crypto.createHash('sha256').update(bytes).digest('hex');
}
fs.writeFileSync(path.join(out, 'version.json'), `${JSON.stringify({ package: 'pdfjs-dist', version: info.version, license: info.license, sha256: sums }, null, 2)}\n`);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`pdf.js ${info.version} saved in public/vendor/pdfjs`);

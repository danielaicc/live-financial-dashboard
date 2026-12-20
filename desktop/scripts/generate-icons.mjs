// Pure-Node icon generator using zlib (zero external image tools required).
// Produces desktop/assets/icon.svg, icon.png (512x512), tray.png (32x32),
// trayTemplate.png (32x32), and trayTemplate@2x.png (64x64) matching public/icon.svg.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const DESKTOP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = path.join(DESKTOP_DIR, 'assets');

const BRAND_RGB = [0x3f, 0x3f, 0xb0];
const WHITE_RGB = [0xff, 0xff, 0xff];

// Matches public/icon.svg geometry on a 32x32 viewBox.
const BARS = [
  { x: 9, yTop: 17, yBottom: 22 },
  { x: 14, yTop: 13, yBottom: 22 },
  { x: 19, yTop: 16, yBottom: 22 },
  { x: 24, yTop: 9, yBottom: 22 },
];
const BAR_RADIUS = 1.3; // stroke-width 2.6 / 2

const ICON_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">',
  '  <rect width="512" height="512" rx="128" fill="#3f3fb0"/>',
  '  <path d="M144 352v-80M224 352V208M304 352v-96M384 352V144" stroke="#ffffff" stroke-width="41.6" stroke-linecap="round"/>',
  '</svg>',
  '',
].join('\n');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function roundedRectSdf(px, py, halfW, halfH, r) {
  const dx = Math.abs(px) - (halfW - r);
  const dy = Math.abs(py) - (halfH - r);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r;
}

function capsuleSdf(px, py, x, y1, y2, r) {
  const clampedY = Math.max(y1, Math.min(y2, py));
  return Math.hypot(px - x, py - clampedY) - r;
}

function smoothCoverage(dist, aa) {
  return Math.max(0, Math.min(1, 0.5 - dist / aa));
}

function renderBrandIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = 32 / size;
  const aa = Math.max(scale * 1.15, 0.001);

  for (let y = 0; y < size; y++) {
    const vy = (y + 0.5) * scale;
    for (let x = 0; x < size; x++) {
      const vx = (x + 0.5) * scale;
      const bgDist = roundedRectSdf(vx - 16, vy - 16, 16, 16, 8);
      const bgAlpha = smoothCoverage(bgDist, aa);
      let barDist = Infinity;
      for (const bar of BARS) {
        barDist = Math.min(barDist, capsuleSdf(vx, vy, bar.x, bar.yTop, bar.yBottom, BAR_RADIUS));
      }
      const barAlpha = smoothCoverage(barDist, aa);
      const r = Math.round(BRAND_RGB[0] * (1 - barAlpha) + WHITE_RGB[0] * barAlpha);
      const g = Math.round(BRAND_RGB[1] * (1 - barAlpha) + WHITE_RGB[1] * barAlpha);
      const b = Math.round(BRAND_RGB[2] * (1 - barAlpha) + WHITE_RGB[2] * barAlpha);
      const a = Math.round(bgAlpha * 255);
      const idx = (y * size + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }
  return encodePng(size, size, buf);
}

// Monochrome template icon for macOS menu bar (black + alpha auto-inverts in dark mode).
function renderTrayTemplate(size) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = 32 / size;
  const aa = Math.max(scale * 1.1, 0.001);
  // Expand slightly around center for crisp menu bar legibility.
  const bars = [
    { x: 7.5, yTop: 18, yBottom: 25 },
    { x: 13.1, yTop: 13, yBottom: 25 },
    { x: 18.8, yTop: 16, yBottom: 25 },
    { x: 24.5, yTop: 7, yBottom: 25 },
  ];

  for (let y = 0; y < size; y++) {
    const vy = (y + 0.5) * scale;
    for (let x = 0; x < size; x++) {
      const vx = (x + 0.5) * scale;
      let d = Infinity;
      for (const bar of bars) {
        d = Math.min(d, capsuleSdf(vx, vy, bar.x, bar.yTop, bar.yBottom, 1.9));
      }
      const alpha = smoothCoverage(d, aa);
      const idx = (y * size + x) * 4;
      buf[idx] = 0;
      buf[idx + 1] = 0;
      buf[idx + 2] = 0;
      buf[idx + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, buf);
}

export function generateIcons(targetDir = ASSETS_DIR) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'icon.svg'), ICON_SVG, 'utf8');
  fs.writeFileSync(path.join(targetDir, 'icon.png'), renderBrandIcon(512));
  fs.writeFileSync(path.join(targetDir, 'tray.png'), renderBrandIcon(32));
  fs.writeFileSync(path.join(targetDir, 'trayTemplate.png'), renderTrayTemplate(32));
  fs.writeFileSync(path.join(targetDir, 'trayTemplate@2x.png'), renderTrayTemplate(64));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateIcons();
  console.log(`Generated icons in ${ASSETS_DIR}`);
}

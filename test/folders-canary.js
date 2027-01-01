/**
 * Canary sweep inputs for the weekly backup and the watched folder. Makes a real
 * folder, outside the app's data folder, so every route can succeed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CSV = 'Date,Description,Amount\n12/02/2026,CANARY MARKET,-18.40\n';
export const CANARY_BACKUP_PASSPHRASE = 'CANARY_WEEKLY_PASSPHRASE_2z8x4c6v';

export function folderRouteCases() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'pfd-canary-folder-'));
  process.on('exit', () => fs.rmSync(folder, { recursive: true, force: true }));
  const file = (name, content) => {
    fs.writeFileSync(path.join(folder, name), content);
    fs.utimesSync(path.join(folder, name), new Date('2026-12-05'), new Date('2026-12-05'));
    return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
  };
  const open = file('open.csv', CSV);
  const hide = file('hide.csv', `${CSV}12/03/2026,CANARY STALL,-2.00\n`);
  const bad = { folder: 'not/absolute', id: 'missing' };
  return {
    'POST /api/folders/browse': { expectedStatus: 200, body: { path: folder }, failBody: { path: 'not/absolute' } },
    'GET /api/auto-backup': { expectedStatus: 200 },
    'POST /api/auto-backup': {
      expectedStatus: 200,
      body: { folder, passphrase: CANARY_BACKUP_PASSPHRASE },
      failBody: { folder, passphrase: 'short' },
    },
    'POST /api/auto-backup/run': { expectedStatus: 200, body: {} },
    'POST /api/auto-backup/off': { expectedStatus: 200, body: {} },
    'GET /api/watched-folder': { expectedStatus: 200 },
    'POST /api/watched-folder': { expectedStatus: 200, body: { folder }, failBody: bad },
    'POST /api/watched-folder/open': { expectedStatus: 200, body: { id: open }, failBody: bad },
    'POST /api/watched-folder/hide': { expectedStatus: 200, body: { id: hide }, failBody: bad },
  };
}

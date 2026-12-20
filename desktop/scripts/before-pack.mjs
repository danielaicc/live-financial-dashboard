// electron-builder beforePack hook: ensures better-sqlite3 in app-bundle
// is rebuilt for the exact target architecture being packaged (e.g. arm64 and x64).
import { rebuildNativeModules } from './rebuild.mjs';

const ARCH_NAMES = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
};

export default async function beforePack(context) {
  const arch = ARCH_NAMES[context?.arch] || process.arch;
  if (arch === 'universal') return;
  const electronVersion = context?.packager?.info?.electronVersion;
  await rebuildNativeModules({
    arch,
    ...(electronVersion ? { electronVersion } : {}),
  });
}

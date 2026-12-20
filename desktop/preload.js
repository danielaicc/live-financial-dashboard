// Minimal read-only bridge exposed to the sandboxed renderer process.
// Exposes zero Node.js APIs, filesystem handles, or arbitrary IPC channels.
// Reads the app version from main-process `additionalArguments` because
// relative module imports are unavailable when `sandbox: true`.
const { contextBridge } = require('electron');

const versionArg = process.argv.find((arg) => arg.startsWith('--pfd-version='));
const appVersion = versionArg ? versionArg.slice('--pfd-version='.length) : '0.0.0';

contextBridge.exposeInMainWorld(
  'desktopApp',
  Object.freeze({
    isDesktop: true,
    platform: process.platform,
    version: appVersion,
  })
);

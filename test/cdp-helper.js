/**
 * Shared headless Chrome / DevTools Protocol helper for browser tests.
 *
 * Rules:
 * - In CI (`process.env.CI`), a missing browser fails the test rather than skipping.
 * - If Chrome fails partway through starting, its process and temp profile are
 *   always cleaned up so nothing hangs the test runner.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const TRANSIENT_NAVIGATION_ERROR_RE =
  /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/i;

export function isTransientNavigationError(err) {
  return Boolean(err && TRANSIENT_NAVIGATION_ERROR_RE.test(String(err.message || err)));
}

const DEFAULT_WAIT_FOR_MS = process.env.CI
  ? (process.platform === 'win32' ? 15_000 : 12_000)
  : 6_000;

export function findChrome() {
  const winCandidates =
    process.platform === 'win32'
      ? [
          process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          process.env['PROGRAMFILES(X86)'] &&
            path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
          process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          process.env['PROGRAMFILES(X86)'] &&
            path.join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
      : [];
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...winCandidates,
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * Returns the path to a local Chrome/Chromium binary. In CI (`process.env.CI`),
 * fails the test if none is installed — except in the minimal `bare-install`
 * Node-only container, which intentionally has no browser installed.
 */
export function requireChrome(t) {
  const chromePath = findChrome();
  if (chromePath) return chromePath;
  if (process.env.CI && process.env.GITHUB_JOB !== 'bare-install') {
    assert.fail('No Chrome/Chromium binary found in CI; browser test cannot be skipped in CI.');
  }
  t.skip('No local Chrome/Chromium binary available in this environment');
  return null;
}

export async function createCdpClient(
  chromePath,
  {
    prefix = 'pfd-chrome-',
    retries = 1,
    totalTimeoutMs = 35_000,
    signal,
  } = {}
) {
  const deadline = Date.now() + totalTimeoutMs;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Chrome startup aborted');
    }
    const attemptsLeft = retries - attempt + 1;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const attemptTimeoutMs = Math.max(1000, Math.floor(remaining / attemptsLeft));
    try {
      return await launchCdpOnce(chromePath, { prefix, timeoutMs: attemptTimeoutMs, signal });
    } catch (err) {
      lastErr = err;
      const isSlowStart = err instanceof Error && err.message.startsWith('Chrome DevTools did not start');
      if (signal?.aborted || !isSlowStart || attempt >= retries || Date.now() >= deadline) throw err;
    }
  }
  throw lastErr || new Error(`Chrome DevTools did not start (${chromePath})`);
}

async function launchCdpOnce(chromePath, { prefix = 'pfd-chrome-', timeoutMs = 20_000, signal } = {}) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Chrome startup aborted');
  }
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const useProcessGroup = process.platform !== 'win32';
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-sync',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: useProcessGroup,
      env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'disabled:' },
    }
  );
  // Keep a no-op error handler attached so late spawn errors can never surface as uncaughtException.
  proc.on('error', () => {});

  let exited = false;
  const exitPromise = new Promise((resolve) => {
    proc.once('exit', () => {
      exited = true;
      resolve();
    });
    proc.once('error', () => {
      exited = true;
      resolve();
    });
  });

  const killChrome = () => {
    try {
      proc.stderr?.destroy?.();
    } catch {
      // Ignore.
    }
    if (useProcessGroup && proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // Ignore if process group already exited.
      }
    }
    try {
      proc.kill('SIGKILL');
    } catch {
      // Ignore if already exited.
    }
    try {
      proc.unref?.();
    } catch {
      // Ignore.
    }
  };

  const removeProfile = () => {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Ignore leftover lock.
    }
  };

  const killAndRemoveProfile = () => {
    killChrome();
    removeProfile();
    if (!exited) {
      exitPromise.then(() => removeProfile());
    }
  };

  const cleanupAfterFailure = async () => {
    killChrome();
    if (!exited) {
      let t;
      try {
        await Promise.race([
          exitPromise,
          new Promise((resolve) => {
            t = setTimeout(resolve, 300);
          }),
        ]);
      } finally {
        clearTimeout(t);
      }
    }
    removeProfile();
  };

  let wsUrl;
  let browserWs;
  const pending = new Map();
  let closedErr = null;
  const rejectAllPending = (err) => {
    if (!closedErr) closedErr = err;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(err);
    }
  };

  const abortError = () =>
    signal?.reason instanceof Error ? signal.reason : new Error('Chrome startup aborted');
  const onSignalAbort = () => {
    rejectAllPending(abortError());
    try {
      browserWs?.close();
    } catch {
      // Ignore.
    }
    killAndRemoveProfile();
  };
  signal?.addEventListener('abort', onSignalAbort, { once: true });

  try {
    wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.stderr?.off?.('data', onData);
        proc.off('exit', onExit);
        proc.off('error', onError);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const timer = setTimeout(
        () => done(reject, new Error(`Chrome DevTools did not start (${chromePath}): ${stderr}`)),
        timeoutMs
      );
      timer.unref?.();
      const onData = (chunk) => {
        stderr += chunk.toString('utf8');
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) done(resolve, m[1]);
      };
      const onExit = (code) => {
        done(reject, new Error(`Chrome exited early (${code}, ${chromePath}): ${stderr}`));
      };
      const onError = (err) => {
        done(reject, new Error(`Chrome failed to start (${chromePath}, ${err?.code || err?.message || err})`));
      };
      const onAbort = () => {
        done(reject, abortError());
      };
      proc.stderr.on('data', onData);
      proc.once('exit', onExit);
      proc.once('error', onError);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });

    if (signal?.aborted) throw abortError();

    browserWs = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onErr = (ev) => {
        signal?.removeEventListener('abort', onAbort);
        reject(ev);
      };
      const onAbort = () => reject(abortError());
      browserWs.addEventListener('open', onOpen, { once: true });
      browserWs.addEventListener('error', onErr, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  } catch (err) {
    signal?.removeEventListener('abort', onSignalAbort);
    rejectAllPending(err);
    try {
      browserWs?.close();
    } catch {
      // Ignore.
    }
    await cleanupAfterFailure();
    throw err;
  }

  let nextId = 1;
  const consoleErrors = [];
  browserWs.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const details = msg.params?.exceptionDetails;
      const text = details?.exception?.description || details?.text || 'Uncaught exception';
      consoleErrors.push({ kind: 'exception', text });
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params?.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ''))
        .join(' ');
      consoleErrors.push({ kind: 'console.error', text });
    }
  });
  browserWs.addEventListener('close', () => {
    rejectAllPending(new Error('Chrome DevTools connection closed'));
  });
  browserWs.addEventListener('error', () => {
    rejectAllPending(new Error('Chrome DevTools connection error'));
  });
  proc.once('exit', (code) => {
    rejectAllPending(new Error(`Chrome exited unexpectedly (${code})`));
  });

  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      if (closedErr) {
        reject(closedErr);
        return;
      }
      if (browserWs.readyState !== WebSocket.OPEN) {
        reject(new Error('Chrome DevTools socket is not open'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        browserWs.send(JSON.stringify(payload));
      } catch (err) {
        pending.delete(id);
        reject(err);
      }
    });

  let sessionId;
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Page.bringToFront', {}, sessionId);
    await send(
      'Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] },
      sessionId
    );
    if (signal?.aborted) throw abortError();
  } catch (err) {
    signal?.removeEventListener('abort', onSignalAbort);
    rejectAllPending(err);
    try {
      browserWs.close();
    } catch {
      // Ignore.
    }
    await cleanupAfterFailure();
    throw err;
  }
  signal?.removeEventListener('abort', onSignalAbort);

  const evalJs = async (expression) => {
    const res = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  const pressKey = async (key, code = key, keyCode = 0) => {
    const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : '';
    if (text) {
      // Use 'keyDown' with text (matching Puppeteer/Playwright) and omit
      // nativeVirtualKeyCode (Windows VK 13 is kVK_ANSI_W on macOS, not Return).
      await send(
        'Input.dispatchKeyEvent',
        {
          type: 'keyDown',
          key,
          code,
          text,
          unmodifiedText: text,
          windowsVirtualKeyCode: keyCode,
        },
        sessionId
      );
    } else {
      await send(
        'Input.dispatchKeyEvent',
        { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode },
        sessionId
      );
    }
    await send(
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode },
      sessionId
    );
  };

  /** Sends real keyDown/char/keyUp events one character at a time (including digits into <input type="date">). */
  const typeText = async (text, { delayMs = 0 } = {}) => {
    for (const ch of String(text)) {
      const code =
        ch >= '0' && ch <= '9'
          ? `Digit${ch}`
          : ch >= 'a' && ch <= 'z'
            ? `Key${ch.toUpperCase()}`
            : ch >= 'A' && ch <= 'Z'
              ? `Key${ch}`
              : ch === ' '
                ? 'Space'
                : ch === '.'
                  ? 'Period'
                  : ch === ','
                    ? 'Comma'
                    : ch === '$'
                      ? 'Digit4'
                      : '';
      const vk = ch.toUpperCase().charCodeAt(0);
      await send(
        'Input.dispatchKeyEvent',
        { type: 'keyDown', key: ch, code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
        sessionId
      );
      await send(
        'Input.dispatchKeyEvent',
        { type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
        sessionId
      );
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }
  };

  // What the page looked like when a wait ran out, so a timeout that only
  // happens now and then can be understood from the log of that one run.
  const describePage = async () => {
    let timer;
    try {
      const state = await Promise.race([
        evalJs(`(() => {
          const files = performance.getEntriesByType('resource');
          const loaded = new Set(files.map((f) => f.name));
          return {
            address: location.href,
            state: document.readyState,
            secondsSinceOpened: Math.round(performance.now() / 100) / 10,
            view: [...document.querySelectorAll('.view:not([hidden])')].map((v) => v.dataset.view),
            scriptsNotLoaded: [...document.scripts].map((s) => s.src).filter((src) => src && !loaded.has(src)),
            lastRequests: files.slice(-6).map((f) => new URL(f.name).pathname + ' ' + f.responseStatus + ' at ' + Math.round(f.startTime) + 'ms, took ' + Math.round(f.duration) + 'ms'),
          };
        })()`),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('the page did not answer within 2 seconds')), 2000);
        }),
      ]);
      return `Page: ${JSON.stringify(state)}\nErrors: ${JSON.stringify(consoleErrors.slice(-5))}`;
    } catch (err) {
      return `Page: could not be read (${err.message})`;
    } finally {
      clearTimeout(timer);
    }
  };

  const waitFor = async (predicateExpr, timeoutMs = DEFAULT_WAIT_FOR_MS) => {
    const deadline = Date.now() + timeoutMs;
    let lastTransientErr = null;
    while (Date.now() < deadline) {
      try {
        if (await evalJs(predicateExpr)) return;
        lastTransientErr = null;
      } catch (err) {
        if (
          isTransientNavigationError(err) &&
          !closedErr &&
          browserWs.readyState === WebSocket.OPEN
        ) {
          lastTransientErr = err;
        } else {
          throw err;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    const suffix = lastTransientErr ? ` (last CDP error: ${lastTransientErr.message})` : '';
    throw new Error(`Timed out waiting for: ${predicateExpr}${suffix}\n${await describePage()}`);
  };

  const close = async () => {
    let closeTimer;
    try {
      await Promise.race([
        send('Browser.close'),
        new Promise((r) => {
          closeTimer = setTimeout(r, 500);
        }),
      ]);
    } catch {
      // Ignore.
    } finally {
      clearTimeout(closeTimer);
    }
    rejectAllPending(new Error('Chrome DevTools client closed'));
    try {
      browserWs.close();
    } catch {
      // Ignore.
    }
    if (!exited) {
      let t;
      try {
        await Promise.race([
          exitPromise,
          new Promise((r) => {
            t = setTimeout(r, 500);
          }),
        ]);
      } finally {
        clearTimeout(t);
      }
    }
    if (!exited) {
      killChrome();
      let t;
      try {
        await Promise.race([
          exitPromise,
          new Promise((r) => {
            t = setTimeout(r, 1000);
          }),
        ]);
      } finally {
        clearTimeout(t);
      }
    } else if (useProcessGroup && proc.pid) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // Ignore if process group already exited.
      }
    }
    removeProfile();
  };

  const getConsoleErrors = () => [...consoleErrors];
  const clearConsoleErrors = () => {
    consoleErrors.length = 0;
  };
  const screenshot = async (filePath) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
  };

  return {
    send: (m, p) => send(m, p, sessionId),
    evalJs,
    pressKey,
    typeText,
    waitFor,
    getConsoleErrors,
    clearConsoleErrors,
    screenshot,
    close,
  };
}

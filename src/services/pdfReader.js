/**
 * Reads PDF statements found in the watched folder. A PDF dropped on the
 * Import page is read by the browser instead; both run public/pdf-text.js.
 *
 * Downloads folders are full of other PDFs and nobody asked for each one to be
 * opened, so the work happens on a separate thread with limited memory and
 * time: a broken or hostile file can neither stall nor crash the dashboard.
 */
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const ONE_FILE_MS = 15_000;

/** `read(bytes)` resolves to the statement's text, or null. Call `close()` when done. */
export function createPdfReader({ timeoutMs = ONE_FILE_MS } = {}) {
  let worker = null;
  const stop = () => {
    worker?.terminate();
    worker = null;
  };
  return {
    read(bytes) {
      return new Promise((resolve) => {
        worker ??= new Worker(fileURLToPath(import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 256 } });
        const w = worker;
        const finish = (text, broken) => {
          clearTimeout(timer);
          w.off('message', answered).off('error', failed).off('exit', failed);
          if (broken) {
            w.on('error', () => {}); // it may still complain while being stopped
            if (worker === w) stop();
          }
          resolve(text);
        };
        const answered = (text) => finish(text, false);
        const failed = () => finish(null, true);
        const timer = setTimeout(failed, timeoutMs);
        w.on('message', answered).on('error', failed).on('exit', failed);
        w.postMessage(bytes);
      });
    },
    close: stop,
  };
}

if (!isMainThread && parentPort) {
  // Only needed for drawing pages, which never happens here.
  for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[name] ??= class {};
  const { warn } = console;
  console.warn = () => {};
  const ready = Promise.all([import('../../public/vendor/pdfjs/pdf.js'), import('../../public/pdf-text.js')]).then(([pdfjs, { pdfToText }]) => {
    console.warn = warn;
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../public/vendor/pdfjs/pdf.worker.js', import.meta.url).href;
    return (bytes) => pdfToText(pdfjs, bytes, { worthReading: (text) => /balance/i.test(text) && /statement|account/i.test(text) });
  });
  parentPort.on('message', async (bytes) => {
    const text = await ready.then((read) => read(bytes)).catch(() => null);
    parentPort.postMessage(text);
  });
}

import { createRuntime } from './runtime.js';

const runtime = createRuntime();

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Hard limit so spare or stuck connections can never keep the process alive past ~2s.
  const hardExit = setTimeout(() => process.exit(0), 2000);
  hardExit.unref?.();
  runtime
    .stop()
    .catch(() => {})
    .finally(() => process.exit(0));
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await runtime.start();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

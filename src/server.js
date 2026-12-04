import { createRuntime } from './runtime.js';

const runtime = createRuntime();

const shutdown = () => {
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

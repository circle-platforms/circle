import { parentPort, workerData } from 'node:worker_threads';
import { glob } from 'glob';

const { pattern, cwd, posix } = workerData;

try {
  const files = await glob(pattern, {
    cwd,
    nodir: true,
    dot: true,
    ignore: ['**/.git/**', '**/node_modules/**'],
    follow: false,
    ...(posix ? { posix: true } : {}),
  });
  files.sort();
  parentPort?.postMessage({ ok: true, files });
} catch (error) {
  const err = error instanceof Error ? error : new Error(String(error));
  parentPort?.postMessage({
    ok: false,
    error: {
      name: err.name,
      message: err.message,
      code:
        typeof error === 'object' && error !== null && 'code' in error
          ? error.code
          : undefined,
      stack: err.stack,
    },
  });
}

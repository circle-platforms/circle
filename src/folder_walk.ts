import { setImmediate as turn } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

/** Lets other work run now and then while scanning files, and throws once stopped. */
export class SearchClock {
  private last = performance.now();
  constructor(private readonly signal: AbortSignal) {}
  /** Between two files: yields to the event loop every 20 ms, and throws once stopped. */
  async pause(): Promise<void> {
    this.signal.throwIfAborted();
    if (performance.now() - this.last < 20) return;
    await turn();
    this.last = performance.now();
    this.signal.throwIfAborted();
  }
}

function walkWorkerPath(): string {
  const base =
    typeof __filename === 'string'
      ? pathToFileURL(__filename).href
      : import.meta.url;
  const resolved = fileURLToPath(new URL('./folder_walk_worker.mjs', base));
  return resolved.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
}

type WorkerMessage =
  | { ok: true; files: string[] }
  | {
      ok: false;
      error: {
        name?: string;
        message?: string;
        code?: unknown;
        stack?: string;
      };
    };

/**
 * The files under a folder that match a pattern, `.git` and `node_modules` left out.
 * Runs the directory walk and sort in a worker thread so concurrent scans do not block
 * the main event loop.
 */
export function filesUnder(
  pattern: string,
  cwd: string,
  signal: AbortSignal,
  posix = false,
): Promise<{ files: string[]; stopped: boolean }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(walkWorkerPath(), {
      workerData: { pattern, cwd, posix },
      execArgv: [],
    });
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg: WorkerMessage) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      if (msg.ok) {
        resolve({ files: msg.files, stopped: false });
      } else {
        const err = new Error(
          msg.error.message ?? 'folder walk failed',
        ) as NodeJS.ErrnoException;
        if (msg.error.name) err.name = msg.error.name;
        if (typeof msg.error.code === 'string') err.code = msg.error.code;
        if (msg.error.stack) err.stack = msg.error.stack;
        reject(err);
      }
    });
    worker.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void worker.terminate();
      reject(error);
    });
    worker.once('exit', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`folder walk worker exited unexpectedly (${code})`));
    });
  });
}

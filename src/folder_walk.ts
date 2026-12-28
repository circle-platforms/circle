import { readdir, type Dirent } from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import { glob } from 'glob';

/** How far a search goes through folders: names that it reads, and time. */
export interface WalkLimits {
  entries: number;
  ms: number;
}
/**
 * Ordinary projects stay far below both: the sources of Linux are some 100,000 names. A home folder
 * can hold tens of millions, and their names alone do not fit into memory.
 */
export const WALK_LIMITS: WalkLimits = { entries: 200_000, ms: 60_000 };

/** The time of one search, and its turns: other work goes on while it reads. */
export class SearchClock {
  private readonly until: number;
  private last = performance.now();
  constructor(
    readonly limits: WalkLimits,
    private readonly signal: AbortSignal,
  ) {
    this.until = performance.now() + limits.ms;
  }
  get over(): boolean {
    return performance.now() >= this.until;
  }
  /** Between two files: lets other work run now and then, and throws once the search is stopped. */
  async pause(): Promise<void> {
    this.signal.throwIfAborted();
    if (performance.now() - this.last < 20) return;
    await turn();
    this.last = performance.now();
    this.signal.throwIfAborted();
  }
}

/**
 * The files under a folder that match a pattern, `.git` and `node_modules` left out. `stopped`
 * says that there is more in the folder than the limits let it go through.
 */
export async function filesUnder(
  pattern: string,
  cwd: string,
  clock: SearchClock,
  signal: AbortSignal,
  posix = false,
): Promise<{ files: string[]; stopped: boolean }> {
  let left = clock.limits.entries;
  let stopped = false;
  const counted = (
    path: string,
    options: { withFileTypes: true },
    done: (error: NodeJS.ErrnoException | null, entries?: Dirent[]) => void,
  ): void => {
    if (left <= 0 || clock.over || signal.aborted) {
      stopped = true;
      done(null, []);
      return;
    }
    readdir(path, options, (error, entries) => {
      if (error) return done(error);
      if (entries.length > left) {
        stopped = true;
        entries.length = Math.max(0, left);
      }
      left -= entries.length;
      done(null, entries);
    });
  };
  const files = await glob(pattern, {
    cwd,
    nodir: true,
    dot: true,
    ignore: ['**/.git/**', '**/node_modules/**'],
    follow: false,
    ...(posix ? { posix } : {}),
    fs: { readdir: counted as typeof readdir },
  });
  signal.throwIfAborted();
  return { files: files.sort(), stopped };
}
/** What a search says when it did not go through everything. */
export function partNote(clock: SearchClock): string {
  const { entries, ms } = clock.limits;
  return (
    `Note: only a part was searched. A search ends after ${entries.toLocaleString('en-US')} files and folders ` +
    `or ${ms / 1000} seconds, and this one came to that. What is above is valid but incomplete: ` +
    'give a more specific path to search the rest.'
  );
}

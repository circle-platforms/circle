import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { mayStillRun, processExists } from './process_alive.js';

/*
 * What commands print, on disk. A run is one registry of commands in one process. It has a
 * folder in the project's data folder, `background_jobs/<pid>-<began>-<id>/`, with the output
 * of each command in `run-<n>.log`, and one of the same name under `scratch/` for what the
 * commands write there for the model to read back. The certificates and keys that commands
 * generate are under `keys/`, in a folder of that name again, which goes when the run ends.
 */
export const OUTPUT_FOLDER = 'background_jobs';
export const SCRATCH_FOLDER = 'scratch';
export const KEY_FOLDER = 'keys';
/** In a run's folder: `<n> <conversation>` for each command. */
const OWNERS = 'owners';
const DAY = 86_400_000;
const RETENTION = 7 * DAY;
const WHOLE = { recursive: true, force: true };

/** The runs that are open in this process, each with the names of the files it still needs. */
const openRuns = new Map<string, () => ReadonlySet<string>>();
export function openRun(name: string, needed: () => ReadonlySet<string>): void {
  openRuns.set(name, needed);
}
export function closeRun(name: string): void {
  openRuns.delete(name);
}

/** The file for the output of a run's nth command, which runs for a conversation. */
export function outputFile(
  folder: string,
  n: number,
  conversation: string,
): string {
  // Another Circle can have removed the folder with a conversation that worked in it before
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  appendFileSync(join(folder, OWNERS), `${n} ${conversation}\n`, {
    mode: 0o600,
  });
  return join(folder, `run-${n}.log`);
}

function latestEnded(folder: string, fallback: number): number {
  let files: string[];
  try {
    files = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    // Unreadable folder: never delete what cannot be proven old enough.
    return Infinity;
  }
  let latest: number | undefined;
  for (const file of files) {
    if (!/^run-\d+(?:\.stderr)?\.log$/.test(file)) continue;
    try {
      const mtime = statSync(join(folder, file)).mtimeMs;
      latest = latest === undefined ? mtime : Math.max(latest, mtime);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return Infinity;
    }
  }
  return latest ?? fallback;
}

/** The folders that runs left whose process is gone, 7 days after their last command ended. */
export function endedRuns(dataFolder: string): string[] {
  const seen = new Map<string, { name: string; pid: number; began: number }>();
  for (const parent of [OUTPUT_FOLDER, SCRATCH_FOLDER, KEY_FOLDER])
    for (const run of runsIn(join(dataFolder, parent)))
      if (!seen.has(run.name)) seen.set(run.name, run);
  const eligible = new Set<string>();
  for (const { name, pid, began } of seen.values()) {
    if (openRuns.has(name) || processExists(pid)) continue;
    const ended = latestEnded(join(dataFolder, OUTPUT_FOLDER, name), began);
    if (Date.now() - ended > RETENTION) eligible.add(name);
  }
  return [OUTPUT_FOLDER, SCRATCH_FOLDER, KEY_FOLDER].flatMap((parent) =>
    runsIn(join(dataFolder, parent))
      .filter(({ name }) => eligible.has(name))
      .map(({ name }) => join(dataFolder, parent, name)),
  );
}

/** For a project that opens: what cannot be removed is no reason not to open it. */
export function removeEndedRuns(dataFolder: string): void {
  try {
    for (const folder of endedRuns(dataFolder))
      try {
        rmSync(folder, WHOLE);
      } catch {
        /* It stays, and the next one tries again. */
      }
  } catch {
    /* A folder that cannot be listed. */
  }
}

/**
 * Removes the output that `unwanted` names from a project's data folder. It is told whose the
 * output is, where that was written down, and when the command ended. The run of another
 * process that is `running` is left to it, and so is what an open run of this process still
 * needs. A closed run whose commands have no output left loses what they wrote in `scratch/`
 * as well.
 */
export async function discardOutput(
  dataFolder: string,
  unwanted: (conversation: string | undefined, ended: number) => boolean,
  failed: (error: unknown) => void = () => {},
  running: (pid: number, since: number) => boolean = processExists,
): Promise<void> {
  const root = join(dataFolder, OUTPUT_FOLDER);
  for (const { name, pid, began } of runsIn(root)) {
    if (pid !== process.pid && running(pid, began)) continue;
    const folder = join(root, name);
    try {
      const owners = await ownersOf(folder);
      // Nothing of it would go, however long ago it ended
      if (![undefined, ...owners.values()].some((id) => unwanted(id, 0)))
        continue;
      let left = false;
      for (const file of await readdir(folder)) {
        const n = /^run-(\d+)(?:\.stderr)?\.log$/.exec(file)?.[1];
        if (!n) continue;
        const path = join(folder, file);
        try {
          const ended = (await stat(path)).mtimeMs;
          if (
            openRuns.get(name)?.().has(file) ||
            !unwanted(owners.get(n), ended)
          )
            left = true;
          else await rm(path, { ...WHOLE, maxRetries: 3 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          left = true;
          failed(error);
        }
      }
      if (left || openRuns.has(name) || !owners.size) continue;
      await rm(join(dataFolder, SCRATCH_FOLDER, name), WHOLE);
      await rm(folder, WHOLE);
    } catch (error) {
      // Another clean-up can have removed the run meanwhile
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failed(error);
    }
  }
}

/**
 * Removes the output of deleted conversations, from every project since one can move. No run
 * works for them any more. What cannot be removed goes with the rest of its run, 7 days after
 * its last command ended.
 */
export async function discardOutputOf(
  conversations: readonly string[],
  projects: string,
): Promise<void> {
  for (const project of await readdir(projects).catch(() => []))
    await discardOutput(
      join(projects, project),
      (conversation) => !!conversation && conversations.includes(conversation),
      undefined,
      mayStillRun,
    ).catch(() => {});
}

async function ownersOf(folder: string): Promise<Map<string, string>> {
  const saved = await readFile(join(folder, OWNERS), 'utf8').catch(() => '');
  return new Map(
    saved
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]),
  );
}

function runsIn(
  folder: string,
): { name: string; pid: number; began: number }[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names.flatMap((name) => {
    const [, pid, began] = /^(\d+)-(\d+)-[a-z0-9]+$/.exec(name) ?? [];
    return pid ? [{ name, pid: Number(pid), began: Number(began) }] : [];
  });
}

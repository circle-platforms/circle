// Which Circle may write to a conversation: a lock beside the history, renewed while its owner lives.
//
// A lock that was not renewed looks the same whether its owner is gone or the computer slept, and after
// a sleep every lock looks like that until its owner's next beat. So one that belongs to this process is
// never taken for stale, one whose owner is known to have ended is taken at once, and any other only when
// nobody renews it for another beat while the computer is awake.
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { ensureHome } from './paths.js';

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

export const SESSION_LEASE_STALE_MS = 30000;
const STALE = SESSION_LEASE_STALE_MS;
const UPDATE = 5000;
/** How often a lock in doubt is looked at, and how often without a renewal its owner counts as gone. */
const LOOK_MS = 1000;
const QUIET_LOOKS = Math.ceil(UPDATE / LOOK_MS) + 2;
export function occupiedSessionMessage(sessionId: string): string {
  return `this session is open in another terminal. Close it there to continue, or copy it with circle --fork ${sessionId}`;
}

export class SessionOccupiedError extends Error {
  constructor(readonly sessionId: string) {
    super(occupiedSessionMessage(sessionId));
    this.name = 'SessionOccupiedError';
  }
}
function leasePath(home: string, sessionId: string): string {
  const directory = join(realpathSync(ensureHome(home)), 'session-locks');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return join(directory, createHash('sha256').update(sessionId).digest('hex'));
}
const lockOf = (path: string): string => path + '.lock';
const ownerFile = (path: string): string => path + '.owner';

/** Written beside a lock by who took it. A Circle before 1.28 writes none. */
interface Owner {
  mark: string;
  pid: number;
  host: string;
  /** The lock it goes with: another one there now is somebody else's. */
  lock: number;
}
function ownerOf(path: string): Owner | undefined {
  try {
    const owner = JSON.parse(readFileSync(ownerFile(path), 'utf8')) as Owner;
    return typeof owner?.mark === 'string' && Number.isSafeInteger(owner.pid)
      ? owner
      : undefined;
  } catch {
    return undefined;
  }
}
/** The process that took it is known to have ended. */
function ended(owner: Owner): boolean {
  if (owner.host !== hostname() || owner.pid <= 0) return false;
  if (owner.pid === process.pid) return true;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
function lockAt(path: string): { id: number; renewed: number } | undefined {
  try {
    const stat = statSync(lockOf(path));
    return { id: stat.ino, renewed: stat.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The locks this process holds, by path. */
const held = new Set<string>();
/** Locks in doubt: when they were last renewed, and how many looks ago that was seen. */
const doubted = new Map<
  string,
  { renewed: number; looks: number; sweep: boolean }
>();
let looking: NodeJS.Timeout | undefined;

/** `doubt`: not renewed for so long that its owner is gone, or the computer slept. */
function stateOf(path: string): 'free' | 'held' | 'doubt' {
  if (held.has(path)) return 'held';
  const lock = lockAt(path);
  if (!lock) return 'free';
  if (lock.renewed >= Date.now() - STALE) return 'held';
  const owner = ownerOf(path);
  if (owner?.lock === lock.id && ended(owner)) return 'free';
  const seen = doubted.get(path);
  return seen?.renewed === lock.renewed && seen.looks >= QUIET_LOOKS
    ? 'free'
    : 'doubt';
}
/** Takes away the lock of an owner that is gone, unless somebody renewed or took it meanwhile. */
function clear(path: string): void {
  if (stateOf(path) !== 'free') return;
  doubted.delete(path);
  try {
    // First, or it could be the next owner's
    rmSync(ownerFile(path), { force: true });
    rmdirSync(lockOf(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
/** Looks at a lock in doubt from now on. Looks count and not the clock: none is taken while the computer sleeps. */
function doubt(path: string, sweep = false): void {
  const seen = doubted.get(path);
  if (seen) seen.sweep ||= sweep;
  else {
    const lock = lockAt(path);
    if (!lock) return;
    doubted.set(path, { renewed: lock.renewed, looks: 0, sweep });
  }
  looking ??= setInterval(look, LOOK_MS);
  looking.unref();
}
function look(): void {
  let more = false;
  for (const [path, seen] of doubted) {
    try {
      if (lockAt(path)?.renewed !== seen.renewed) doubted.delete(path);
      else if (++seen.looks < QUIET_LOOKS) more = true;
      else if (seen.sweep) clear(path);
    } catch {
      doubted.delete(path);
    }
  }
  if (more) return;
  clearInterval(looking);
  looking = undefined;
}
/** Waits here until somebody renews a lock in doubt, or nobody did for long enough. */
function settle(path: string): void {
  const lock = lockAt(path);
  if (!lock) return;
  const step = 100;
  for (let i = 0; i < (QUIET_LOOKS * LOOK_MS) / step; i++) {
    sleepSync(step);
    if (lockAt(path)?.renewed !== lock.renewed) return;
  }
  doubted.set(path, {
    renewed: lock.renewed,
    looks: QUIET_LOOKS,
    sweep: false,
  });
}

export interface SessionLease {
  assertActive(): void;
  release(): void;
}
/**
 * `wait`: a lock in doubt is watched here until it is clear whose it is, up to seven seconds. Without it
 * the conversation counts as open elsewhere for now, and whoever asks again later is told.
 * `brief`: for one write. It leaves the note of an owner whose lock was cleared, who takes it again.
 */
export function acquireSessionLease(
  home: string,
  sessionId: string,
  onCompromised?: (error: Error) => void,
  { wait = true, brief = false }: { wait?: boolean; brief?: boolean } = {},
): SessionLease {
  let compromised: Error | undefined;
  let released = false;
  let unlock: () => void;
  const path = leasePath(home, sessionId);
  const mark = randomUUID();
  const take = (): void => {
    unlock = lockfile.lockSync(path, {
      realpath: false,
      stale: STALE,
      update: UPDATE,
      onCompromised: lost,
    });
    held.add(path);
    doubted.delete(path);
    if (brief) return;
    try {
      const owner: Owner = {
        mark,
        pid: process.pid,
        host: hostname(),
        lock: lockAt(path)!.id,
      };
      writeFileSync(ownerFile(path), JSON.stringify(owner), { mode: 0o600 });
    } catch {
      /* The lock holds without it. */
    }
  };
  /** Another Circle cleared it, or something touched it, and nobody had it since. */
  const ours = (): boolean => {
    const owner = ownerOf(path);
    if (owner?.mark !== mark) return false;
    const lock = lockAt(path);
    if (lock && lock.id !== owner.lock) return false;
    if (lock) rmdirSync(lockOf(path));
    return true;
  };
  function lost(error: Error): void {
    held.delete(path);
    if (released) return;
    try {
      if (ours()) {
        take();
        return;
      }
    } catch {
      /* Somebody was faster. */
    }
    compromised = error;
    onCompromised?.(error);
  }
  try {
    if (stateOf(path) === 'doubt') {
      if (wait) settle(path);
      else doubt(path);
    }
    if (stateOf(path) !== 'free') throw new SessionOccupiedError(sessionId);
    clear(path);
    take();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOCKED')
      throw new SessionOccupiedError(sessionId);
    throw error;
  }
  return {
    assertActive() {
      if (compromised) throw compromised;
      if (released) throw new Error('session ownership has been released');
    },
    release() {
      if (released) return;
      released = true;
      // A compromised lease has already been removed from proper-lockfile's registry.
      if (compromised) return;
      held.delete(path);
      if (!brief) rmSync(ownerFile(path), { force: true });
      unlock();
    },
  };
}
/** Asked again and again by whoever waits for it: a lock in doubt is free once nobody has renewed it for long enough. */
export function sessionOccupied(home: string, sessionId: string): boolean {
  const path = leasePath(home, sessionId);
  const state = stateOf(path);
  if (state === 'doubt') doubt(path);
  return state !== 'free';
}
/** Removes the locks that owners who are gone left behind. One in doubt goes later, if this process lives that long. */
export function sweepStaleSessionLocks(home: string): void {
  let directory: string;
  let names: string[];
  try {
    directory = join(realpathSync(ensureHome(home)), 'session-locks');
    names = readdirSync(directory);
  } catch {
    return;
  }
  const locks = new Set(names.filter((name) => name.endsWith('.lock')));
  for (const name of names) {
    const path = join(directory, name.replace(/\.(?:lock|owner)$/, ''));
    try {
      if (locks.has(name)) {
        const state = stateOf(path);
        if (state === 'doubt') doubt(path, true);
        else if (state === 'free') clear(path);
      } else if (name.endsWith('.owner') && !locks.has(lockNameOf(name))) {
        // Its lock is gone. The owner itself, if it lives, knows its lock again by this
        const owner = ownerOf(path);
        if (owner && !held.has(path) && ended(owner))
          rmSync(ownerFile(path), { force: true });
      }
    } catch {
      /* Held, or already removed. */
    }
  }
}
const lockNameOf = (ownerName: string): string =>
  ownerName.replace(/\.owner$/, '.lock');

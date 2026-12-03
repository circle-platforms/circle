// Signals a POSIX process group, as Circle stops what it started, and ends a
// process tree on any platform (taskkill on Windows).
import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Runs a program and calls back when it has ended, whether it failed or not. */
type RunProgram = (file: string, args: string[], done: () => void) => unknown;
const runProgram: RunProgram = (file, args, done) =>
  execFile(file, args, () => done());

/** Whether Node has reported the end of a process it started: it then has an exit code or a signal. */
const ended = (child: ChildProcess): boolean =>
  child.exitCode != null || child.signalCode != null;

/**
 * Ends the tree of a process Circle started, on Windows: `taskkill /T /F` by its PID, and only while that PID is
 * still the process's. Windows gives the PID of an ended process to the next process it starts, and Node lets go of
 * a process as it reports its end; from then on the PID may be another program's, which taskkill would end with all
 * it started. What the ended process left running is out of taskkill's reach by that PID anyway: it follows only
 * parents that still run. A taskkill that fails is not an error.
 */
export function taskkillTree(
  child: ChildProcess,
  runTaskkill: RunProgram = runProgram,
): Promise<void> {
  const pid = child.pid;
  if (!pid || ended(child)) return Promise.resolve();
  return new Promise((done) =>
    runTaskkill('taskkill', ['/PID', String(pid), '/T', '/F'], () => done()),
  );
}

/** Whether a process in the group can still run: one not exited, not a zombie. */
export async function groupHasLiveMember(pgid: number): Promise<boolean> {
  const { stdout } = await run('/bin/ps', ['-A', '-o', 'pgid=,stat=']);
  return stdout.split('\n').some((row) => {
    const [group, state] = row.trim().split(/\s+/);
    return Number(group) === pgid && !!state && !state.startsWith('Z');
  });
}

/**
 * Sends `signal` to every process in the group. False when the group has
 * stopped: no process has its id (ESRCH), or, as macOS answers with EPERM,
 * its members have all exited and are not yet reaped. A refusal while a live
 * member remains still throws.
 */
export async function signalProcessGroup(
  pgid: number,
  signal: NodeJS.Signals,
): Promise<boolean> {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM' && !(await groupHasLiveMember(pgid))) return false;
    throw error;
  }
}

/**
 * Ends a process together with what it started. On POSIX that is the process group it leads, so it must have been
 * spawned with `detached: true`. On Windows it is its process tree, always forced, and nothing once the process has
 * ended (see `taskkillTree`). A process that is already gone is not an error.
 */
export function killProcessTree(
  child: ChildProcess,
  force: boolean,
  platform: NodeJS.Platform = process.platform,
  runTaskkill: RunProgram = runProgram,
): Promise<void> {
  const pid = child.pid;
  if (!pid) return Promise.resolve();
  if (platform === 'win32') return taskkillTree(child, runTaskkill);
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    try {
      child.kill(force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      /* Already gone. */
    }
  }
  return Promise.resolve();
}

/**
 * Asks a process tree to end, then forces it after `graceMs`. Returns a function that cancels the forced kill, for
 * when the process ended in time. On Windows the first call is forced already, and the second one does nothing once
 * the process has ended.
 */
export function stopProcessTree(
  child: ChildProcess,
  graceMs = 500,
  platform: NodeJS.Platform = process.platform,
  runTaskkill: RunProgram = runProgram,
): () => void {
  void killProcessTree(child, false, platform, runTaskkill);
  const escalation = setTimeout(
    () => void killProcessTree(child, true, platform, runTaskkill),
    graceMs,
  );
  return () => clearTimeout(escalation);
}

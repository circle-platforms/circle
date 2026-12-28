import { uptime } from 'node:os';

export function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only this one says that there is none. One of another user may not be signalled, and where
    // it cannot be told, what the process may still use is left alone
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Whether the process that had this id at `since` may still run. The system gives ids out again,
 * above all once the computer was started again: what had one before that is gone. A virtual
 * machine that was paused since then looks as if it was started later than it was: only for
 * what does no harm when the process runs after all.
 */
export function mayStillRun(pid: number, since: number): boolean {
  // A minute for a clock that was put right
  const restarted = since < Date.now() - uptime() * 1000 - 60_000;
  return !restarted && processExists(pid);
}

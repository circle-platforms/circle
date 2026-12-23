// What a process is started with is there for every process of the machine to read (`ps`). A command line or an argument
// that a saved secret's value went into is therefore no argument of the process: it is started without it, and reads it
// from file descriptor 3, a pipe that only this process and Circle hold.
import type { Readable, Writable } from 'node:stream';

/** A process to start, and what it is given on file descriptor 3. */
export interface PrivateStart {
  args: string[];
  input: string;
}

/** Stands after the command line, so that a line the shell did not get whole is not run. */
const LINE_END = '#circle:end-of-command';
/**
 * What `sh -c` is given in place of a command line. It takes the line into `$1`, which no program inherits as it would
 * a variable, and gives `$1` back and closes the pipe before the line runs. The line then runs as `sh -c` runs one: with
 * the shell's own `$0`, no arguments, the standard input the shell was started with, its line numbers and its exit code.
 *
 * Two things a shell does differently, and neither can be given back from outside. A line that is one program alone the
 * shell would have become; here it stays and waits for it, so that a signal that ends the program is told as a shell
 * tells it, by an exit code over 128, and of a program that ends by itself when it is stopped not its own exit code is
 * told but that the shell was stopped. And of a line it cannot parse the shell says that it was evaluating it, on macOS
 * with exit code 1 for 2.
 */
const READ_LINE =
  'set -- "$(PATH=/bin:/usr/bin:$PATH; cat <&3)"; ' +
  `case $1 in *'${LINE_END}') eval "shift; exec 3<&-; \${1%'${LINE_END}'}";; ` +
  "*) echo 'circle: the command did not reach the shell whole, so it was not run' >&2; exit 126;; esac";

/** The arguments that start `/bin/sh` with a command line they do not show. Not for Windows, whose shell has no such way. */
export function privateCommand(command: string): PrivateStart {
  // As Node refuses a command line it would hand over as an argument; the shell would drop the character and run the rest
  if (command.includes('\0'))
    throw new TypeError('the command contains a NUL character');
  return { args: ['-c', READ_LINE], input: command + LINE_END };
}

/** Adds what stands on file descriptor 3 to `process.argv`, and leaves no trace of itself in `process.execArgv`. */
const READ_ARGUMENTS =
  'data:text/javascript,' +
  encodeURIComponent(
    "import { closeSync, readFileSync } from 'node:fs';" +
      "import { isMainThread } from 'node:worker_threads';" +
      // A worker thread of the script loads this too, and has its own process.argv
      'if (isMainThread) {' +
      "process.argv.push(...JSON.parse(readFileSync(3, 'utf8')));" +
      'closeSync(3);' +
      "process.execArgv.splice(process.execArgv.indexOf('--import'), 2);" +
      '}',
  );

/** The arguments that start Node with a script that finds `args` in its `process.argv`, and `ps` does not show. */
export function privateScript(
  target: string,
  args: readonly string[],
): PrivateStart {
  return {
    args: ['--import', READ_ARGUMENTS, target],
    input: JSON.stringify(args),
  };
}

/** Writes the input of a process started with a pipe as its file descriptor 3, and closes it. */
export function givePrivately(
  child: { stdio?: readonly (Readable | Writable | null | undefined)[] },
  input: string | undefined,
): void {
  const pipe = child.stdio?.[3] as Writable | null | undefined;
  if (input === undefined || !pipe) return;
  // A process that has ended, or never started, takes none of it: how it ended says so
  pipe.on('error', () => {});
  pipe.end(input);
}

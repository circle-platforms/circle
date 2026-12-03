// `npm test`: the whole suite, through tsx. On CI a failing run goes once more
// with only its failed tests (Node's --test-rerun-failures keeps which tests
// already passed), so a test must fail twice to fail the check. A test that
// passes only the second time is named in a warning and the job summary.
//
// On CI the run is also watched. Node's runner waits without a limit for the
// process of a test file to end, and prints what the files after it reported
// only once it has: a file whose process stays (a server left listening after
// a hook failed, a thread that blocks) holds the whole run with nothing
// printed, until the job's own limit (issue 632). No test may take longer than
// TEST_TIMEOUT_MS, so a run that has printed nothing for STALL_MS has no test
// running. The watch then ends the process of the first test file still
// running, which is the one the runner waits for, and names it in a warning
// and the job summary; the runner takes the file as failed, prints what it held
// back, and the run goes on to its rerun of failed tests. A test that gives
// itself more time than STALL_MS would be taken for such a file.
import {
  execFileSync,
  spawn,
  spawnSync,
  type StdioOptions,
} from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flakyTests, reportFlakyTests } from './flaky-tests.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const tsx = join(root, 'node_modules/tsx/dist/cli.mjs');
const metricsScript = new URL('./knowledge-test-metrics.mjs', import.meta.url)
  .href;

/** What a test may take on CI before node:test ends it. */
const TEST_TIMEOUT_MS = 240_000;
/** A run that has printed nothing for this long has no test running: none may take that long. */
export const STALL_MS = TEST_TIMEOUT_MS + 180_000;
/** A run that stalls more often than this is ended as a whole. */
const STALLS_BEFORE_ENDING = 3;

export interface ProcessRow {
  pid: number;
  ppid: number;
  command: string;
}

/** Every process of the machine, with its parent and its command line. */
export function processes(): ProcessRow[] {
  if (process.platform === 'win32') {
    const rows: unknown = JSON.parse(
      execFileSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
        ],
        {
          encoding: 'utf8',
          timeout: 120_000,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
        },
      ),
    );
    return (Array.isArray(rows) ? rows : [rows]).map((row) => ({
      pid: Number(row.ProcessId),
      ppid: Number(row.ParentProcessId),
      command: String(row.CommandLine ?? ''),
    }));
  }
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\n')
    .flatMap((line) => {
      const found = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      return found
        ? [
            {
              pid: Number(found[1]),
              ppid: Number(found[2]),
              command: found[3]!,
            },
          ]
        : [];
    });
}

const RUNS_TESTS = /\s--test(?:\s|$)/;
const TEST_FILE = /([^\s"']+\.test\.[cm]?[jt]s)["']?\s*$/;

/** The processes started under `root`, at any depth, a parent before what it started; `root` itself is not among them. */
export function processesUnder(rows: ProcessRow[], root: number): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows)
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const under: ProcessRow[] = [];
  const seen = new Set([root]);
  for (const queue = [root]; queue.length;) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      under.push(child);
      queue.push(child.pid);
    }
  }
  return under;
}

/**
 * The test files of the run started as `root` whose processes still run, in the order the runner takes them (it
 * sorts the files it is given). A runner is a process with `--test` on its command line: `root` itself, tsx's own
 * process, and the one tsx starts. Their other children with a test file as the last argument are the files; what a
 * test file started is not looked into, so a run that a test starts is no part of this one. The first of the files is
 * the one the runner waits for.
 */
export function runningTestFiles(
  rows: ProcessRow[],
  root: number,
): { pid: number; file: string }[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows)
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const files: { pid: number; file: string }[] = [];
  const seen = new Set([root]);
  for (const runners = [root]; runners.length;) {
    for (const child of children.get(runners.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (RUNS_TESTS.test(child.command)) {
        runners.push(child.pid);
        continue;
      }
      const file = TEST_FILE.exec(child.command)?.[1];
      if (file) files.push({ pid: child.pid, file });
    }
  }
  return files.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/**
 * What the watch does about a stall: it ends the file the runner waits for, or the whole run when no test file runs
 * or the run keeps stalling.
 */
export function afterStall(
  files: { pid: number; file: string }[],
  stalls: number,
): { file: { pid: number; file: string } } | { run: true } {
  const first = files[0];
  return first && stalls <= STALLS_BEFORE_ENDING
    ? { file: first }
    : { run: true };
}

/** Ends a process, with what it started on Windows. One that is gone already is no error. */
function endProcess(pid: number): void {
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* It ended by itself in the meantime. */
  }
}

// Workflow command data must escape %, CR and LF.
const escape = (text: string) =>
  text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

interface Watch {
  stallMs: number;
  pollMs: number;
  now: () => number;
  list: () => ProcessRow[];
  end: (pid: number) => void;
  /** Given what the run prints, as it prints it. */
  printed?: (text: string) => void;
}

/**
 * One attempt of the suite on CI, watched as the head of this file says. Resolves the status the run ended with.
 */
function watchedRun(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: StdioOptions },
  watch: Watch,
  log: (line: string) => void,
  summaryFile: string | undefined,
): Promise<number> {
  return new Promise((done) => {
    const shown = options.stdio === 'inherit';
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [shown ? 'inherit' : 'ignore', 'pipe', 'pipe'],
    });
    let last = watch.now();
    let stalls = 0;
    const printed = (to: NodeJS.WriteStream) => (chunk: Buffer) => {
      last = watch.now();
      if (shown) to.write(chunk);
      watch.printed?.(chunk.toString());
    };
    child.stdout!.on('data', printed(process.stdout));
    child.stderr!.on('data', printed(process.stderr));
    // The run prints which tests an interruption cut off, through this process: it stays until the run has ended
    const interrupted = (signal: NodeJS.Signals) => {
      if (process.platform !== 'win32') child.kill(signal);
    };
    process.on('SIGINT', interrupted);
    process.on('SIGTERM', interrupted);
    const timer = setInterval(() => {
      if (watch.now() - last < watch.stallMs) return;
      last = watch.now();
      stalls++;
      const seconds = Math.round(watch.stallMs / 1000);
      let rows: ProcessRow[] = [];
      try {
        rows = watch.list();
      } catch (error) {
        log(
          `# the processes could not be listed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const files = runningTestFiles(rows, child.pid!);
      const action = afterStall(files, stalls);
      if ('run' in action) {
        log(
          `# nothing printed for ${seconds} s, ${files.length ? `for the ${stalls}th time` : 'and no test file is running'}: ending the run`,
        );
        // What the run started first, so that nothing of it is left behind
        for (const row of processesUnder(rows, child.pid!).reverse())
          watch.end(row.pid);
        watch.end(child.pid!);
        return;
      }
      const { file, pid } = action.file;
      log(
        `::warning title=test file did not end::${escape(`${file} still ran after ${seconds} s without a word from the run, longer than a test may take; its process was ended`)}`,
      );
      log(
        `# nothing printed for ${seconds} s: ${file} had not ended; ending its process (${pid})`,
      );
      if (summaryFile)
        try {
          appendFileSync(
            summaryFile,
            `### Test file that did not end\n\n\`${file}\` still ran when the suite had printed nothing for ${seconds} s, longer than a test may take. Its process was ended, and the run went on with the file counted as failed.\n\n`,
          );
        } catch {
          /* The log has said it. */
        }
      watch.end(pid);
    }, watch.pollMs);
    const settle = (status: number) => {
      clearInterval(timer);
      process.removeListener('SIGINT', interrupted);
      process.removeListener('SIGTERM', interrupted);
      done(status);
    };
    child.on('error', (error) => {
      log(`# the suite could not be started: ${error.message}`);
      settle(1);
    });
    child.on('close', (code) => settle(code ?? 1));
  });
}

export async function runTests({
  files,
  ci,
  extra = [],
  cwd = root,
  env = process.env,
  stdio = 'inherit',
  log = console.log,
  summaryFile = process.env.GITHUB_STEP_SUMMARY,
  watch = {},
}: {
  files: string[];
  ci: boolean;
  extra?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
  log?: (line: string) => void;
  summaryFile?: string;
  /** How a run on CI is watched; the tests of this file give it a clock of their own. */
  watch?: Partial<Watch>;
}): Promise<number> {
  const state = ci
    ? join(mkdtempSync(join(tmpdir(), 'circle-test-rerun-')), 'state.json')
    : undefined;
  const ownMetricsDir = !env.CIRCLE_KNOWLEDGE_TEST_METRICS
    ? mkdtempSync(join(tmpdir(), 'circle-knowledge-metrics-'))
    : undefined;
  let status = 1;
  try {
    for (let attempt = 1; attempt <= (ci ? 2 : 1); attempt++) {
      if (attempt > 1)
        log('# the suite failed; running only its failed tests again');
      const args = [
        '--import',
        metricsScript,
        tsx,
        '--test',
        ...(ci ? [`--test-timeout=${TEST_TIMEOUT_MS}`] : []),
        ...(state ? [`--test-rerun-failures=${state}`] : []),
        ...extra,
        ...files,
      ];
      const options = {
        cwd,
        env: {
          ...env,
          CIRCLE_KNOWLEDGE_TEST_METRICS:
            env.CIRCLE_KNOWLEDGE_TEST_METRICS ?? ownMetricsDir,
          CIRCLE_KNOWLEDGE_TEST_STRICT_CLEANUP:
            env.CIRCLE_KNOWLEDGE_TEST_STRICT_CLEANUP ?? '1',
        },
        stdio,
      };
      status = ci
        ? await watchedRun(
            args,
            options,
            {
              stallMs: STALL_MS,
              pollMs: 15_000,
              now: Date.now,
              list: processes,
              end: endProcess,
              ...watch,
            },
            log,
            summaryFile,
          )
        : (spawnSync(process.execPath, args, options).status ?? 1);
      if (status === 0) {
        if (attempt > 1 && state) {
          log('# passed only when the failed tests ran again: they are flaky');
          reportFlakyTests(flakyTests(state), { log, summaryFile });
        }
        break;
      }
    }
  } finally {
    if (state) rmSync(join(state, '..'), { recursive: true, force: true });
    if (ownMetricsDir) rmSync(ownMetricsDir, { recursive: true, force: true });
  }
  return status;
}

if (resolve(process.argv[1] ?? '') === import.meta.filename)
  process.exitCode = await runTests({
    files: [
      'tests/*.test.ts',
      'apps/desktop/test/upgrade-notice.test.ts',
      'apps/workbench/test/update-actions.test.ts',
    ],
    ci: Boolean(process.env.CI && process.env.CI !== 'false'),
    extra: process.argv.slice(2),
  });

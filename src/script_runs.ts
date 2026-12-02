import { watch } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import stripAnsi from 'strip-ansi';
import {
  commandAnswer,
  jobLine,
  outputTail,
  type Job,
  type JobOwner,
  type JobRegistry,
} from './jobs.js';
import type { ProcessConfinement } from './confinement.js';
import {
  LocalSkillsError,
  prepareRun,
  prepareScriptCommand,
  runTool,
  type PreparedScriptCommand,
  type RunToolOptions,
} from './local_skills.js';
import { redactSecrets } from './secrets.js';

export interface ScriptRunOptions {
  jobs?: JobRegistry;
  owner: JobOwner;
  signal: AbortSignal;
  cwd: string;
  timeout?: number;
  background?: boolean;
  /** Where the bot of a member runs; the job registry's own is used when it is not given. */
  confinement?: ProcessConfinement;
}

function unstartedError(
  script: PreparedScriptCommand,
  output: string,
  exitCode: number | null | undefined,
  secrets: Record<string, string>,
): LocalSkillsError {
  const detail = redactSecrets(stripAnsi(output), secrets).trim().slice(0, 240);
  return new LocalSkillsError(
    `脚本没有启动：Node 运行时未执行脚本入口（Node: ${script.nodeExecutable}，退出码: ${exitCode ?? 'none'}）` +
      (detail ? `：${detail}` : ''),
    '确认 Circle 自带的 node 可执行文件正常后再试',
  );
}

async function requireBackgroundStart(
  script: PreparedScriptCommand,
  jobs: JobRegistry,
  job: Job,
  signal: AbortSignal,
  timeout: number,
  secrets: Record<string, string>,
): Promise<void> {
  let watcher: ReturnType<typeof watch> | undefined;
  let looking: NodeJS.Timeout | undefined;
  const consumed = new Promise<'consumed'>((resolve) => {
    const check = () => {
      void lstat(script.specPath)
        .catch(() => null)
        .then((info) => {
          if (info === null) resolve('consumed');
        });
    };
    try {
      watcher = watch(dirname(script.specPath), check);
      watcher.on('error', check);
    } catch {
      // The entry takes the spec's folder away as it starts. A script that has started before this point leaves no
      // folder to watch, which the check below sees; where a folder that is there cannot be watched, it is looked
      // at again instead.
      looking = setInterval(check, 100);
    }
    check();
  });
  try {
    const outcome = await Promise.race([
      consumed,
      jobs.wait([job.id], timeout, signal),
    ]);
    if (outcome === 'consumed') return;
    const current = outcome[0]!;
    if ((await lstat(script.specPath).catch(() => null)) === null) return;
    if (current.status === 'running')
      await jobs.stop(job.id, 'script entry was not started');
    throw unstartedError(
      script,
      outputTail(current.outputPath, 4096, 40),
      current.exitCode,
      secrets,
    );
  } finally {
    watcher?.close();
    clearInterval(looking);
    await script.cleanup();
  }
}

export async function runScript(
  run: RunToolOptions,
  options: ScriptRunOptions,
): Promise<string> {
  const { jobs, owner, signal, timeout, background } = options;
  const confinement = options.confinement ?? jobs?.sandbox.confinement;
  if (
    timeout !== undefined &&
    (!Number.isFinite(timeout) || timeout < 0 || timeout > 600)
  )
    throw new Error('timeout is in seconds, at most 600');
  if (jobs) {
    const prepared = await prepareRun(run);
    const script = await prepareScriptCommand(
      prepared,
      undefined,
      confinement && join(confinement.scope.scratch, 'tmp'),
    );
    try {
      if (background) {
        signal.throwIfAborted();
        const job = await jobs.startShell(
          script.command,
          owner,
          timeout,
          signal,
          prepared.env,
        );
        await requireBackgroundStart(
          script,
          jobs,
          job,
          signal,
          timeout || 120,
          run.secrets ?? {},
        );
        return `In background: ${jobLine(job)}. A notice will arrive when it ends; do not poll or sleep.`;
      }
      const result = await jobs.execute(
        script.command,
        owner,
        signal,
        timeout || undefined,
        undefined,
        prepared.env,
      );
      if (result.job) {
        await requireBackgroundStart(
          script,
          jobs,
          result.job,
          signal,
          timeout || 120,
          run.secrets ?? {},
        );
        return result.output;
      }
      const unstarted =
        (await lstat(script.specPath).catch(() => null)) !== null;
      await script.cleanup();
      const naturalExit =
        !result.execution ||
        (result.execution.status !== 'stopped' &&
          result.execution.reason !== 'timeout');
      if (unstarted && naturalExit)
        throw unstartedError(
          script,
          result.output,
          result.exit_code,
          run.secrets ?? {},
        );
      return commandAnswer(result.output, result.exit_code);
    } catch (error) {
      await script.cleanup();
      throw error;
    }
  }
  if (background) throw new Error('background runs are not available here');
  const result = await runTool({
    ...run,
    cwd: options.cwd,
    signal,
    timeoutMs: (timeout || 120) * 1000,
    ...(confinement ? { confinement } : {}),
  });
  return commandAnswer(
    [
      result.stdout,
      result.stderr ? `${result.stdout ? '\n' : ''}${result.stderr}` : '',
      result.timed_out
        ? `\nThe script was ended after ${timeout || 120} seconds.`
        : '',
      result.truncated && !result.timed_out ? '\nOutput was cut.' : '',
    ].join(''),
    result.exit_code,
    result.timed_out,
  );
}

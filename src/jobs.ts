import {
  spawn,
  type ChildProcess,
  type StdioOptions,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  closeSync,
  statSync,
  readFileSync,
  readSync,
  writeFileSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import {
  identityEnvironment,
  shellEnvironment,
  type Sandbox,
} from './sandbox.js';
import { shellProgram } from './confinement.js';
import { givePrivately, privateCommand } from './private_arguments.js';
import {
  workflowCommandPreview,
  workflowOutputPreview,
  type WorkflowCommandActivity,
} from './workflow_command.js';
import { decodeOutput } from './output_encoding.js';
import {
  KEY_FOLDER,
  OUTPUT_FOLDER,
  SCRATCH_FOLDER,
  closeRun,
  openRun,
  outputFile,
  removeEndedRuns,
} from './job_output.js';
import type { Message } from './types.js';
import { displayed } from './ink/string_width.js';
import {
  SECRET_BOUNDARY_LOOKAHEAD,
  identityShown,
  secretByteLookaheadOf,
  secretLookahead,
  shownPart,
  wholeUpTo,
  withSecretLookahead,
  type Redacted,
  type ScreenRows,
} from './secrets.js';
import { Watch, pollWatch, stopWatch } from './watch.js';
import type {
  CommandExecution,
  CommandOrigin,
  CommandProcessHandle,
  CommandProcessOptions,
  CommandPtyGroupProcessHandle,
  CommandDescendantCoverage,
} from './command_process.js';
import { commandExecutionReceipt } from './command_process.js';
import { escapeReminder } from './reminder_tag.js';
import {
  loadChildrenApi,
  loadedChildrenApi,
  WindowsCommandTree,
} from './windows_stranded.js';
import { taskkillTree } from './process_group.js';
import { COMMAND_NOT_RUN, requireFolder } from './workspace_folder.js';
// What a program can write besides text and line ends. A text without any reads as it is.
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;
export function plainJobOutput(text: string): string {
  if (!CONTROL.test(text)) return text;
  return text
    .split('\n')
    .map((line) => (CONTROL.test(line) ? plainLine(line) : line))
    .join('\n');
}
function plainLine(line: string): string {
  // A progress bar goes back with `\r`, or with a jump to the first column.
  return displayed(
    line
      .replace(/\x1b\[1?G/g, '\r')
      .replace(/\r+$/, '')
      .split('\r')
      .at(-1) ?? '',
  )
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replaceAll('\t', '    ');
}

export interface JobOwner {
  sessionId: string;
  parent?: string;
  startedBy?: 'model' | 'user';
  origin?: CommandOrigin;
}
export interface Job extends JobOwner {
  id: string;
  kind: 'shell' | 'adopted' | 'agent' | 'watch' | 'call';
  title: string;
  report?: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  reason: string;
  started: number;
  ended?: number;
  exitCode?: number;
  outputPath: string;
  virtualPath: string;
  detail?: string;
  command?: string;
  source?: string;
  execution?: CommandExecution;
  agent?: string;
  pending?: number;
  workflow?: {
    line?: string;
    lineZh?: string;
    run: string;
    name: string;
    result?: string;
    /** Once the run has ended: how many of its agents handed back a result, and how many ended without one. */
    agents?: { returned: number; without: number };
  };
}
export function jobReachable(owner: JobOwner, job: Job): boolean {
  if (owner.parent)
    return job.id === owner.parent || job.agent === owner.parent;
  return job.sessionId === owner.sessionId;
}

interface Entry {
  execution?: CommandExecution;
  ready?: Promise<void>;
  failure?: Promise<never>;
  fail?: (error: unknown) => void;
  process?: CommandProcessHandle;
  processSettled?: Promise<void>;
  unsubscribeCoverage?: () => void;
  reserved?: boolean;
  transportFailed?: boolean;
  watch?: Watch;
  job?: Job;
  owner: JobOwner;
  command: string;
  started: number;
  path: string;
  stderrPath?: string;
  separateStderr?: boolean;
  child?: ChildProcess;
  pid?: number;
  shellExited?: boolean;
  shellEnded?: number;
  tree?: CommandTree;
  leftoverStop?: Promise<void>;
  exitCode?: number;
  deadline?: number;
  reason?: string;
  stopPromise?: Promise<void>;
  controller: AbortController;
  settled: Promise<void>;
  settle: () => void;
  finished: boolean;
  interrupt?: () => void;
  report?: string;
  releaseSlot?: () => void;
}
export interface CommandTree {
  record(ended: number): boolean;
  end(ended: number): Promise<unknown>;
  dispose(): void;
}
export interface JobProcessOptions extends CommandProcessOptions {
  commandTree?: (shell: {
    pid: number;
    started: number;
  }) => CommandTree | undefined;
  /** Environment variables added to every command started for a workflow run. */
  workflowEnv?: (
    workflowExecutionId: string,
  ) => Record<string, string | undefined> | undefined;
}
const windowsTree = (shell: {
  pid: number;
  started: number;
}): CommandTree | undefined => {
  const api = loadedChildrenApi();
  return api ? new WindowsCommandTree(api, shell) : undefined;
};
export interface ExecuteResult {
  output: string;
  stderr?: string;
  exit_code?: number;
  timedOut?: boolean;
  job?: Job;
  how?: string;
  execution?: CommandExecution;
}

/** A command's call answers with this much of its output. */
const RESULT_BYTES = 80_000;
/** The first `limit` bytes of a file as text. It ends before a saved secret that `shown` would hide and the limit would cut. */
function readHead(
  path: string,
  limit: number,
  shown: (text: string) => string,
): string {
  try {
    const fd = openSync(path, 'r');
    try {
      const size = statSync(path).size;
      const extra = secretByteLookaheadOf(shown);
      const maxRead =
        extra === undefined
          ? size
          : extra === 0
            ? limit
            : Math.min(
                size,
                limit + Math.max(SECRET_BOUNDARY_LOOKAHEAD, extra),
              );
      const data = Buffer.alloc(Math.min(size, maxRead));
      const read = readSync(fd, data, 0, data.length, 0);
      const cutEnd = size > read;
      const text = decodeOutput(data.subarray(0, read), { cutEnd });
      if (read <= limit) return text;
      const head = decodeOutput(data.subarray(0, limit), { cutEnd: true });
      // What comes after it can change how a Windows code page is read: then it is decoded by itself
      const whole = text.startsWith(head)
        ? text
        : head +
          decodeOutput(data.subarray(limit, read), { cutStart: true, cutEnd });
      return head.slice(0, wholeUpTo(whole, head.length, shown));
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}
export function elapsed(job: Job): string {
  const seconds = Math.floor(((job.ended ?? Date.now()) - job.started) / 1000);
  return seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
      : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}
export function outputTail(
  path: string,
  maxBytes = 32_768,
  lines = 20,
): string {
  const fd = openSync(path, 'r');
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const count = readSync(fd, buffer, 0, buffer.length, start);
    // A tail may start in the middle of a character or a line.
    // Read as plain text before counting lines. A Windows console paints its screen into
    // the file, and its last paint is rows of erase codes that would fill the whole tail.
    const text = plainJobOutput(
      decodeOutput(buffer.subarray(0, count), { cutStart: start > 0 }),
    ).trimEnd();
    const firstNewline = text.indexOf('\n');
    return (
      start > 0 && firstNewline >= 0 ? text.slice(firstNewline + 1) : text
    )
      .split('\n')
      .slice(-lines)
      .join('\n');
  } finally {
    closeSync(fd);
  }
}
/**
 * The last `keep` bytes of a text, as `shown` gives them. The text is read with a saved
 * secret's length more before them, so that one that reaches over the place is found whole.
 */
export function shownEnd(
  text: string,
  keep: number,
  shown: (text: string) => string,
): string {
  const bytes = Buffer.from(text);
  let start =
    bytes.length > keep ? bytes.subarray(0, -keep).toString().length : 0;
  // It begins with a whole line, as `outputTail` does; within one long line, with a whole character
  if (start && text[start - 1] !== '\n') {
    const next = text.indexOf('\n', start) + 1;
    if (next && next < text.length) start = next;
    else if (/[\uDC00-\uDFFF]/.test(text[start] ?? '')) start--;
  }
  return shownPart(text, start, text.length, shown);
}
export function jobLine(job: Job): string {
  return `${job.id} · ${job.kind} · ${job.status}${job.exitCode !== undefined ? `, exit ${job.exitCode}` : ''}${job.reason && job.reason !== 'exit' ? ` (${job.reason})` : ''} · ${elapsed(job)} · ${job.title} · output ${job.virtualPath}`;
}
export function outcomeWords(job: Job): string {
  if (job.status === 'done') return 'done';
  if (job.status === 'failed')
    return job.reason && job.reason !== 'exit'
      ? `failed · ${job.reason}`
      : job.exitCode !== undefined
        ? `failed · exit ${job.exitCode}`
        : 'failed';
  return job.status || 'ended';
}
export function noticeLine(job: Job): string {
  const title = plainJobOutput(job.title)
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
  const chars = Array.from(title);
  const line = `◆ ${job.id} ${outcomeWords(job)} · ${chars.length > 60 ? chars.slice(0, 59).join('') + '…' : title} · ${elapsed(job)}`;
  const { returned = 0, without = 0 } = job.workflow?.agents ?? {};
  return without
    ? `${line} · ${without} of ${returned + without} agents without a result`
    : line;
}
function mayWake(job: Job): boolean {
  return job.status !== 'stopped' && job.startedBy !== 'user' && !job.parent;
}
export class CommandFailure extends Error {}
export function commandAnswer(
  output: string,
  exitCode: number | null | undefined,
  timedOut = false,
): string {
  const text = `${output}\nExit code: ${exitCode ?? 'none'}`;
  if (timedOut || exitCode !== 0) throw new CommandFailure(text);
  return text;
}
const RESULT_NOTICE_BYTES = 32_768;
export const REPORT_NOTICE_CHARS = 8_192;
const AGENT_TAIL_BYTES = 4_096;
/** What the model's notice starts with: the job's line and, when agents of a workflow's run gave no result, how many. */
function agentJobLine(job: Job): string {
  return job.kind === 'agent' && job.agent && !job.workflow
    ? `${jobLine(job)} · agent ${job.agent}`
    : jobLine(job);
}
function noticeHead(job: Job): string {
  const { returned, without } = job.workflow?.agents ?? {};
  return without
    ? `${agentJobLine(job)}\nSubagents: ${returned} handed back a result, ${without} ended without one. /workflow_runs/${job.workflow!.run}/run.json has each one's state and error.`
    : agentJobLine(job);
}
/** `mask`: what the model may read of an output (saved secrets only; raw text stays verbatim). */
export function jobNotice(
  job: Job,
  mask: (text: string) => string = identityShown,
): string {
  if (job.workflow?.result && job.status === 'done')
    try {
      const size = statSync(job.workflow.result).size;
      const result = readHead(job.workflow.result, RESULT_NOTICE_BYTES, mask);
      return `${noticeHead(job)}\nResult:\n${mask(result) || '(empty)'}${
        size > RESULT_NOTICE_BYTES
          ? `\n… the whole result is in /workflow_runs/${job.workflow.run}/result.txt`
          : ''
      }`;
    } catch {
      /* Its output says how it ended. */
    }
  if (job.kind === 'agent' && job.report !== undefined) {
    const report = job.report.trimEnd();
    const chars = Array.from(report);
    return `${agentJobLine(job)}\nReport:\n${
      chars.length > REPORT_NOTICE_CHARS
        ? chars.slice(0, REPORT_NOTICE_CHARS).join('') +
          `\n… the report goes on; the whole of it ends ${job.virtualPath}`
        : report || '(empty)'
    }`;
  }
  let output = 'Output is unavailable.';
  try {
    const tail =
      job.kind === 'watch'
        ? 4096
        : job.kind === 'agent'
          ? AGENT_TAIL_BYTES
          : 32768;
    output =
      (job.kind === 'call'
        ? mask(plainJobOutput(readFileSync(job.outputPath, 'utf8')).trimEnd())
        : shownEnd(
            outputTail(
              job.outputPath,
              (() => {
                const extra = secretByteLookaheadOf(mask);
                if (extra === undefined) return statSync(job.outputPath).size;
                return tail + Math.max(SECRET_BOUNDARY_LOOKAHEAD, extra);
              })(),
            ),
            tail,
            mask,
          )) || '(empty)';
  } catch {
    /* Preserve the notice even if an external process removed its output. */
  }
  return `${noticeHead(job)}\n${job.kind === 'call' ? 'Result' : 'Last output'}:\n${output}`;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function groupAlive(entry: Entry): boolean {
  return Boolean(
    entry.pid &&
    (process.platform === 'win32' ? !entry.shellExited : alive(-entry.pid)),
  );
}
async function kill(entry: Entry, force: boolean): Promise<void> {
  if (!entry.pid) return;
  if (process.platform === 'win32') {
    // Not once the shell has ended: its PID may be another program's by then, and what it left
    // running is ended by the walk of its tree instead
    if (entry.child) await taskkillTree(entry.child);
  } else {
    try {
      process.kill(-entry.pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      /* Already gone. */
    }
  }
}

export class JobRegistry {
  redact: (
    text: string,
    sessionId: string,
    /** Words of the person that go with the text and are not in the conversation yet. */
    own?: readonly string[],
    screen?: ScreenRows,
    redacted?: (one: Redacted) => void,
    secretNames?: readonly string[],
  ) => string = identityShown;
  private entries = new Set<Entry>();
  private jobs = new Map<string, Entry>();
  private executions = new Map<string, Entry>();
  private reading?: {
    entry: Entry;
    at: number;
    size: number;
    mtime: number;
    view: WorkflowCommandActivity;
  };
  private notices = new Map<string, Job[]>();
  private leftovers = new Set<Entry>();
  private changes = new EventEmitter();
  private next = 1;
  private endSequence = 0;
  private ended: { sequence: number; job: Job }[] = [];
  private run = 0;
  private closed = false;
  private activeSlots = 0;
  private slotWaiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private monitor: NodeJS.Timeout;
  readonly folder: string;
  /**
   * Where this run's commands put output the model reads back. The desktop's file tools read
   * Circle's own data folder but not /tmp; the folder is made when the model is told of it.
   */
  readonly scratchFolder: string;
  /** Where this run's commands may name a certificate or key. */
  private readonly keyFolder: string;
  readonly runName = `${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  constructor(
    readonly sandbox: Sandbox,
    private notify: (
      event: 'job_started' | 'job_updated' | 'job_ended',
      job: Job,
    ) => void = () => {},
    readonly maxRunning = 16,
    readonly outputLimit = Infinity,
    private readonly processOptions: JobProcessOptions = {},
  ) {
    if (!Number.isSafeInteger(maxRunning) || maxRunning < 1)
      throw new Error('maxRunning must be a positive integer');
    if (process.platform === 'win32' && !processOptions.commandTree) {
      this.processOptions = { ...processOptions, commandTree: windowsTree };
      void loadChildrenApi().catch(() => {});
    }
    if (!sandbox.offloadRoot)
      throw new Error('background jobs need a data folder');
    const root = join(sandbox.offloadRoot, OUTPUT_FOLDER);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    removeEndedRuns(sandbox.offloadRoot);
    openRun(this.runName, () => this.neededOutput());
    this.folder = join(root, this.runName);
    this.scratchFolder = join(
      sandbox.offloadRoot,
      SCRATCH_FOLDER,
      this.runName,
    );
    this.keyFolder = join(sandbox.offloadRoot, KEY_FOLDER, this.runName);
    mkdirSync(this.folder, { mode: 0o700 });
    this.monitor = setInterval(() => this.tick(), 100);
    this.monitor.unref();
  }
  /** The folder for certificates and keys, made empty when it is first asked for. */
  keys(): string | undefined {
    if (this.closed) return undefined;
    try {
      mkdirSync(this.keyFolder, { recursive: true, mode: 0o700 });
      return this.keyFolder;
    } catch {
      return undefined;
    }
  }
  private tick(): void {
    for (const entry of this.entries) {
      if (entry.finished) continue;
      if (!entry.stopPromise) {
        try {
          statSync(entry.path);
        } catch {
          void this.stopEntry(entry, 'output unavailable');
          continue;
        }
        if (entry.deadline && Date.now() >= entry.deadline)
          void this.stopEntry(entry, 'timeout');
        // A custom transport owns its output closure and descendant observation.
        // PID disappearance cannot prove that its final log has flushed.
        else if (!entry.ready && entry.shellExited && !groupAlive(entry))
          this.finish(entry);
      }
    }
  }
  private releaseSlot(): void {
    const next = this.slotWaiters.shift();
    if (next) {
      next.resolve();
      return;
    }
    if (this.activeSlots > 0) this.activeSlots--;
  }
  /**
   * Acquires one non-agent concurrency slot. When `maxRunning` slots are busy, waits FIFO
   * until a slot frees up instead of rejecting or dropping jobs.
   */
  private acquireSlot(signal?: AbortSignal): Promise<() => void> {
    if (this.closed)
      return Promise.reject(new Error('background jobs are closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.releaseSlot();
    };
    if (this.activeSlots < this.maxRunning) {
      this.activeSlots++;
      return Promise.resolve(release);
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.slotWaiters.indexOf(waiter);
        if (index >= 0) this.slotWaiters.splice(index, 1);
        reject(signal!.reason);
      };
      const waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          if (this.closed) {
            this.releaseSlot();
            reject(new Error('background jobs are closed'));
            return;
          }
          if (signal?.aborted) {
            this.releaseSlot();
            reject(signal.reason);
            return;
          }
          resolve(release);
        },
        reject: (error: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      this.slotWaiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  private assertOpen(): void {
    if (this.closed) throw new Error('background jobs are closed');
  }
  /** The output of what still runs, whose files are watched, and of what is still to be told. */
  private neededOutput(): Set<string> {
    return new Set(
      [
        ...[...this.entries, ...this.leftovers].flatMap((entry) =>
          entry.stderrPath ? [entry.path, entry.stderrPath] : [entry.path],
        ),
        ...[...this.notices.values()].flat().map((job) => job.outputPath),
      ].map((path) => basename(path)),
    );
  }
  private entry(
    command: string,
    owner: JobOwner,
    separateStderr = false,
  ): Entry {
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const path = outputFile(this.folder, ++this.run, owner.sessionId);
    writeFileSync(path, '', { mode: 0o600 });
    const stderrPath = separateStderr
      ? path.replace(/\.log$/, '.stderr.log')
      : undefined;
    if (stderrPath) writeFileSync(stderrPath, '', { mode: 0o600 });
    const entry: Entry = {
      command,
      started: Date.now(),
      owner: structuredClone(owner),
      path,
      ...(stderrPath ? { stderrPath, separateStderr: true } : {}),
      controller: new AbortController(),
      settled,
      settle,
      finished: false,
    };
    this.entries.add(entry);
    return entry;
  }
  private publish(
    entry: Entry,
    kind: Job['kind'],
    detail?: string,
    agent?: string,
  ): Job {
    if (entry.job) return entry.job;
    const id = `j${this.next++}`;
    // Do not rename an open output file: Windows and child-inherited file handles
    // must keep writing to the exact same inode after foreground promotion.
    const origin = entry.owner.origin;
    // Shown, stored and told to the model: never the expanded command, which holds the
    // values of the secrets it names.
    const command =
      origin?.displayCommand ??
      (entry.ready
        ? undefined
        : this.redact(
            entry.command,
            entry.owner.sessionId,
            undefined,
            undefined,
            undefined,
            origin?.secretNames,
          ));
    const job: Job = {
      ...entry.owner,
      id,
      kind,
      title: (origin?.description?.trim() || command || 'command').replace(
        /\s+/g,
        ' ',
      ),
      ...(command ? { command } : {}),
      status: 'running',
      reason: '',
      started: entry.started,
      outputPath: entry.path,
      virtualPath: `/background_jobs/${this.runName}/${entry.path.split(/[\\/]/).at(-1)}`,
      ...(detail ? { detail } : {}),
      ...(agent ? { agent } : {}),
    };
    entry.job = job;
    if (entry.execution) {
      entry.execution.jobId = id;
      entry.execution.status =
        entry.ready && !entry.process ? 'starting' : 'background';
      job.execution = structuredClone(entry.execution);
      this.executionChanged(entry);
    }
    this.jobs.set(id, entry);
    this.emit('job_started', job);
    return job;
  }
  /** What a command printed first, as its call answers with it: raw device/host output without secret masking. */
  private head(entry: Entry): string {
    return readHead(entry.path, RESULT_BYTES, identityShown);
  }
  /** Saved secrets only: raw model-facing job output is not heuristically masked. */
  private masked(
    text: string,
    sessionId: string,
    secretNames?: readonly string[],
  ): string {
    return this.redact(
      text,
      sessionId,
      undefined,
      undefined,
      undefined,
      secretNames,
    );
  }
  /** The last line of what a job says is what its row shows. */
  private said(job: Job, text: string): void {
    job.detail = this.masked(text, job.sessionId, job.origin?.secretNames)
      .split('\n')
      .at(-1);
    this.emit('job_updated', job);
  }
  private emit(
    event: 'job_started' | 'job_updated' | 'job_ended',
    job: Job,
  ): void {
    this.changes.emit('change');
    try {
      this.notify(event, structuredClone(job));
    } catch {
      /* UI must not own process lifetime. */
    }
  }
  private executionChanged(entry: Entry): void {
    if (!entry.execution) return;
    if (entry.job) entry.job.execution = structuredClone(entry.execution);
    try {
      this.processOptions.onExecution?.(structuredClone(entry.execution));
    } catch {
      /* Observers cannot start, stop, or invalidate a process. */
    }
    if (this.executions.size > 1000)
      for (const [id, previous] of this.executions) {
        if (previous.finished) this.executions.delete(id);
        if (this.executions.size <= 1000) break;
      }
  }
  execution(executionId: string): CommandExecution | undefined {
    const execution = this.executions.get(executionId)?.execution;
    return execution ? structuredClone(execution) : undefined;
  }
  executionFor(
    executionSessionId: string,
    toolCallId: string,
  ): CommandExecution | undefined {
    const matches = [...this.executions.values()].filter(
      (entry) =>
        entry.execution?.executionSessionId === executionSessionId &&
        entry.execution.toolCallId === toolCallId,
    );
    return matches.length === 1
      ? structuredClone(matches[0]!.execution!)
      : undefined;
  }
  /** Only the focused workflow command reads its own private log. No transcript or event carries this tail. */
  commandActivity(
    sessionId: string,
    callId: string,
    mask: (text: string) => string,
  ): WorkflowCommandActivity | undefined {
    const prior = this.reading;
    const execution = this.executionFor(sessionId, callId);
    if (
      !execution ||
      execution.ownerSessionId !== sessionId ||
      execution.status !== 'running'
    )
      return;
    const entry = this.executions.get(execution.executionId);
    if (!entry || entry.finished) return;
    const now = Date.now();
    if (prior?.entry === entry && now >= prior.at && now - prior.at < 250)
      return prior.view;
    try {
      const fd = openSync(
        entry.path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) return;
        const { size, mtimeMs: mtime } = stat;
        if (
          prior?.entry === entry &&
          prior.size === size &&
          prior.mtime === mtime &&
          prior.view.pid === execution.pid
        ) {
          prior.at = now;
          return prior.view;
        }
        const view: WorkflowCommandActivity = {
          bytes: size,
          ...(execution.pid !== undefined ? { pid: execution.pid } : {}),
          ...(execution.displayCommand
            ? {
                line: workflowCommandPreview(
                  mask(execution.displayCommand),
                  mask,
                ),
              }
            : {}),
        };
        if (size > 0) {
          // Do not expose either edge of a split credential. Only complete lines
          // can be passed to the session's redactor and then to the renderer.
          const buffer = Buffer.alloc(Math.min(size, 16384));
          const start = size - buffer.length;
          const read = readSync(fd, buffer, 0, buffer.length, start);
          const text = decodeOutput(buffer.subarray(0, read), {
            cutStart: start > 0,
          });
          const end = text.lastIndexOf('\n');
          const first = start > 0 ? text.indexOf('\n') + 1 : 0;
          if ((start === 0 || first > 0) && end > first) {
            const safe = workflowOutputPreview(
              mask(plainJobOutput(text.slice(first, end))),
            );
            view.output = safe.trimEnd();
          }
        }
        this.reading = { entry, at: now, size, mtime, view };
        return view;
      } finally {
        closeSync(fd);
      }
    } catch {
      return;
    }
  }
  executionForUserShell(
    executionSessionId: string,
    userShellId: string,
  ): CommandExecution | undefined {
    const matches = [...this.executions.values()].filter(
      (entry) =>
        entry.execution?.executionSessionId === executionSessionId &&
        entry.execution.userShellId === userShellId &&
        entry.execution.toolCallId === undefined,
    );
    return matches.length === 1
      ? structuredClone(matches[0]!.execution!)
      : undefined;
  }
  async stopExecution(
    executionSessionId: string,
    executionId: string,
    reason = 'user',
  ): Promise<CommandExecution> {
    const entry = this.executions.get(executionId);
    if (entry?.execution?.executionSessionId !== executionSessionId)
      throw new Error('there is no command execution in this session');
    await this.stopEntry(entry, reason);
    return structuredClone(entry.execution);
  }
  private transportDiagnostic(entry: Entry, error: unknown): unknown {
    try {
      writeFileSync(
        entry.path,
        this.redact(
          error instanceof Error ? error.message : String(error),
          entry.execution!.executionSessionId,
          undefined,
          undefined,
          undefined,
          entry.owner.origin?.secretNames,
        ),
        { flag: 'a' },
      );
      return error;
    } catch (loggingError) {
      return new AggregateError(
        [error, loggingError],
        'command transport failed; diagnostic output unavailable',
      );
    }
  }
  private finish(entry: Entry): void {
    if (entry.finished) return;
    entry.finished = true;
    if (this.reading?.entry === entry) this.reading = undefined;
    try {
      entry.unsubscribeCoverage?.();
    } catch {
      /* Metadata observers cannot own cleanup. */
    }
    entry.unsubscribeCoverage = undefined;
    this.entries.delete(entry);
    try {
      // Its output is kept for a time from now on, also when it was quiet before
      const now = new Date();
      utimesSync(entry.path, now, now);
      if (entry.stderrPath) utimesSync(entry.stderrPath, now, now);
    } catch {
      /* The output is gone. */
    }
    const job = entry.job;
    if (entry.execution) {
      entry.execution.exitCode = entry.exitCode;
      entry.execution.reason = entry.reason ?? 'exit';
      entry.execution.status = [
        'user',
        'model',
        'exit',
        'parent ended',
        'cancelled',
      ].includes(entry.reason ?? '')
        ? 'stopped'
        : entry.reason || (entry.exitCode !== undefined && entry.exitCode !== 0)
          ? 'failed'
          : 'done';
      if (job) job.execution = structuredClone(entry.execution);
      this.executionChanged(entry);
    }
    if (job) {
      job.ended = Date.now();
      if (entry.report !== undefined)
        job.report = this.masked(entry.report, job.sessionId);
      job.reason = entry.reason ?? 'exit';
      job.exitCode = entry.exitCode;
      job.status = [
        'user',
        'model',
        'exit',
        'parent ended',
        'cancelled',
      ].includes(entry.reason ?? '')
        ? 'stopped'
        : entry.reason || (entry.exitCode !== undefined && entry.exitCode !== 0)
          ? 'failed'
          : 'done';
      const queue = this.notices.get(job.sessionId) ?? [];
      this.ended.push({ sequence: ++this.endSequence, job: { ...job } });
      if (this.ended.length > 1024) this.ended.shift();
      queue.push({ ...job });
      this.notices.set(job.sessionId, queue);
      this.emit('job_ended', job);
    }
    if (!this.leftovers.has(entry) && !entry.stopPromise) entry.tree?.dispose();
    const releaseSlot = entry.releaseSlot;
    entry.releaseSlot = undefined;
    releaseSlot?.();
    entry.settle();
    this.changes.emit('change');
  }
  private endLeftovers(entry: Entry): Promise<void> {
    if (!this.leftovers.has(entry))
      return entry.leftoverStop ?? Promise.resolve();
    entry.leftoverStop ??= (async () => {
      try {
        await entry.tree?.end(entry.shellEnded ?? Date.now());
      } catch {
        /* Ending is best effort; nothing else can be done here. */
      } finally {
        this.leftovers.delete(entry);
        entry.tree?.dispose();
      }
    })();
    return entry.leftoverStop;
  }
  private observePtyGroup(
    entry: Entry,
    process: CommandPtyGroupProcessHandle,
    transportError: (error: unknown) => void,
  ): void {
    const execution = entry.execution!;
    const completion = (execution.completion = {
      kind: 'pty-group' as const,
      descendantCoverage: {
        state: 'unknown' as const,
        reason: 'coverage-unavailable' as const,
        observedAt: Date.now(),
      },
    } as NonNullable<CommandExecution['completion']>);
    const rootExit = process.rootExit.then((exit) => {
      if (
        !Number.isInteger(exit.exitCode) ||
        (exit.signal !== undefined &&
          (!Number.isInteger(exit.signal) ||
            exit.signal < 0 ||
            exit.signal > 128)) ||
        !['active', 'empty', 'unknown'].includes(exit.controlledGroupAtExit)
      )
        throw Error('invalid PTY command exit evidence');
      completion.rootExit ??= {
        exitCode: exit.exitCode,
        ...(exit.signal === undefined ? {} : { signal: exit.signal }),
        controlledGroupAtExit: exit.controlledGroupAtExit,
        observedAt: Date.now(),
      };
      entry.shellExited = true;
      entry.exitCode = exit.exitCode;
      this.executionChanged(entry);
      if (
        !entry.finished &&
        exit.controlledGroupAtExit === 'active' &&
        !entry.job &&
        !entry.stopPromise
      ) {
        this.publish(entry, 'adopted', 'controlled PTY group remains active');
        entry.interrupt?.();
      }
    });
    const ioClosed = process.transportAndLogClosed.then(() => {
      completion.transportAndLogClosed ??= { observedAt: Date.now() };
      this.executionChanged(entry);
    });
    const groupEmpty = process.controlledGroupEmpty.then(() => {
      completion.controlledGroupEmpty ??= { observedAt: Date.now() };
      this.executionChanged(entry);
    });
    entry.processSettled = Promise.all([rootExit, ioClosed, groupEmpty]).then(
      () => {},
    );
    void entry.processSettled
      .then(() => this.finish(entry))
      .catch(transportError);
    const coverageChanged = () => {
      if (entry.finished || entry.process !== process) return;
      try {
        const coverage = process.descendantCoverage.snapshot();
        if (!['unknown', 'unmanaged'].includes(coverage.state))
          throw Error('invalid PTY descendant coverage evidence');
        const reason = [
          'outside-controlled-group',
          'coverage-unavailable',
        ].includes(coverage.reason ?? '')
          ? coverage.reason
          : undefined;
        const next: CommandDescendantCoverage = {
          state: coverage.state,
          ...(reason ? { reason } : {}),
        };
        const previous = completion.descendantCoverage;
        if (previous.state === 'unmanaged') return;
        if (previous.state === next.state && previous.reason === next.reason)
          return;
        completion.descendantCoverage = { ...next, observedAt: Date.now() };
        this.executionChanged(entry);
      } catch (error) {
        transportError(error);
      }
    };
    try {
      entry.unsubscribeCoverage =
        process.descendantCoverage.subscribe(coverageChanged);
      coverageChanged();
    } catch (error) {
      transportError(error);
    }
    this.executionChanged(entry);
  }
  private launch(
    command: string,
    owner: JobOwner,
    given?: NodeJS.ProcessEnv,
    separateStderr = false,
  ): Entry {
    if (owner.origin?.toolCallId && owner.origin.userShellId)
      throw new Error('a command cannot have both tool and human origins');
    this.sandbox.checkCommand(command);
    // Where the system offers no confinement nothing is started, and no entry is left behind
    const confinement = this.sandbox.confinement;
    if (confinement) {
      if (this.processOptions.commandLauncher)
        throw new Error(
          'a host that confines its commands has no other way to start them',
        );
      confinement.assertAvailable();
    }
    // Said before anything is started or kept: the system would only say that the shell is missing
    requireFolder(this.sandbox.workspace, COMMAND_NOT_RUN);
    // A command a secret's value went into is handed to the shell where no other process can read it
    const hidden =
      owner.origin?.secretNames?.length && process.platform !== 'win32'
        ? privateCommand(command)
        : undefined;
    const env = given ?? shellEnvironment();
    const extraWorkflowEnv = owner.origin?.identity?.workflowExecutionId
      ? this.processOptions.workflowEnv?.(
          owner.origin.identity.workflowExecutionId,
        )
      : undefined;
    const childEnv: NodeJS.ProcessEnv = {
      ...env,
      ...identityEnvironment(owner.origin?.identity),
      ...(extraWorkflowEnv ?? {}),
    };
    const entry = this.entry(command, owner, separateStderr);
    owner = entry.owner;
    const execution: CommandExecution = {
      executionId: randomUUID(),
      epoch: this.runName,
      ownerSessionId: owner.sessionId,
      executionSessionId: owner.origin?.executionSessionId ?? owner.sessionId,
      toolCallId: owner.origin?.toolCallId,
      userShellId: owner.origin?.userShellId,
      displayCommand: owner.origin?.displayCommand,
      status: 'starting',
      started: entry.started,
      outputPath: `/background_jobs/${this.runName}/${entry.path.split(/[\\/]/).at(-1)}`,
    };
    entry.execution = execution;
    this.executions.set(execution.executionId, entry);
    this.executionChanged(entry);
    const launcher = this.processOptions.commandLauncher;
    if (launcher) {
      entry.reserved = true;
      entry.failure = new Promise<never>((_resolve, reject) => {
        entry.fail = reject;
      });
      void entry.failure.catch(() => {});
      entry.ready = Promise.resolve()
        .then(async () => {
          entry.controller.signal.throwIfAborted();
          const process = await launcher({
            executionId: execution.executionId,
            origin: {
              executionSessionId: execution.executionSessionId,
              ...owner.origin,
            },
            notificationOwner: {
              sessionId: owner.sessionId,
              parent: owner.parent,
              startedBy: owner.startedBy,
            },
            command,
            cwd: this.sandbox.workspace,
            env: childEnv,
            outputPath: entry.path,
            signal: entry.controller.signal,
          });
          entry.process = process;
          entry.pid = process.pid;
          execution.pid = process.pid;
          execution.terminal = process.terminal
            ? { ...process.terminal }
            : undefined;
          execution.status = entry.job ? 'background' : 'running';
          this.executionChanged(entry);
          const transportError = (error: unknown) => {
            if (entry.finished || entry.transportFailed) return;
            entry.transportFailed = true;
            entry.reason = 'transport error';
            execution.reason = 'transport error';
            execution.status = 'failed';
            this.executionChanged(entry);
            entry.fail?.(this.transportDiagnostic(entry, error));
            void this.stopEntry(entry, 'transport error').catch(() => {
              execution.reason = 'transport cleanup failed';
              this.executionChanged(entry);
            });
          };
          if (process.kind === 'pty-group') {
            this.observePtyGroup(entry, process, transportError);
            return;
          }
          entry.processSettled = process.settled;
          void process.settled
            .then(async () => {
              const exit = await process.shellExit;
              entry.shellExited = true;
              entry.exitCode = exit.exitCode;
              this.finish(entry);
            })
            .catch(transportError);
          void process.shellExit
            .then((exit) => {
              entry.shellExited = true;
              entry.exitCode = exit.exitCode;
              if (
                !entry.finished &&
                exit.remainingProcesses &&
                !entry.job &&
                !entry.stopPromise
              ) {
                this.publish(entry, 'adopted', 'left running');
                entry.interrupt?.();
              }
            })
            .catch(transportError);
        })
        .catch((error: unknown) => {
          entry.reason ??= entry.controller.signal.aborted
            ? 'cancelled'
            : 'spawn error';
          const failure = this.transportDiagnostic(entry, error);
          // Wake the original foreground caller with the actual failure before
          // finish releases its success/log-reading path.
          entry.fail?.(failure);
          this.finish(entry);
          throw failure;
        });
      void entry.ready.catch(() => {});
      return entry;
    }
    let confined:
      ReturnType<NonNullable<typeof confinement>['wrap']> | undefined;
    try {
      confined = confinement?.wrap({
        ...shellProgram(command),
        ...(hidden ? { args: hidden.args } : {}),
        env: {
          ...given,
          ...identityEnvironment(owner.origin?.identity),
          ...(extraWorkflowEnv ?? {}),
        },
        cwd: this.sandbox.workspace,
        streams: entry.stderrPath
          ? [entry.path, entry.stderrPath]
          : [entry.path],
      });
    } catch (error) {
      this.entries.delete(entry);
      rmSync(entry.path, { force: true });
      if (entry.stderrPath) rmSync(entry.stderrPath, { force: true });
      throw error;
    }
    const fd = openSync(entry.path, 'a', 0o600);
    const errFd = entry.stderrPath
      ? openSync(entry.stderrPath, 'a', 0o600)
      : undefined;
    try {
      const stdio: StdioOptions = [
        'ignore',
        fd,
        errFd ?? fd,
        ...(hidden ? (['pipe'] as const) : []),
      ];
      const own = {
        cwd: this.sandbox.workspace,
        env: childEnv,
        detached: process.platform !== 'win32',
        stdio,
      };
      const child = confined
        ? spawn(confined.file, confined.args, {
            cwd: confined.cwd,
            env: confined.env,
            detached: true,
            stdio,
          })
        : hidden
          ? spawn(shellProgram(command).file, hidden.args, own)
          : spawn(command, { ...own, shell: true });
      givePrivately(child, hidden?.input);
      entry.child = child;
      entry.pid = child.pid;
      if (child.pid)
        try {
          entry.tree = this.processOptions.commandTree?.({
            pid: child.pid,
            started: entry.started,
          });
        } catch {
          /* The command still runs; only what it leaves is not followed. */
        }
      execution.pid = child.pid;
      execution.status = 'running';
      this.executionChanged(entry);
      child.once('error', (error) => {
        writeFileSync(entry.path, error.message, { flag: 'a' });
        // A command that never started has no `exit`, and a stop under way waits for one
        entry.shellExited = true;
        entry.reason = 'spawn error';
        this.finish(entry);
      });
      child.once('exit', (code) => {
        entry.shellExited = true;
        entry.shellEnded = Date.now();
        entry.exitCode = code ?? 130;
        if (!groupAlive(entry)) {
          // On Windows what the shell left running is not a job: Circle ends it when the
          // finished job is stopped, when its owner ends and when Circle leaves.
          if (!entry.stopPromise && entry.tree?.record(entry.shellEnded))
            this.leftovers.add(entry);
          this.finish(entry);
        } else if (!entry.job && !entry.stopPromise) {
          this.publish(entry, 'adopted', 'left running');
          entry.interrupt?.();
        }
      });
    } catch (error) {
      // Some failures to start are thrown instead: the entry ends here, or closing would wait for it for ever
      entry.reason = 'spawn error';
      this.finish(entry);
      throw error;
    } finally {
      closeSync(fd);
      if (errFd !== undefined) closeSync(errFd);
    }
    return entry;
  }
  async startShell(
    command: string,
    owner: JobOwner,
    timeout?: number,
    signal?: AbortSignal,
    env?: NodeJS.ProcessEnv,
  ): Promise<Job> {
    signal?.throwIfAborted();
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0))
      throw new Error(
        'background timeout must be a non-negative number of seconds',
      );
    const releaseSlot = await this.acquireSlot(signal);
    let entry: Entry;
    try {
      this.assertOpen();
      signal?.throwIfAborted();
      entry = this.launch(command, owner, env);
    } catch (error) {
      releaseSlot();
      throw error;
    }
    entry.releaseSlot = releaseSlot;
    entry.reserved = true;
    if (timeout) entry.deadline = Date.now() + timeout * 1000;
    this.publish(entry, 'shell');
    // A pending transport is not accepted yet. After ready returns, background
    // jobs keep their existing independent lifetime when the Agent is cancelled.
    const cancel = () => {
      void this.stopEntry(entry, 'cancelled');
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      if (entry.ready) {
        await entry.ready;
        if (entry.controller.signal.aborted) {
          await this.stopEntry(entry, entry.reason ?? 'cancelled');
          entry.controller.signal.throwIfAborted();
        }
      }
      signal?.throwIfAborted();
      return structuredClone(entry.job!);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }
  async execute(
    command: string,
    owner: JobOwner,
    signal: AbortSignal,
    timeout?: number,
    defaultTimeout = 120_000,
    env?: NodeJS.ProcessEnv,
    options?: { wholeOutput?: boolean; separateStderr?: boolean },
  ): Promise<ExecuteResult> {
    if (this.closed) throw new Error('background jobs are closed');
    /** Node.js 32-bit signed millisecond timer ceiling in whole seconds. */
    const maxSeconds = Math.floor(2_147_483_647 / 1000);
    if (
      timeout !== undefined &&
      (!Number.isFinite(timeout) || timeout <= 0 || timeout > maxSeconds)
    )
      throw new Error(
        `foreground timeout must be positive and at most ${maxSeconds} seconds`,
      );
    signal.throwIfAborted();
    const releaseSlot = this.processOptions.commandLauncher
      ? await this.acquireSlot(signal)
      : undefined;
    let entry: Entry;
    try {
      this.assertOpen();
      signal.throwIfAborted();
      entry = this.launch(command, owner, env, options?.separateStderr);
    } catch (error) {
      releaseSlot?.();
      throw error;
    }
    if (releaseSlot) entry.releaseSlot = releaseSlot;
    const sequence = this.endSequence;
    let awakened: Job[] = [];
    const sleeping = /^\s*sleep\s+\d+(?:\.\d+)?[smhd]?\s*$/.test(command);
    const wake = (): void => {
      if (!sleeping || entry.job || entry.finished || entry.stopPromise) return;
      awakened = this.ended
        .filter(
          (notice) =>
            notice.sequence > sequence &&
            notice.job.sessionId === owner.sessionId,
        )
        .map((notice) => notice.job);
      if (awakened.length) void this.stopEntry(entry, 'background job ended');
    };
    if (sleeping) this.changes.on('change', wake);
    let release!: () => void;
    const promoted = new Promise<void>((resolve) => {
      release = resolve;
    });
    entry.interrupt = release;
    let why = 'The command was moved to the background.';
    const promote = (): void => {
      if (!entry.finished && !entry.stopPromise) {
        why = `The command was still running after ${Math.round(defaultTimeout / 1000)} seconds.`;
        this.publish(entry, 'shell', 'moved to background');
        release();
      }
    };
    const timer = setTimeout(
      () => {
        if (timeout === undefined) promote();
        else void this.stopEntry(entry, 'timeout');
      },
      timeout === undefined ? defaultTimeout : timeout * 1000,
    );
    const cancel = (): void => {
      void this.stopEntry(entry, 'cancelled');
    };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      await Promise.race([
        entry.settled,
        promoted,
        ...(entry.failure ? [entry.failure] : []),
      ]);
      if (signal.aborted) {
        await this.stopEntry(entry, 'cancelled');
        signal.throwIfAborted();
      }
      if (entry.job) {
        const head = this.head(entry).trimEnd();
        const adopted = entry.job.kind === 'adopted';
        if (adopted)
          why =
            (entry.exitCode ? `Exit code: ${entry.exitCode}\n` : '') +
            'The command has ended, but processes it started are still running.';
        return {
          execution: entry.execution
            ? structuredClone(entry.execution)
            : undefined,
          job: structuredClone(entry.job),
          how: adopted ? 'adopted' : 'moved',
          output:
            (head ? head + '\n\n' : '') +
            why +
            `\nCommand continues in background: ${jobLine(entry.job)}. A notice will arrive when it ends; do not poll or sleep.`,
        };
      }
      const whole = options?.wholeOutput === true;
      const readWhole = (filePath: string): string => {
        try {
          return decodeOutput(readFileSync(filePath));
        } catch {
          return '';
        }
      };
      const stderr = entry.stderrPath ? readWhole(entry.stderrPath) : undefined;
      const { size } = statSync(entry.path);
      return {
        execution: entry.execution
          ? structuredClone(entry.execution)
          : undefined,
        output:
          (awakened.length
            ? `Stopped waiting because background jobs ended: ${awakened.map((job) => `${job.id} ${job.status}`).join(', ')}. Their notices reach the next model request.`
            : whole
              ? readWhole(entry.path)
              : this.head(entry)) +
          (!whole && size > RESULT_BYTES
            ? `\nOutput continues in /background_jobs/${this.runName}/${entry.path.split(/[\\/]/).at(-1)}`
            : '') +
          (entry.reason ? `\nCommand ended: ${entry.reason}` : ''),
        ...(stderr !== undefined ? { stderr } : {}),
        exit_code: awakened.length ? 0 : (entry.exitCode ?? 130),
        ...(entry.reason === 'timeout' ? { timedOut: true } : {}),
      };
    } catch (error) {
      if (entry.failure) {
        try {
          await this.stopEntry(entry, entry.reason ?? 'transport error');
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'command transport failed; cleanup failed',
          );
        }
        signal.throwIfAborted();
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      entry.interrupt = undefined;
      if (sleeping) this.changes.off('change', wake);
    }
  }
  backgroundForeground(sessionId?: string): number {
    let count = 0;
    for (const entry of this.entries)
      if (
        (entry.child || entry.ready) &&
        !entry.job &&
        !entry.stopPromise &&
        (!sessionId ||
          ((entry.owner.origin?.executionSessionId ?? entry.owner.sessionId) ===
            sessionId &&
            !entry.owner.parent))
      ) {
        this.publish(entry, 'shell', 'moved to background');
        entry.interrupt?.();
        count++;
      }
    return count;
  }
  startAgent(
    title: string,
    owner: JobOwner,
    run: (
      signal: AbortSignal,
      log: (text: string) => void,
      job: Job,
    ) => Promise<string>,
    agent?: string,
    options: { workflow?: Job['workflow']; failure?: string } = {},
  ): Job {
    this.assertOpen();
    const entry = this.entry(title, owner);
    const job = this.publish(entry, 'agent', undefined, agent);
    if (options.workflow) job.workflow = { ...options.workflow };
    const log = (text: string): void => {
      if (!entry.finished) {
        writeFileSync(entry.path, this.masked(text, job.sessionId) + '\n', {
          flag: 'a',
        });
        this.said(job, text);
      }
    };
    void Promise.resolve()
      .then(async () => {
        entry.controller.signal.throwIfAborted();
        const report = await run(entry.controller.signal, log, job);
        entry.report = report;
        log(report);
      })
      .catch((error: unknown) => {
        if (!entry.controller.signal.aborted) {
          entry.reason = options.failure ?? 'agent error';
          log(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(async () => {
        await this.stopOwned(job.id);
        this.finish(entry);
      });
    return { ...job };
  }
  startCall(
    title: string,
    owner: JobOwner,
    run: (signal: AbortSignal, log: (text: string) => void) => Promise<string>,
  ): Job {
    this.assertOpen();
    const entry = this.entry(title, owner);
    const job = this.publish(entry, 'call');
    const log = (text: string): void => {
      if (!entry.finished) this.said(job, text);
    };
    void Promise.resolve()
      .then(async () => {
        entry.releaseSlot = await this.acquireSlot(entry.controller.signal);
        this.assertOpen();
        entry.controller.signal.throwIfAborted();
        const text = await run(entry.controller.signal, log);
        writeFileSync(entry.path, this.masked(text, job.sessionId) + '\n', {
          flag: 'a',
        });
      })
      .catch((error: unknown) => {
        if (!entry.controller.signal.aborted && !this.closed) {
          entry.reason = 'call error';
          writeFileSync(
            entry.path,
            this.masked(
              error instanceof Error ? error.message : String(error),
              job.sessionId,
            ) + '\n',
            { flag: 'a' },
          );
        }
      })
      .finally(() => this.finish(entry));
    return { ...job };
  }
  startWatch(watch: Watch, owner: JobOwner, source = ''): Job {
    this.assertOpen();
    const entry = this.entry(watch.title, owner);
    entry.watch = watch;
    entry.deadline = Date.now() + watch.deadline;
    const job = this.publish(entry, 'watch');
    job.source = source;
    void Promise.resolve()
      .then(async () => {
        entry.releaseSlot = await this.acquireSlot(entry.controller.signal);
        this.assertOpen();
        entry.controller.signal.throwIfAborted();
        const result = await pollWatch(watch, entry.controller.signal);
        if (!entry.controller.signal.aborted && !entry.finished) {
          const text =
            typeof result === 'string' ? result : JSON.stringify(result);
          writeFileSync(entry.path, this.masked(text, job.sessionId) + '\n', {
            flag: 'a',
          });
        }
      })
      .catch((error: unknown) => {
        if (!entry.controller.signal.aborted && !this.closed) {
          entry.reason = 'watch error';
          writeFileSync(
            entry.path,
            this.masked(
              error instanceof Error ? error.message : String(error),
              job.sessionId,
            ) + '\n',
            { flag: 'a' },
          );
        }
      })
      .finally(() => {
        if (!entry.stopPromise) this.finish(entry);
      });
    return { ...job };
  }
  list(sessionId?: string): Job[] {
    return [...this.jobs.values()]
      .flatMap((entry) =>
        entry.job && (!sessionId || entry.job.sessionId === sessionId)
          ? [structuredClone(entry.job)]
          : [],
      )
      .sort(
        (a, b) =>
          Number(b.status === 'running') - Number(a.status === 'running') ||
          a.started - b.started,
      );
  }
  get(id: string): Job | undefined {
    const job = this.jobs.get(id)?.job;
    return job ? structuredClone(job) : undefined;
  }
  activity(id: string, detail: string): void {
    const job = this.jobs.get(id)?.job;
    if (job?.status === 'running') {
      job.detail = detail;
      this.emit('job_updated', job);
    }
  }
  remove(id: string): void {
    const entry = this.jobs.get(id);
    if (entry && !entry.finished)
      throw new Error('stop the job before removing it');
    this.jobs.delete(id);
  }
  private stopEntry(entry: Entry, reason: string): Promise<void> {
    if (entry.finished) return this.endLeftovers(entry);
    if (entry.stopPromise) return entry.stopPromise;
    entry.reason = reason;
    entry.controller.abort(new Error('Interrupted'));
    entry.stopPromise = (async () => {
      if (entry.ready) {
        try {
          await entry.ready;
        } catch (error) {
          if (entry.finished) return;
          throw error;
        }
        const process = entry.process;
        if (process) {
          await process.stop(reason);
          try {
            await entry.processSettled;
          } catch (error) {
            entry.reason = 'transport error';
            // A bounded group cannot release its reservation without all three
            // facts. A rejected I/O acknowledgement is never a closed log.
            if (process.kind !== 'pty-group') this.finish(entry);
            throw error;
          }
          const exit = await (process.kind === 'pty-group'
            ? process.rootExit
            : process.shellExit);
          entry.exitCode = exit.exitCode;
          this.finish(entry);
        }
      } else if (entry.child) {
        await kill(entry, false);
        await Promise.race([entry.settled, delay(1000)]);
        await kill(entry, true);
        // Do not resolve a stop before the shell has exited. Output is file-backed,
        // so grandchildren cannot keep the parent's stdio pipes open indefinitely.
        if (!entry.shellExited)
          await new Promise<void>((resolve) =>
            entry.child!.once('close', () => resolve()),
          );
        // The process list may not have loaded when the shell started.
        if (
          !entry.tree &&
          entry.pid &&
          this.processOptions.commandTree === windowsTree
        ) {
          await loadChildrenApi().catch(() => undefined);
          entry.tree = windowsTree({ pid: entry.pid, started: entry.started });
        }
        // taskkill misses a program the shell starts just as it is stopped, and one whose
        // parent had already ended.
        await entry.tree
          ?.end(entry.shellEnded ?? Date.now())
          .catch(() => undefined);
        entry.tree?.dispose();
        this.finish(entry);
      } else if (entry.watch) {
        await stopWatch(entry.watch);
        this.finish(entry);
      } else await entry.settled;
    })().catch((error: unknown) => {
      if (entry.process?.kind === 'pty-group' && !entry.finished)
        entry.reason = 'transport cleanup failed';
      if (entry.execution) {
        entry.execution.status = 'failed';
        entry.execution.reason = 'transport cleanup failed';
        this.executionChanged(entry);
      }
      entry.fail?.(error);
      throw error;
    });
    // Timer/abort callbacks have no awaited caller. Keep their rejection handled
    // while the original call, explicit stop, and close still receive the error.
    void entry.stopPromise.catch(() => {});
    return entry.stopPromise;
  }
  async stop(id: string, reason = 'model', owner?: JobOwner): Promise<void> {
    const entry = this.jobs.get(id);
    // The same words as no job at all: another conversation's work is not there
    // to be found, let alone stopped, by guessing an id.
    if (!entry || (owner && !jobReachable(owner, entry.job!)))
      throw new Error(`there is no job ${id}`);
    await this.stopEntry(entry, reason);
  }
  pending(id: string, count: number): void {
    const entry = this.jobs.get(id);
    if (!entry?.job) return;
    entry.job.pending = count;
    this.emit('job_updated', entry.job);
  }
  async stopOwned(parent: string): Promise<void> {
    await Promise.all(
      [...this.entries, ...this.leftovers]
        .filter((entry) => entry.owner.parent === parent)
        .map((entry) => this.stopEntry(entry, 'parent ended')),
    );
  }
  hasNotices(sessionId: string, wakeOnly = false): boolean {
    return (this.notices.get(sessionId) ?? []).some(
      (job) => !wakeOnly || mayWake(job),
    );
  }
  waitingNotices(sessionId: string): { id: string; line: string }[] {
    return (this.notices.get(sessionId) ?? []).filter(mayWake).map((job) => ({
      id: job.id,
      line: this.redact(
        noticeLine(job).replace(/^◆ /, ''),
        sessionId,
        undefined,
        undefined,
        undefined,
        job.origin?.secretNames,
      ),
    }));
  }
  takeNotices(sessionId: string, ids?: string[]): Message[] {
    const pending = this.notices.get(sessionId) ?? [];
    const taken = pending.filter((job) => !ids || ids.includes(job.id));
    this.notices.set(
      sessionId,
      pending.filter((job) => !taken.includes(job)),
    );
    if (!taken.length) return [];
    const maskFor = (secretNames?: readonly string[]) =>
      withSecretLookahead(
        (text: string) => this.masked(text, sessionId, secretNames),
        () => secretLookahead(this.redact),
        () => secretByteLookaheadOf(this.redact),
      );
    const mask = maskFor();
    const noticeMaskFor = (job: Job) =>
      job.origin?.secretNames?.length
        ? maskFor(job.origin.secretNames)
        : job.kind === 'shell'
          ? identityShown
          : mask;
    const numbered = taken.filter(
      (j) => j.workflow?.line || j.workflow?.lineZh,
    );
    const details = numbered
      .map((j) => {
        const noticeMask = noticeMaskFor(j);
        return noticeMask(j.report || jobNotice(j, noticeMask));
      })
      .join('\n');
    const resultLine =
      taken.some((j) => j.workflow?.line) &&
      taken
        .map((j) => noticeMaskFor(j)(j.workflow?.line ?? noticeLine(j)))
        .join('\n');
    const resultLineZh =
      taken.some((j) => j.workflow?.lineZh) &&
      taken
        .map((j) =>
          noticeMaskFor(j)(
            j.workflow?.lineZh ?? j.workflow?.line ?? noticeLine(j),
          ),
        )
        .join('\n');
    const commandExecutions = taken.flatMap((job) => {
      const receipt = commandExecutionReceipt(job.execution);
      return receipt ? [receipt] : [];
    });
    const reminderBody = `<system-reminder data-source="circle-jobs">\n${taken
      .map((job) => {
        const noticeMask = noticeMaskFor(job);
        const notice = escapeReminder(jobNotice(job, noticeMask));
        return job.kind === 'shell' && !job.origin?.secretNames?.length
          ? notice
          : noticeMask(notice);
      })
      .join('\n\n')}\n\nThis is a background-job notice.\n</system-reminder>`;
    return [
      {
        id: randomUUID(),
        role: 'user',
        content: reminderBody,
        display: taken
          .map((job) => noticeMaskFor(job)(noticeLine(job)))
          .join('\n'),
        internal: 'job_notice',
        ...(resultLine || resultLineZh
          ? {
              ...(resultLine ? { resultLine } : {}),
              ...(resultLineZh ? { resultLineZh } : {}),
              jobDetails: details,
            }
          : {}),
        ...(commandExecutions.length ? { commandExecutions } : {}),
      },
    ];
  }
  async wait(
    ids: string[],
    timeout: number,
    signal: AbortSignal,
  ): Promise<Job[]> {
    const known = ids.filter((id) => this.jobs.has(id));
    if (!known.length) throw new Error('none of these jobs exist');
    const deadline = Date.now() + Math.max(1, timeout) * 1000;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const jobs = known.map((id) => this.get(id)!).filter(Boolean);
      if (jobs.some((job) => job.status !== 'running')) return jobs;
      await delay(50, undefined, { signal });
    }
    return known.map((id) => this.get(id)!).filter(Boolean);
  }
  async close(): Promise<Job[]> {
    this.closed = true;
    const closedError = new Error('background jobs are closed');
    while (this.slotWaiters.length) {
      this.slotWaiters.shift()!.reject(closedError);
    }
    const running = this.list().filter((job) => job.status === 'running');
    await Promise.all(
      [...this.entries].map((entry) => this.stopEntry(entry, 'exit')),
    );
    while (this.leftovers.size)
      await Promise.all(
        [...this.leftovers].map((entry) => this.endLeftovers(entry)),
      );
    clearInterval(this.monitor);
    closeRun(this.runName);
    try {
      rmSync(this.keyFolder, { recursive: true, force: true });
    } catch {
      /* It goes with the folders of the runs that ended. */
    }
    return running;
  }
}

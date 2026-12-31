import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Ajv } from 'ajv';
import { EFFORT_LEVELS } from './effort.js';
import { parseToolInput } from './tool_call_compat.js';
import type { CommandResult } from './types.js';
import { newTraceId } from './sandbox.js';
import { isWorkflowAgents } from './settings.js';
import { stepName } from './workflow_step.js';
import {
  workflowCommandPreview,
  workflowCommandLabel,
  workflowLabelText,
} from './workflow_command.js';
import {
  ScriptWorker,
  WORKFLOW_NAME,
  type PreparedScript,
} from './workflow_script.js';

/** How many times one agent may start: its first attempt and five more after it stalls. */
export const AGENT_ATTEMPTS = 6;
/** How long a stretch of script may run without waiting for an agent. */
export const SCRIPT_SLICE_MS = 5000;

/** A positive whole number from the environment, or undefined. */
function whole(value: string | undefined): number | undefined {
  const number = Number(value);
  return value?.trim() && Number.isSafeInteger(number) && number > 0
    ? number
    : undefined;
}
/** How many agents of one run work at once when nothing says otherwise. */
export const WORKFLOW_AGENTS = 6;
/**
 * How many agents of one run work at once: what `CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS` says (1 to
 * 256), else the person's setting (`saved`), else 6. The number does not follow the machine: what bounds a run's agents is what the model
 * endpoint gives an account in a minute, and the processors say nothing of that.
 */
export function maxWorkflowAgents(
  env: NodeJS.ProcessEnv = process.env,
  saved = WORKFLOW_AGENTS,
): number {
  return workflowAgentsSet(env) ?? saved;
}
/** The number that `CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS` says, when it says one that can be. */
export function workflowAgentsSet(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const set = whole(env.CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS);
  return isWorkflowAgents(set) ? set : undefined;
}
/** Environment variables handed to commands started for a workflow run without mutating `process.env`. */
export function workflowCommandEnv(
  maxConcurrent: number,
): Record<string, string> {
  return { CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS: String(maxConcurrent) };
}
/** How many tries an agent has to return output that fits its schema (`CIRCLE_MAX_STRUCTURED_OUTPUT_RETRIES`). */
export function structuredOutputAttempts(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return (
    whole(
      env.CIRCLE_MAX_STRUCTURED_OUTPUT_RETRIES ??
        env.MAX_STRUCTURED_OUTPUT_RETRIES,
    ) ?? 5
  );
}
/** How long an agent's model may send nothing before the task stops or the workflow restarts it (`CIRCLE_ASYNC_AGENT_STALL_TIMEOUT_MS`). */
export function agentStallMs(env: NodeJS.ProcessEnv = process.env): number {
  const ms = whole(env.CIRCLE_ASYNC_AGENT_STALL_TIMEOUT_MS);
  return ms !== undefined && ms <= LONGEST_TIMER_MS ? ms : 600_000;
}

/**
 * The longest delay a Node timer takes. A longer one fires after a millisecond with a TimeoutOverflowWarning,
 * which for `maxDurationMs` would cancel the agent at once instead of after the time that was asked for.
 */
const LONGEST_TIMER_MS = 2_147_483_647;

/** One `agent()` call as the runtime runs it. */
export interface AgentRequest {
  /** Its place in the order agents were started, from 0. */
  index: number;
  prompt: string;
  label: string;
  /** Which send of its label it is in its phase, from 1. */
  send: number;
  phase: string;
  schema?: Record<string, unknown>;
  model?: string;
  effort?: string;
  agentType?: string;
  continue?: string;
  command?: string;
  timeout?: number;
  maxDurationMs?: number;
}
/**
 * What a run knows one attempt of an agent as. It is kept with the agent's own conversation from its start, so that a
 * list of subagents can say where each belongs whatever became of the run: ended, relaunched, of an earlier start or cut
 * off.
 */
export interface AgentOrigin {
  run: string;
  /** The workflow's name. */
  workflow: string;
  phase: string;
  label: string;
  /** Its place in the order the run started its agents, from 0. */
  index: number;
  /** Which send of its label it is in its phase, from 1. */
  send: number;
  /** From 1, and higher once it started over after a stall. */
  attempt: number;
}
/** The origin a session keeps, or nothing: for a subagent no run started, and for text that is no origin. */
export function readAgentOrigin(text: unknown): AgentOrigin | undefined {
  if (typeof text !== 'string') return undefined;
  try {
    const { run, workflow, phase, label, index, send, attempt } = JSON.parse(
      text,
    ) as AgentOrigin;
    return [run, workflow, phase, label].every(
      (value) => typeof value === 'string',
    ) && [index, send, attempt].every((value) => Number.isSafeInteger(value))
      ? { run, workflow, phase, label, index, send, attempt }
      : undefined;
  } catch {
    return undefined;
  }
}
/** What one attempt of an agent tells the run while it works. */
export interface AttemptHooks {
  signal: AbortSignal;
  attempt: number;
  /** Shared by all stall restarts of this single agent() call. */
  structured: { used: number; limit: number };
  /** Its model request started, sent output, or ended. Only the time in between counts toward a stall. */
  activity(kind: 'start' | 'output' | 'end'): void;
  /** The session its conversation is kept in. */
  session(id: string): void;
  /** The tokens of one model response. */
  tokens(input: number, output: number): void;
}
/** Runs one attempt of one agent. Its value is the agent's final text, or what it returned for its schema. */
export type AgentRunner = (
  request: AgentRequest,
  hooks: AttemptHooks,
) => Promise<unknown>;
export type WorkflowCommandResult = CommandResult & { stderr?: string };
export type CommandRunner = (
  request: AgentRequest,
  signal: AbortSignal,
) => Promise<WorkflowCommandResult>;
export const COMMAND_SECONDS = 120;
/** Longest timeout representable by a Node.js 32-bit signed millisecond timer (`LONGEST_TIMER_MS`). */
const MAX_COMMAND_SECONDS = Math.floor(LONGEST_TIMER_MS / 1000);
/** The call itself failed, and the script gets the error: its schema never fit, its model requests or the budget of the goal ran out first, or it stalled every time. */
export class AgentCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentCallError';
  }
}
/** Whether an attempt ended because the model's reply stream went silent and the model layer gave up on it. */
export function lostReply(error: unknown): boolean {
  const walked = new WeakSet<object>();
  for (
    let seen: unknown = error;
    seen && typeof seen === 'object' && !walked.has(seen);
    seen =
      (seen as { cause?: unknown; last?: unknown }).last ??
      (seen as { cause?: unknown }).cause
  ) {
    walked.add(seen);
    if ((seen as { name?: string }).name === 'StreamStalled') return true;
  }
  return false;
}
/** Calls `fire` after `ms` unless cancelled; the returned function cancels. Tests give their own. */
export type StallTimer = (ms: number, fire: () => void) => () => void;
export const realStallTimer: StallTimer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

// Only an outstanding model request can go silent. Tools, approvals and waiting
// for a slot do not spend this window. A cancelled timer cannot stop a later turn.
export function silenceWatch(
  ms: number,
  timer: StallTimer,
  expired: () => void,
): AttemptHooks['activity'] {
  let cancel: (() => void) | undefined;
  let generation = 0;
  return (kind) => {
    if (kind === 'output' && !cancel) return;
    const current = ++generation;
    cancel?.();
    cancel = undefined;
    if (kind !== 'end')
      cancel = timer(ms, () => {
        if (current !== generation) return;
        generation++;
        cancel?.();
        cancel = undefined;
        expired();
      });
  };
}

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
/**
 * Why a schema cannot be met, when that can be shown from the schema alone: it is not an object
 * schema, it does not compile, or a part of it contradicts itself (a required key that
 * `additionalProperties: false` rules out, a minimum above its maximum, an empty enum).
 */
export function schemaContradiction(schema: unknown): string | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema))
    return 'schema must be a JSON Schema object';
  const root = schema as Record<string, unknown>;
  if (root.type !== 'object')
    return "schema needs type: 'object' at its root, with properties";
  try {
    // Compiled to be checked, then forgotten: a schema per call would otherwise stay in the cache
    ajv.compile(root);
    ajv.removeSchema(root);
  } catch (error) {
    ajv.removeSchema(root);
    return `schema is not valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`;
  }
  const check = (node: unknown, path: string): string | undefined => {
    if (!node || typeof node !== 'object' || Array.isArray(node))
      return undefined;
    const part = node as Record<string, unknown>;
    const properties =
      part.properties && typeof part.properties === 'object'
        ? (part.properties as Record<string, unknown>)
        : {};
    if (part.additionalProperties === false && Array.isArray(part.required))
      for (const key of part.required)
        if (typeof key === 'string' && !Object.hasOwn(properties, key))
          return `${path}: '${key}' is required, and additionalProperties: false rules it out`;
    for (const [low, high] of [
      ['minimum', 'maximum'],
      ['minLength', 'maxLength'],
      ['minItems', 'maxItems'],
      ['minProperties', 'maxProperties'],
    ] as const)
      if (
        typeof part[low] === 'number' &&
        typeof part[high] === 'number' &&
        (part[low] as number) > (part[high] as number)
      )
        return `${path}: ${low} ${part[low]} is above ${high} ${part[high]}`;
    if (Array.isArray(part.enum) && !part.enum.length)
      return `${path}: an empty enum allows no value`;
    for (const [key, value] of Object.entries(properties)) {
      const found = check(value, `${path}.${key}`);
      if (found) return found;
    }
    if (part.items) return check(part.items, `${path}[]`);
    return undefined;
  };
  return check(root, 'schema');
}

/** One agent of a run, as /workflows shows it. */
export interface WorkflowAgentView {
  index: number;
  label: string;
  phase: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cached' | 'stopped';
  /** The attempt running or last run, from 1. */
  attempt: number;
  /** How each earlier attempt ended: `stalled`, `lost its reply`. */
  endings: string[];
  /** The session of its conversation, the last attempt's. */
  session?: string;
  tokens: number;
  started?: number;
  ended?: number;
  error?: string;
  /** The start of what it returned. */
  result?: string;
  command?: true;
  /** Live display only. The command sent for execution and the replay key are separate. */
  commandPreview?: string;
  commandTimeout?: number;
}
/** One run, as /workflows shows it. */
export interface WorkflowRunView {
  id: string;
  sessionId: string;
  name: string;
  description: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  /** `total`: how many agents the script said the phase will run (`phase(title, { total })`). */
  phases: { title: string; detail?: string; total?: number }[];
  agents: WorkflowAgentView[];
  logs: string[];
  logLine?: string;
  logLineZh?: string;
  logText?: string;
  started: number;
  ended?: number;
  /** Where its script is, as the model and the person name it. */
  script: string;
  job?: string;
  resumedFrom?: string;
  error?: string;
}
/**
 * One line of a run's journal: an agent started, or its call ended. `ts` is when the line was written (ISO, UTC);
 * a journal of an earlier version has none, and a relaunch does not look at it.
 */
export type JournalEvent =
  | { t: 'start'; i: number; key: string; label: string; ts?: string }
  | {
      t: 'end';
      i: number;
      status: 'done' | 'failed';
      result?: unknown;
      error?: string;
      ts?: string;
    };
const SHARE_VIOLATIONS = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
/** Reads a UTF-8 file, retrying briefly when Windows reports a transient share violation. It holds up everything else meanwhile. */
function readTextRetry(path: string): string {
  for (let attempt = 1; ; attempt++) {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (
        process.platform !== 'win32' ||
        !SHARE_VIOLATIONS.has(code) ||
        attempt >= 10
      )
        throw error;
      Atomics.wait(WAIT_CELL, 0, 0, 10 * attempt);
    }
  }
}
/** The journal a run kept, line by line; a line cut short at the end is left out. */
export function readJournal(path: string): JournalEvent[] {
  let text: string;
  try {
    text = readTextRetry(path);
  } catch {
    return [];
  }
  const events: JournalEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as JournalEvent;
      if (
        (event.t === 'start' || event.t === 'end') &&
        Number.isInteger(event.i)
      )
        events.push(event);
    } catch {
      /* A line the run was writing when it stopped. */
    }
  }
  return events;
}
/**
 * A run as its folder keeps it: written when it starts, whenever an agent has ended and when it ends. One that
 * says `running` and has no `ended` had not ended when it was written.
 */
export interface RunRecord extends WorkflowRunView {
  args?: unknown;
  scriptFile: string;
}
/** `wait`: for one that another program holds, as a relaunch needs it. A list looks again later. */
export function readRunRecord(
  folder: string,
  wait = false,
): RunRecord | undefined {
  try {
    const file = join(folder, 'run.json');
    const record = JSON.parse(
      wait ? readTextRetry(file) : readFileSync(file, 'utf8'),
    ) as RunRecord;
    return typeof record.id === 'string' && typeof record.sessionId === 'string'
      ? record
      : undefined;
  } catch {
    return undefined;
  }
}
/**
 * Puts a new text in a file's place whole, so that a reader finds the old one or the new one. Windows refuses
 * that while another program has the file open.
 */
async function replaceFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, text);
  for (let attempt = 1; ; attempt++)
    try {
      return await rename(temporary, path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!SHARE_VIOLATIONS.has(code) || attempt >= 10) throw error;
      await delay(10 * attempt);
    }
}
/** A record as it was last read: which file it was, whose run, and the run itself for the conversation that asked. */
export interface ReadRun {
  file: string;
  sessionId: string;
  record?: RunRecord;
}
/** Which file is there: another one is put in its place for every change, with a number and times of its own. */
function fileNow(path: string): string | undefined {
  try {
    const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return [ino, size, mtimeNs, ctimeNs].join(':');
  } catch {
    return undefined;
  }
}
/**
 * The runs one conversation kept in a project's runs folder, newest first. With `read`, which
 * holds what was read before by folder name, only the records that changed since are read.
 */
export function savedRuns(
  root: string,
  sessionId: string,
  read = new Map<string, ReadRun>(),
): RunRecord[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    read.clear();
    return [];
  }
  const there = new Set(names);
  for (const name of read.keys()) if (!there.has(name)) read.delete(name);
  return names
    .flatMap((name) => {
      const folder = join(root, name);
      // Looked at before the text is read: a change in between shows the next time
      const file = fileNow(join(folder, 'run.json'));
      if (!file) return [];
      const known = read.get(name);
      if (
        known?.file === file &&
        (known.sessionId !== sessionId || known.record)
      )
        return known.sessionId === sessionId ? [known.record!] : [];
      const record = readRunRecord(folder);
      // One that could not be read is tried again
      if (!record) {
        read.delete(name);
        return [];
      }
      const own = record.sessionId === sessionId;
      read.set(name, {
        file,
        sessionId: record.sessionId,
        ...(own ? { record } : {}),
      });
      return own ? [record] : [];
    })
    .sort((a, b) => b.started - a.started);
}

/**
 * A kept run once nobody runs it: one whose record says `running` was cut off, and what its agents were at with it.
 * Its end is the last thing the record knows of.
 */
export function cutOff(run: WorkflowRunView): WorkflowRunView {
  if (run.status !== 'running') return run;
  return {
    ...run,
    status: 'stopped',
    ended: Math.max(
      run.started,
      ...run.agents.map((agent) => agent.ended ?? agent.started ?? 0),
    ),
    agents: run.agents.map((agent) =>
      agent.state === 'running' || agent.state === 'queued'
        ? { ...agent, state: 'stopped' }
        : agent,
    ),
  };
}

const firstLine = (
  text: string,
  width = 80,
  cut = (_text: string, at: number): number => at,
): string => {
  const line = (text.split('\n').find((part) => part.trim()) ?? '').trim();
  const plain = (part: string) => part.replace(/\s+/g, ' ');
  if (plain(line).length <= width) return plain(line);
  // Cut before its blanks are joined: a value with two in a row is known only as it was saved
  const fits = new RegExp(`^(?:\\s+|\\S){${width - 1}}`).exec(line)![0];
  return plain(line.slice(0, cut(line, fits.length))) + '…';
};
const asText = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');
/** A fixed number of places: an agent waits for one, in the order it was started. */
class Slots {
  private queue: { go: () => void; signal: AbortSignal; drop: () => void }[] =
    [];
  constructor(private free: number) {}
  take(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.free > 0) {
      this.free--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        signal,
        go: () => {
          signal.removeEventListener('abort', entry.drop);
          resolve();
        },
        drop: () => {
          this.queue = this.queue.filter((item) => item !== entry);
          reject(signal.reason);
        },
      };
      signal.addEventListener('abort', entry.drop, { once: true });
      this.queue.push(entry);
    });
  }
  give(): void {
    const next = this.queue.shift();
    if (next) next.go();
    else this.free++;
  }
}

interface Call {
  index: number;
  key: string;
  request: AgentRequest;
  stallMs: number;
  resolve: (json?: string) => void;
  reject: (message: string) => void;
  view: WorkflowAgentView;
  /** Ends its wait for a place and every attempt: a stop of this agent, or of the run. */
  abort: AbortController;
  stopped?: boolean;
  settled?: boolean;
  /** Set by a relaunch: the result the earlier run saved, handed over at its place in the order. */
  cached?: { result?: unknown };
  live?: Promise<void>;
}
interface Pending {
  message: string;
  reject: (message: string) => void;
}
export interface WorkflowRunOptions {
  id: string;
  sessionId: string;
  traceId?: string;
  prepared: PreparedScript;
  args?: unknown;
  /** The run's own folder: its journal, record, script and result. */
  folder: string;
  /** Its script as the model and the person name it. */
  script: string;
  scriptFile: string;
  runner: AgentRunner;
  commandRunner?: CommandRunner;
  maskCommand?: (text: string) => string;
  /**
   * The last place up to `at` where a line can be cut with no part of a saved secret's value left:
   * one that stays as the model or the person wrote it is shown whole or not at all, since what
   * hides it for the desktop knows only the whole.
   */
  cut?: (text: string, at: number) => number;
  /** Checks an agent type before the agent starts: why it cannot be used, or nothing. */
  checkAgentType?: (name: string) => string | undefined;
  /** The run this one relaunches: its journal is replayed. */
  previous?: {
    id: string;
    events: JournalEvent[];
    agents: WorkflowAgentView[];
  };
  maxConcurrent?: number;
  stallMs?: number;
  timer?: StallTimer;
  sliceMs?: number;
  /** The view changed. */
  changed?: (view: WorkflowRunView) => void;
  /** A line for the run's log: an agent's start or end, a log() message, a phase. */
  progress?: (line: string) => void;
  messages?: import('./message_index.js').MessageLookup;
}

/**
 * One run of a workflow script. The script runs in its own context; each `agent()` it calls
 * runs as a subagent through `runner`, at most `maxConcurrent` at once. An agent whose model
 * sends nothing for `stallMs` starts over, five times at most. Each start and end goes to the
 * run's journal, and a relaunch replays an earlier run's journal: in the order things happened
 * then, every agent called as before returns its saved result, until the first that differs,
 * failed, or was not called; that one and every one after it runs again. One still running
 * when the earlier run stopped starts over without changing the order.
 */
export class WorkflowRun {
  readonly view: WorkflowRunView;
  readonly traceId: string;
  readonly maxConcurrent: number;
  private readonly calls: Call[] = [];
  private issued: Call[] = [];
  private rejections: Pending[] = [];
  private outcome?: { json?: string } | { error: string };
  private script?: ScriptWorker;
  /** Results of agents run again during a replay, held until it ends so the order stays the earlier run's. */
  private held: (() => void)[] = [];
  private slots: Slots;
  private phase = '';
  private output = 0;
  private commands = 0;
  private closed = false;
  private ending?: Promise<void>;
  private finish?: (text: string | Error) => void;
  private replay?: {
    events: JournalEvent[];
    at: number;
    ends: Map<number, Extract<JournalEvent, { t: 'end' }>>;
    order: Map<number, number>;
    waiting: Map<number, Call>;
  };
  private journalBroken = false;
  /** The last write of the record that was asked for, and the same one until it begins. */
  private lastSave: Promise<void> = Promise.resolve();
  private nextSave?: Promise<void>;
  constructor(private readonly options: WorkflowRunOptions) {
    this.traceId = options.traceId ?? newTraceId();
    const { meta } = options.prepared;
    this.view = {
      id: options.id,
      sessionId: options.sessionId,
      name: meta.name,
      description: meta.description,
      status: 'running',
      phases: meta.phases.map((phase) => ({
        title: phase.title,
        ...(phase.detail ? { detail: phase.detail } : {}),
      })),
      agents: [],
      logs: [],
      started: Date.now(),
      script: options.script,
      ...(options.previous ? { resumedFrom: options.previous.id } : {}),
    };
    this.maxConcurrent = options.maxConcurrent ?? maxWorkflowAgents();
    this.slots = new Slots(this.maxConcurrent);
    if (options.previous) {
      const ends = new Map<number, Extract<JournalEvent, { t: 'end' }>>();
      const order = new Map<number, number>();
      options.previous.events.forEach((event, at) => {
        if (event.t === 'end') {
          ends.set(event.i, event);
          order.set(event.i, at);
        }
      });
      this.replay = {
        events: options.previous.events,
        at: 0,
        ends,
        order,
        waiting: new Map(),
      };
    }
  }
  get journal(): string {
    return join(this.options.folder, 'journal.jsonl');
  }
  /** Runs the script to its end: the result as text, or the reason it failed. Aborting `signal` stops it. */
  run(signal: AbortSignal): Promise<string> {
    mkdirSync(this.options.folder, { recursive: true });
    writeFileSync(this.journal, '');
    void this.save();
    return new Promise<string>((resolve, reject) => {
      this.finish = (value) =>
        typeof value === 'string' ? resolve(value) : reject(value);
      const stop = (): void => {
        void this.end({ error: 'stopped' }, 'stopped');
      };
      if (signal.aborted) {
        stop();
        return;
      }
      signal.addEventListener('abort', stop, { once: true });
      const script = new ScriptWorker(
        this.options.prepared,
        {
          call: (id, spec) =>
            this.called(
              spec,
              (json) =>
                script.settle(id, { json: json ?? 'null' }, this.output),
              (message) => script.settle(id, { error: message }, this.output),
            ),
          phase: (title, total) => this.enterPhase(title, total),
          log: (message, code, scenario) => this.log(message, code, scenario),
          done: (json) => {
            this.outcome ??= { json };
            this.schedule();
          },
          failed: (message) => {
            this.outcome ??= { error: message };
            this.schedule();
          },
          idle: () => this.schedule(),
        },
        {
          args: this.options.args,
          sliceMs: this.options.sliceMs ?? SCRIPT_SLICE_MS,
        },
      );
      this.script = script;
      script.start();
    });
  }
  /** Stops one agent: its call gives the script null, and a relaunch runs it again. */
  stopAgent(index: number): boolean {
    const call = this.calls[index];
    if (!call || call.settled || this.closed) return false;
    call.stopped = true;
    call.abort.abort(new Error('stopped'));
    return true;
  }
  private mask(text: string): string {
    return this.options.maskCommand?.(text) ?? text;
  }
  private line(text: string, width?: number): string {
    return firstLine(text, width, this.options.cut);
  }
  /** The start of what an agent returned, on one line. */
  private preview(value: unknown): string {
    return this.line(
      this.mask(
        typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null'),
      ),
    );
  }
  private changed(): void {
    this.options.changed?.(this.view);
  }
  /** How a call that has ended came out, under the name that it has from then on. */
  private told(call: Call, how: string): void {
    this.progress(`${stepName(call.view.label, false)}: ${how}`);
  }
  private progress(line: string): void {
    this.options.progress?.(line);
  }
  private enterPhase(title: string, total?: number): void {
    this.phase = title.trim();
    this.notePhase(this.phase);
    const entry = this.view.phases.find((phase) => phase.title === this.phase);
    if (entry && total !== undefined) entry.total = total;
    if (this.phase) this.progress(`phase ${this.phase}`);
    this.changed();
  }
  private notePhase(title: string): void {
    if (title && !this.view.phases.some((phase) => phase.title === title))
      this.view.phases.push({ title });
  }
  private log(message: string, code?: unknown, scenario?: unknown): void {
    if (code) {
      this.view.logLine = this.options.messages?.(code, scenario);
      this.view.logLineZh = this.options.messages?.zh?.(code, scenario);
      this.view.logText =
        this.view.logLine || this.view.logLineZh ? message : undefined;
    }
    this.view.logs.push(message);
    try {
      mkdirSync(this.options.folder, { recursive: true });
      appendFileSync(join(this.options.folder, 'logs.txt'), message + '\n');
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.view.logs.push(
        `[logs.txt write failed at ${join(this.options.folder, 'logs.txt')}: ${why}]`,
      );
    }
    this.progress(message);
    this.changed();
  }
  private record(event: JournalEvent): void {
    // The time stands first: what an agent returned can be long
    const line = { ts: new Date().toISOString(), ...event };
    try {
      appendFileSync(this.journal, JSON.stringify(line) + '\n');
    } catch (error) {
      if (!this.journalBroken)
        this.log(
          `the journal could not be written, so this run cannot be relaunched from it: ${error instanceof Error ? error.message : String(error)}`,
        );
      this.journalBroken = true;
    }
  }
  /**
   * Writes the run's record anew. One write runs at a time and takes the run as it stands when it begins, so all
   * who ask while another is under way share the one after it: agents that end together do not queue for the disk.
   */
  private save(): Promise<void> {
    this.nextSave ??= this.lastSave = this.lastSave.then(() => {
      this.nextSave = undefined;
      return this.writeRecord();
    });
    return this.nextSave;
  }
  /** What the run keeps in its folder, for /workflows after Circle restarts and for a relaunch. */
  private async writeRecord(): Promise<void> {
    const record: RunRecord = {
      ...this.view,
      agents: this.view.agents.map(
        ({ commandPreview: _line, commandTimeout: _timeout, ...record }) =>
          record,
      ),
      scriptFile: this.options.scriptFile,
      ...(this.options.args !== undefined ? { args: this.options.args } : {}),
    };
    try {
      await replaceFile(
        join(this.options.folder, 'run.json'),
        JSON.stringify(record, null, 2) + '\n',
      );
    } catch {
      /* The run goes on; only its record is not up to date. */
    }
  }
  private checkStringOptions(
    caller: string,
    options: Record<string, unknown>,
    keys: readonly string[],
    refuse: (message: string) => void,
  ): boolean {
    for (const key of keys) {
      if (options[key] !== undefined && typeof options[key] !== 'string') {
        refuse(`${caller}() option ${key} must be a string`);
        return false;
      }
    }
    return true;
  }
  private called(
    spec: string,
    resolve: (json?: string) => void,
    reject: (message: string) => void,
  ): void {
    if (this.closed || this.outcome) return;
    let parsed: {
      prompt: string;
      command?: unknown;
      options: Record<string, unknown>;
    };
    try {
      parsed = JSON.parse(spec);
    } catch {
      this.rejections.push({ message: 'agent() could not be read', reject });
      return;
    }
    const options = parsed.options ?? {};
    const refuse = (message: string): void => {
      this.rejections.push({ message, reject });
    };
    const text = (key: string): string | undefined =>
      typeof options[key] === 'string' && (options[key] as string).trim()
        ? (options[key] as string).trim()
        : undefined;
    if (parsed.command !== undefined)
      return this.calledCommand(parsed.command, options, text, refuse, {
        resolve,
        reject,
      });
    if (
      !this.checkStringOptions(
        'agent',
        options,
        [
          'label',
          'phase',
          'model',
          'effort',
          'agentType',
          'isolation',
          'continue',
        ],
        refuse,
      )
    )
      return;
    for (const key of ['stallMs', 'maxDurationMs']) {
      const ms = options[key];
      if (
        ms !== undefined &&
        (typeof ms !== 'number' ||
          !Number.isInteger(ms) ||
          ms < 1 ||
          ms > LONGEST_TIMER_MS)
      )
        return refuse(
          `agent() option ${key} must be a whole number of milliseconds from 1 to ${LONGEST_TIMER_MS}; it was ${JSON.stringify(ms)}`,
        );
    }
    const effort = text('effort');
    if (effort && !(EFFORT_LEVELS as readonly string[]).includes(effort))
      return refuse(
        `agent() option effort must be one of ${EFFORT_LEVELS.join(', ')}`,
      );
    if (text('isolation'))
      return refuse(
        `agent() option isolation: '${text('isolation')}' is not supported in Circle yet; agents work in the workspace`,
      );
    const schema = options.schema as Record<string, unknown> | undefined;
    if (schema !== undefined) {
      const why = schemaContradiction(schema);
      if (why) return refuse(why);
    }
    const agentType = text('agentType');
    if (agentType) {
      const why = this.options.checkAgentType?.(agentType);
      if (why) return refuse(why);
    }
    const index = this.calls.length;
    const phase = text('phase') ?? this.phase;
    this.notePhase(phase);
    // Masked before it is cut: the start of a secret's value would be no value to mask any more
    const label = text('label') ?? this.line(this.mask(parsed.prompt), 60);
    const request: AgentRequest = {
      index,
      prompt: parsed.prompt,
      label,
      send:
        1 +
        this.calls.filter(
          ({ request }) =>
            request.command === undefined &&
            request.phase === phase &&
            request.label === label,
        ).length,
      phase,
      ...(schema ? { schema } : {}),
      ...(text('model') ? { model: text('model') } : {}),
      ...(text('effort') ? { effort: text('effort') } : {}),
      ...(agentType ? { agentType } : {}),
      ...(text('continue') ? { continue: text('continue') } : {}),
      ...(typeof options.maxDurationMs === 'number'
        ? { maxDurationMs: options.maxDurationMs }
        : {}),
    };
    // What decides whether a relaunch may hand back the saved result: what the agent is asked and how
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          request.prompt,
          request.schema ?? null,
          request.model ?? null,
          request.effort ?? null,
          request.agentType ?? null,
          ...(request.maxDurationMs === undefined
            ? []
            : [request.maxDurationMs]),
          ...(request.continue === undefined
            ? []
            : ['continue', request.continue]),
        ]),
      )
      .digest('hex');
    this.issue(
      request,
      key,
      (options.stallMs as number | undefined) ?? this.stallMs(),
      { resolve, reject },
    );
  }
  private calledCommand(
    command: unknown,
    options: Record<string, unknown>,
    text: (key: string) => string | undefined,
    refuse: (message: string) => void,
    ends: Pick<Call, 'resolve' | 'reject'>,
  ): void {
    if (typeof command !== 'string' || !command.trim())
      return refuse(
        'execute() takes the command as its first argument, a string',
      );
    if (
      !this.checkStringOptions('execute', options, ['label', 'phase'], refuse)
    )
      return;
    const timeout = options.timeout;
    if (
      timeout !== undefined &&
      !(
        typeof timeout === 'number' &&
        Number.isInteger(timeout) &&
        timeout >= 1 &&
        timeout <= MAX_COMMAND_SECONDS
      )
    )
      return refuse(
        `execute() option timeout must be a whole number of seconds from 1 to ${MAX_COMMAND_SECONDS}`,
      );
    if (!this.options.commandRunner)
      return refuse('execute() is not available in this run');
    const index = this.calls.length;
    const phase = text('phase') ?? this.phase;
    this.notePhase(phase);
    const custom = text('label');
    const masked = this.mask(command);
    const label = custom ?? '$ ' + this.line(masked, 58);
    const mask = (text: string): string => this.mask(text);
    const display =
      custom !== undefined
        ? workflowLabelText(mask(custom))
        : '$ ' + this.line(workflowCommandLabel(masked, mask), 58);
    const request: AgentRequest = {
      index,
      prompt: '',
      label,
      send: 1,
      phase,
      command,
      timeout: (timeout as number | undefined) ?? COMMAND_SECONDS,
    };
    const key = createHash('sha256')
      .update(JSON.stringify(['command', command, request.timeout]))
      .digest('hex');
    this.commands++;
    this.issue(request, key, this.stallMs(), ends, {
      label: display,
      preview: workflowCommandPreview(masked, mask),
    });
  }
  private issue(
    request: AgentRequest,
    key: string,
    stallMs: number,
    ends: Pick<Call, 'resolve' | 'reject'>,
    command?: { label: string; preview: string },
  ): void {
    const view: WorkflowAgentView = {
      index: request.index,
      label: command?.label ?? request.label,
      phase: request.phase,
      state: 'queued',
      attempt: 0,
      endings: [],
      tokens: 0,
      ...(command !== undefined
        ? {
            command: true as const,
            commandPreview: command.preview,
            commandTimeout: request.timeout ?? COMMAND_SECONDS,
          }
        : {}),
    };
    this.view.agents.push(view);
    const call: Call = {
      index: request.index,
      key,
      request,
      stallMs,
      ...ends,
      view,
      abort: new AbortController(),
    };
    this.calls.push(call);
    this.issued.push(call);
  }
  private stallMs(): number {
    return this.options.stallMs ?? agentStallMs();
  }
  /** Hands something to the script, which runs until it waits again; `schedule` goes on once it does. */
  private deliver<T>(target: (value: T) => void, value: T): void {
    if (!this.closed) target(value);
  }
  /**
   * Whenever the script waits: refusals go back, a relaunch replays what it can, and every other call starts.
   * Anything handed to the script is followed by a wait for it to wait again, so each step of a replay sees
   * the calls the step before it led to, in the order the script made them.
   */
  private schedule(): void {
    for (;;) {
      if (this.closed) return;
      if (this.outcome) {
        void this.end(this.outcome);
        return;
      }
      if (this.script?.running) return;
      const refused = this.rejections.shift();
      if (refused) {
        this.deliver(refused.reject, refused.message);
        continue;
      }
      if (this.replay && this.replayStep()) continue;
      const held = this.held.shift();
      if (held) {
        held();
        continue;
      }
      const call = this.issued.shift();
      if (!call) return;
      this.record({
        t: 'start',
        i: call.index,
        key: call.key,
        label: call.view.label,
      });
      this.startLive(call);
    }
  }
  /** One step of a relaunch's replay; false once it has ended. */
  private replayStep(): boolean {
    const replay = this.replay!;
    const event = replay.events[replay.at];
    if (!event) return this.endReplay();
    if (event.t === 'start') {
      const call = this.issued[0];
      // The script is not where the earlier run was: from here on everything runs
      if (!call || call.index !== event.i || call.key !== event.key)
        return this.endReplay();
      this.issued.shift();
      replay.at++;
      this.record({
        t: 'start',
        i: call.index,
        key: call.key,
        label: call.view.label,
      });
      const before = replay.ends.get(event.i);
      if (before?.status === 'done') {
        call.cached = { result: before.result };
        const earlier = this.options.previous?.agents[call.index];
        if (earlier?.session) call.view.session = earlier.session;
        replay.waiting.set(call.index, call);
        return true;
      }
      this.startLive(call);
      // A failed agent runs again, and so does every agent started after it
      if (before?.status === 'failed') return this.endReplay();
      return true;
    }
    replay.at++;
    const call = replay.waiting.get(event.i);
    if (call) {
      replay.waiting.delete(event.i);
      this.handBack(call);
    }
    return true;
  }
  /** The replay ends: saved results not handed back yet go back now, in the order they came then. */
  private endReplay(): false {
    const replay = this.replay!;
    this.replay = undefined;
    const waiting = [...replay.waiting.values()].sort(
      (a, b) =>
        (replay.order.get(a.index) ?? 0) - (replay.order.get(b.index) ?? 0),
    );
    for (const call of waiting) {
      if (this.closed || this.outcome) break;
      this.handBack(call);
    }
    return false;
  }
  /** A call has ended. An agent's end goes into the record at once; a command's with the next agent's. */
  private settled(call: Call): void {
    call.settled = true;
    if (!call.view.command) void this.save();
  }
  /** A saved result goes back to the script as the earlier run's agent returned it. */
  private handBack(call: Call): void {
    const result = call.cached?.result;
    this.settled(call);
    call.view.state = 'cached';
    call.view.result = this.preview(result ?? null);
    this.record({ t: 'end', i: call.index, status: 'done', result });
    this.told(call, 'saved result');
    this.changed();
    this.deliver(call.resolve, JSON.stringify(result ?? null));
  }
  private startLive(call: Call): void {
    this.changed();
    call.live = this.runLive(call);
  }
  private async runLive(call: Call): Promise<void> {
    let placed = false;
    let cancelDeadline: (() => void) | undefined;
    let outcome:
      { value: unknown } | { nothing: string } | { error: string } | undefined;
    try {
      // A command takes no agent's place, so it runs while every place is taken
      if (call.request.command === undefined) {
        await this.slots.take(call.abort.signal);
        placed = true;
      }
      call.view.state = 'running';
      call.view.started = Date.now();
      this.progress(`${call.view.label}: started`);
      this.changed();
      const duration = call.request.maxDurationMs;
      if (duration !== undefined) {
        cancelDeadline = (this.options.timer ?? realStallTimer)(
          duration,
          () => {
            call.abort.abort(new Error('agent exceeded maxDurationMs'));
          },
        );
      }
      const value = await this.attempts(call);
      call.abort.signal.throwIfAborted();
      outcome = { value };
    } catch (error) {
      if (this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      outcome = call.stopped
        ? { nothing: 'stopped' }
        : error instanceof AgentCallError
          ? { error: message }
          : // An error that ended the agent, such as its model failing after its retries: its result is null
            { nothing: message };
    } finally {
      cancelDeadline?.();
      if (placed) this.slots.give();
    }
    if (this.closed) return;
    const done = outcome;
    // While a relaunch replays, a result of an agent run again waits, so the earlier order holds
    if (this.replay) {
      this.held.push(() => this.settleLive(call, done));
      return;
    }
    this.settleLive(call, done);
    this.schedule();
  }
  /** A live agent's call ends: the journal, the view and the script hear of it. */
  private settleLive(
    call: Call,
    outcome: { value: unknown } | { nothing: string } | { error: string },
  ): void {
    this.settled(call);
    call.view.ended = Date.now();
    if ('value' in outcome) {
      call.view.state = 'done';
      call.view.result = this.preview(outcome.value);
      this.record({
        t: 'end',
        i: call.index,
        status: 'done',
        result: outcome.value,
      });
      this.told(call, 'done');
      this.changed();
      this.deliver(call.resolve, JSON.stringify(outcome.value ?? null));
    } else if ('nothing' in outcome) {
      call.view.state = call.stopped ? 'stopped' : 'failed';
      call.view.error = outcome.nothing;
      this.record({
        t: 'end',
        i: call.index,
        status: 'failed',
        result: null,
        error: outcome.nothing,
      });
      this.told(call, outcome.nothing);
      this.changed();
      this.deliver(call.resolve, 'null');
    } else {
      call.view.state = 'failed';
      call.view.error = outcome.error;
      this.record({
        t: 'end',
        i: call.index,
        status: 'failed',
        error: outcome.error,
      });
      this.told(call, outcome.error);
      this.changed();
      this.deliver(call.reject, outcome.error);
    }
  }
  /** One agent's attempts: a stalled one starts over without its transcript, five times at most. */
  private async attempts(call: Call): Promise<unknown> {
    if (call.request.command !== undefined) {
      call.view.attempt = 1;
      this.changed();
      try {
        return await this.options.commandRunner!(
          call.request,
          call.abort.signal,
        );
      } catch (error) {
        // A command that did not run rejects the script's call: it never gives null
        if (this.closed || call.stopped || error instanceof AgentCallError)
          throw error;
        throw new AgentCallError(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    const endings: string[] = [];
    const structured = { used: 0, limit: structuredOutputAttempts() };
    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      const signal = AbortSignal.any([call.abort.signal, controller.signal]);
      let stalled = false;
      const activity = silenceWatch(
        call.stallMs,
        this.options.timer ?? realStallTimer,
        () => {
          stalled = true;
          controller.abort(new Error('stalled'));
        },
      );
      call.view.attempt = attempt;
      this.changed();
      try {
        const value = await this.options.runner(call.request, {
          signal,
          attempt,
          structured,
          activity: (kind) => {
            if (!signal.aborted) activity(kind);
          },
          session: (id) => {
            call.view.session = id;
            this.changed();
          },
          tokens: (input, output) => {
            call.view.tokens += input + output;
            this.output += output;
            this.changed();
          },
        });
        signal.throwIfAborted();
        return value;
      } catch (error) {
        if (this.closed || call.stopped || call.abort.signal.aborted)
          throw error;
        const ending = stalled
          ? 'stalled'
          : lostReply(error)
            ? 'lost its reply'
            : undefined;
        if (!ending) throw error;
        endings.push(ending);
        call.view.endings = [...endings];
        if (attempt >= AGENT_ATTEMPTS) {
          const kinds = new Set(endings);
          throw new AgentCallError(
            kinds.size > 1
              ? `agent abandoned after ${AGENT_ATTEMPTS} attempts: ${endings.join(', ')}`
              : ending === 'stalled'
                ? `agent stalled on all ${AGENT_ATTEMPTS} attempts`
                : `agent lost its reply on all ${AGENT_ATTEMPTS} attempts`,
          );
        }
        this.progress(
          `${call.view.label}: attempt ${attempt} ${ending}, starting it again`,
        );
      } finally {
        activity('end');
      }
    }
  }
  /** The script ended, or the run was stopped: agents still going stop, and the run settles. */
  private end(
    outcome: { json?: string } | { error: string },
    status?: WorkflowRunView['status'],
  ): Promise<void> {
    if (this.ending) return this.ending;
    this.ending = (async () => {
      this.closed = true;
      this.script?.end();
      const going = this.calls.filter((call) => !call.settled);
      for (const call of going) call.abort.abort(new Error('run ended'));
      if (going.length && !status)
        this.progress(
          `${going.length} ${going.length === 1 ? 'agent' : 'agents'} the script did not wait for ${going.length === 1 ? 'was' : 'were'} stopped`,
        );
      await Promise.allSettled(going.map((call) => call.live));
      for (const call of going) {
        call.view.state = 'stopped';
        call.view.ended ??= Date.now();
      }
      this.view.ended = Date.now();
      let result: string | Error;
      if ('error' in outcome) {
        this.view.status = status ?? 'failed';
        // A stopped run says so in its state; a failed one says why
        if (!status) this.view.error = outcome.error;
        result = new Error(outcome.error);
      } else {
        this.view.status = 'done';
        const value =
          outcome.json === undefined ? undefined : JSON.parse(outcome.json);
        result =
          value === undefined
            ? '(the workflow returned nothing)'
            : asText(value) || '(the workflow returned an empty text)';
        try {
          writeFileSync(join(this.options.folder, 'result.txt'), result);
        } catch {
          /* The notice carries the result itself. */
        }
      }
      await this.save();
      this.changed();
      this.finish?.(result);
    })();
    return this.ending;
  }
}

/** The phase a run is in: that of its last agent still running or waiting, else of its last agent. */
export function workflowPhaseNow(view: WorkflowRunView): string {
  return (
    view.agents.findLast(
      (agent) => agent.state === 'running' || agent.state === 'queued',
    )?.phase ??
    view.agents.at(-1)?.phase ??
    ''
  );
}
/** How many of a run's agents are in one of these states. Its commands are not counted. */
const countAgents = (
  view: WorkflowRunView,
  ...states: WorkflowAgentView['state'][]
): number =>
  view.agents.filter((agent) => !agent.command && states.includes(agent.state))
    .length;
/** How many of a run's agents handed back a result, and how many ended `without` one: they failed or were stopped. */
export const workflowReturns = (
  view: WorkflowRunView,
): { returned: number; without: number } => ({
  returned: countAgents(view, 'done', 'cached'),
  without: countAgents(view, 'failed', 'stopped'),
});
/** One line for the run list and a job's activity: the phase it is in and how its agents stand. */
export function workflowSummary(view: WorkflowRunView): string {
  const running = countAgents(view, 'running');
  const waiting = countAgents(view, 'queued');
  const { returned: done, without: failed } = workflowReturns(view);
  const phase = workflowPhaseNow(view);
  return (
    [
      phase,
      running ? `${running} running` : '',
      waiting ? `${waiting} waiting` : '',
      done ? `${done} done` : '',
      failed ? `${failed} failed` : '',
    ]
      .filter(Boolean)
      .join(' · ') || 'starting'
  );
}
/** How one phase of a run stands. */
export interface WorkflowPhaseStand {
  title: string;
  detail?: string;
  /** Its agents as a display lists them: every agent, and a command only while it waits, runs or has failed. */
  agents: WorkflowAgentView[];
  running: number;
  waiting: number;
  done: number;
  failed: number;
  /** How many it will run: what the script said, or what has started when that is more. */
  total: number;
}
/** A run's phases, those `meta` lists first and then any other its agents named, each with how its agents stand. */
export function workflowPhases(view: WorkflowRunView): WorkflowPhaseStand[] {
  const groups = new Map<string, WorkflowPhaseStand>();
  const group = (
    title: string,
    detail?: string,
    total = 0,
  ): WorkflowPhaseStand => {
    let row = groups.get(title);
    if (!row) {
      row = {
        title,
        ...(detail ? { detail } : {}),
        total,
        agents: [],
        running: 0,
        waiting: 0,
        done: 0,
        failed: 0,
      };
      groups.set(title, row);
    }
    return row;
  };
  for (const phase of view.phases)
    group(phase.title, phase.detail, phase.total);
  for (const agent of view.agents) {
    const row = group(agent.phase);
    if (agent.command && !['running', 'queued', 'failed'].includes(agent.state))
      continue;
    row.agents.push(agent);
    row.total = Math.max(row.total, row.agents.length);
    switch (agent.state) {
      case 'running':
        row.running++;
        break;
      case 'queued':
        row.waiting++;
        break;
      case 'done':
      case 'cached':
        row.done++;
        break;
      case 'failed':
      case 'stopped':
        row.failed++;
        break;
    }
  }
  return [...groups.values()];
}
/** The run in numbers: the agents done, of those it will run as far as its script said. */
export function workflowProgress(
  view: WorkflowRunView,
  phases = workflowPhases(view),
): {
  done: number;
  total: number;
  running: number;
  waiting: number;
  failed: number;
} {
  const sum = (key: 'done' | 'total' | 'running' | 'waiting' | 'failed') =>
    phases.reduce((all, phase) => all + phase[key], 0);
  return {
    done: sum('done'),
    total: sum('total'),
    running: sum('running'),
    waiting: sum('waiting'),
    failed: sum('failed'),
  };
}
export function workflowArgs(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
  const parsed = parseToolInput(value);
  return parsed !== null && typeof parsed === 'object' ? parsed : value;
}
/** A run's id: `w` and eight hexadecimal digits, the folder its files are kept in. */
export const RUN_ID = /^w[0-9a-f]{8}$/;
/** Whether a name is one a workflow can have. */
export const workflowName = (name: string): boolean =>
  WORKFLOW_NAME.test(name) ||
  /^[A-Za-z0-9._-]+:[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name);
/** Whether a run folder exists for an id. */
export const runExists = (root: string, id: string): boolean =>
  RUN_ID.test(id) && existsSync(join(root, id, 'run.json'));

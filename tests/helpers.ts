import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import os, { tmpdir } from 'node:os';
import { loopbackEvidence } from './browser-port.mjs';
import type { AgentRuntime, RuntimeOptions } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import type { ModelRequest, ModelResponse } from '../src/types.js';
import { Watch } from '../src/watch.js';
interface TestContext {
  after(fn: () => void | Promise<void>): void;
  /** By its cleanup, node:test's own context says whether the test failed. */
  readonly passed?: boolean;
  diagnostic?(message: string): void;
}
interface Resources {
  roots: string[];
  cleanup: (() => void | Promise<void>)[];
  userHome?: string;
}
const resources = new WeakMap<TestContext, Resources>();
function owned(t: TestContext): Resources {
  let state = resources.get(t);
  if (!state) {
    state = { roots: [], cleanup: [] };
    resources.set(t, state);
    t.after(async () => {
      const errors: unknown[] = [];
      for (const cleanup of state!.cleanup.reverse()) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      for (const root of state!.roots.reverse()) {
        try {
          // Let process close callbacks run while Windows releases a killed child's folder.
          await rm(root, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length)
        throw new AggregateError(errors, 'test resource cleanup failed');
    });
  }
  return state;
}
export function scratch(
  t: TestContext,
  prefix = 'circle-test-',
  parent = tmpdir(),
): string {
  // Under the name the system resolves it to. A temporary folder can be reached through another name (an 8.3 short
  // name on Windows, a link on macOS), the code under test names a folder as the system resolves it, and a test
  // compares the two.
  const root = realpathSync.native(mkdtempSync(join(parent, prefix)));
  owned(t).roots.push(root);
  return root;
}
function canonicalOrResolved(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  while (true) {
    try {
      return missing.length
        ? join(realpathSync.native(current), ...missing.reverse())
        : realpathSync.native(current);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(relative(parent, current));
      current = parent;
    }
  }
}
/**
 * Outermost folder whose instruction files a test runtime may read for `workspace`.
 * When `workspace` sits inside the system temporary folder (or `CIRCLE_TEST_SHORT_NAME_TEMP`),
 * returns the top-most directory strictly inside that temporary folder that contains `workspace`,
 * keeping ancestor instruction files inside the test's scratch root while blocking `%TEMP%`, the
 * user profile, and `/`.
 */
export function instructionCeilingFor(workspace: string): string {
  const target = canonicalOrResolved(workspace);
  // Check the deepest temp root first so a nested CIRCLE_TEST_SHORT_NAME_TEMP inside tmpdir()
  // (or vice versa) stops at the inner test scratch folder rather than the outer temp root.
  const tempRoots = [
    ...new Set(
      [tmpdir(), process.env.CIRCLE_TEST_SHORT_NAME_TEMP]
        .filter((value): value is string => Boolean(value))
        .map(canonicalOrResolved),
    ),
  ].sort((a, b) => b.length - a.length);
  for (const root of tempRoots) {
    const rel = relative(root, target);
    if (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !isAbsolute(rel)
    ) {
      const first = rel.split(sep)[0];
      if (first && first !== '..') return join(root, first);
    }
  }
  return target;
}
/** An empty user home folder owned by this test, cached so every runtime in it shares one. */
export function isolatedUserHome(t: TestContext): string {
  const state = owned(t);
  return (state.userHome ??= scratch(t, 'circle-user-home-'));
}
/**
 * Fills in `userHome` and `instructionCeiling` unless the caller supplied them explicitly,
 * isolating the runtime from the developer's real home directory and outer instruction files.
 */
export function isolatedRuntimeOptions<T extends RuntimeOptions>(
  t: TestContext,
  options: T,
): T {
  return {
    ...options,
    userHome: options.userHome ?? isolatedUserHome(t),
    instructionCeiling:
      options.instructionCeiling ?? instructionCeilingFor(options.workspace),
  };
}
export function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
export function cleanup(
  t: TestContext,
  action: () => void | Promise<void>,
): void {
  owned(t).cleanup.push(action);
}

/** For the rest of the test the computer was started `days` ago. */
export function startedDaysAgo(t: TestContext, days: number): void {
  const { uptime } = os;
  const set = (value: typeof uptime) => {
    os.uptime = value;
    syncBuiltinESMExports();
  };
  set(() => days * 86_400);
  cleanup(t, () => set(uptime));
}

/**
 * Poll until `predicate` holds; a test waits on state instead of a fixed sleep.
 * The timeout only bounds a failure, so keep it well above the expected time.
 * A label given as a function is read on failure, so it can show the state the
 * wait saw last. An aborted `signal` ends the wait with its reason.
 */
export async function until(
  predicate: () => boolean | Promise<boolean>,
  {
    timeout = 5000,
    label = 'the expected state',
    signal,
  }: {
    timeout?: number;
    label?: string | (() => string);
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline)
      throw new Error(
        `timed out after ${timeout} ms waiting for ${typeof label === 'function' ? label() : label}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
/**
 * Waits without a deadline of their own, which a busy machine makes longer and never wrong.
 * `when(holds)` looks at once, and again after everything that `happened` is told of (an event of
 * a runtime, a request to its model, a frame drawn), as soon as what that set off has run. The
 * test runner ends a test that hangs. `over` says why nothing more can happen, when it cannot: a
 * wait that is still open then fails at once with that.
 */
export function waits(over: () => string | undefined = () => undefined) {
  const looks = new Set<() => void>();
  return {
    happened: (): void => {
      setImmediate(() => {
        for (const look of [...looks]) look();
      });
    },
    when: (holds: () => boolean): Promise<void> =>
      new Promise((resolve, reject) => {
        const open = (): boolean => {
          if (!holds()) return true;
          looks.delete(look);
          resolve();
          return false;
        };
        const look = (): void => {
          const why = open() && over();
          if (!why) return;
          looks.delete(look);
          reject(new Error(`${why}, and this does not hold: ${holds}`));
        };
        looks.add(look);
        open();
      }),
  };
}
/** Tells of each request to a scripted model, once the model has it. */
export function onRequest(model: ScriptedModel, happened: () => void): void {
  const complete = model.complete.bind(model);
  model.complete = (request) => {
    const reply = complete(request);
    happened();
    return reply;
  };
}
/** `when` for a runtime with a scripted model: it looks after each event and each request. */
export function follow(runtime: AgentRuntime, model: ScriptedModel) {
  const { happened, when } = waits(() =>
    runtime.busy ||
    runtime.hasSessionAutomation ||
    runtime.jobs.list(runtime.session.id).some((j) => j.status === 'running')
      ? undefined
      : `nothing goes on, the goal is ${JSON.stringify(runtime.goal)}`,
  );
  runtime.bus.subscribe(happened);
  onRequest(model, happened);
  return when;
}
/**
 * Lets begin what is due. A goal or a loop starts its next step with a timer of 0 ms, and timers of
 * one length run in the order they were set, so after this one that step is under way.
 */
export const dueTimers = (): Promise<void> =>
  new Promise((done) => setTimeout(done, 0));
/** Nothing goes on in a conversation, and no goal or loop is left that could start something. */
export async function rests(runtime: AgentRuntime): Promise<void> {
  await dueTimers();
  assert.equal(runtime.busy, false, 'a turn runs');
  assert.equal(runtime.hasSessionAutomation, false, 'a turn can follow');
}
/** A background job of the model's that ends when the returned function is called. */
export function job(runtime: AgentRuntime, title: string): () => void {
  let ended = false;
  runtime.jobs.startWatch(
    new Watch(title, () => (ended ? 'ok' : null), { interval_s: 0.01 }),
    { sessionId: runtime.session.id, startedBy: 'model' },
  );
  return () => {
    ended = true;
  };
}
/** The process ids a fixture wrote as one line, or undefined until the line is complete. */
export function writtenPids(path: string): number[] | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  const pids = text.trim().split(' ').map(Number);
  // One that is no id would count as ready here and as gone in processGone
  return text.endsWith('\n') &&
    pids.every((pid) => Number.isInteger(pid) && pid > 0)
    ? pids
    : undefined;
}
/** Whether no process has this id any more (signal 0 checks, on Windows too). */
export function processGone(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return true;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw error;
  }
}
/**
 * Whether a process runs no more: gone, exited and not yet reaped (Z), or exiting (E in
 * BSD ps). A process a shell forked is reaped by the system once the shell has gone, not
 * by Circle, so signal 0 can still find it for a while after it was killed (#416).
 */
export function processEnded(pid: number): boolean {
  if (processGone(pid)) return true;
  if (process.platform === 'win32') return false;
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
    encoding: 'utf8',
  }).stdout.trim();
  return state === '' || state.startsWith('Z') || state.includes('E');
}

/** Register before clients connect; only this test's server and its sockets are closed. */
export function cleanupServer(
  t: TestContext,
  server: HttpServer | HttpsServer,
): void {
  const sockets = new Set<Socket>();
  function disconnected(this: Socket) {
    sockets.delete(this);
  }
  const connected = (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', disconnected);
  };
  server.on('connection', connected);
  cleanup(t, async () => {
    // A failed test says what its server saw of the browser, if a browser opened it.
    if (t.passed === false)
      for (const evidence of loopbackEvidence(server))
        t.diagnostic?.(JSON.stringify({ loopback: evidence }));
    const errors: unknown[] = [];
    const stopped = new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (
          error == null ||
          (error as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING'
        )
          resolve();
        else reject(error);
      });
    });
    // Observe a synchronous close failure while still attempting every owned socket.
    void stopped.catch(() => {});
    try {
      try {
        server.closeAllConnections();
      } catch (error) {
        errors.push(error);
      }
      // Include raw connections, such as upgrades and unfinished TLS handshakes.
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        await stopped;
      } catch (error) {
        errors.push(error);
      }
    } finally {
      server.off('connection', connected);
      for (const socket of sockets) socket.off('close', disconnected);
      sockets.clear();
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(errors, 'owned test server cleanup failed');
  });
}

/** A real descendant waits for permission to write, independent of scheduling delay. */
export async function cancellationFixture(t: TestContext, root: string) {
  const token = crypto.randomUUID();
  let connection: Socket | undefined;
  let ready!: (identity: { pid: number; parentPid: number }) => void;
  const started = new Promise<{ pid: number; parentPid: number }>((resolve) => {
    ready = resolve;
  });
  let finish!: (outcome: 'closed' | 'wrote') => void;
  const finished = new Promise<'closed' | 'wrote'>((resolve) => {
    finish = resolve;
  });
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => {
      sockets.delete(socket);
      if (socket === connection) finish('closed');
    });
    let input = '';
    socket.on('data', (chunk) => {
      input += chunk.toString();
      for (let end; (end = input.indexOf('\n')) >= 0;) {
        const line = input.slice(0, end);
        input = input.slice(end + 1);
        const message = JSON.parse(line);
        if (message.token !== token) {
          socket.destroy();
          return;
        }
        if (message.kind === 'ready') {
          connection = socket;
          ready({ pid: message.pid, parentPid: message.parentPid });
        } else if (socket === connection && message.kind === 'wrote')
          finish('wrote');
      }
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw Error('no fixture address');
  let closed: Promise<void> | undefined;
  const close = () =>
    (closed ??= new Promise<void>((done) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    }));
  cleanup(t, close);
  writeFileSync(
    join(root, 'grandchild.cjs'),
    `const fs=require('node:fs'),net=require('node:net');
const token=${JSON.stringify(token)};
const socket=net.connect(${address.port},'127.0.0.1',()=>{
  fs.writeFileSync('started','yes');
  socket.write(JSON.stringify({token,kind:'ready',pid:process.pid,parentPid:process.ppid})+'\\n');
});
let input='';
socket.on('data',chunk=>{
  input+=chunk.toString();
  if(!input.includes('\\n'))return;
  if(input.trim()!==token)process.exit(1);
  fs.writeFileSync('late','bad');
  socket.end(JSON.stringify({token,kind:'wrote'})+'\\n');
});
socket.on('error',()=>process.exit(1));
socket.on('close',()=>process.exit(0));`,
  );
  writeFileSync(
    join(root, 'parent.cjs'),
    "const child=require('node:child_process').spawn(process.execPath,['grandchild.cjs'],{stdio:'ignore'});child.on('error',()=>process.exit(1));child.on('exit',code=>process.exit(code??1));",
  );
  async function bounded<T>(promise: Promise<T>, stage: string): Promise<T> {
    let timer!: NodeJS.Timeout;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(Error(`cancellation fixture ${stage} timed out`)),
            10000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    command: `"${process.execPath}" "${join(root, 'parent.cjs')}"`,
    ready: () => bounded(started, 'readiness'),
    exited: <T>(running: Promise<T>) => bounded(running, 'process exit'),
    async release() {
      if (!connection) throw Error('fixture is not ready');
      if (!connection.destroyed) connection.write(token + '\n');
      return bounded(finished, 'write or exit');
    },
    close,
  };
}

/** A reply for `modelByAsker`: as written, or worked out from the request. */
export type AskerReply =
  | ModelResponse
  | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);
/** Whether a request comes from the asker given this message: the conversation's prompt, or a subagent's task. */
export function askedBy(
  request: Pick<ModelRequest, 'messages'>,
  key: string,
): boolean {
  return request.messages.some(
    (message) => message.role === 'user' && message.content === key,
  );
}
/**
 * One scripted model for a conversation and its subagents. Each asker, known by a message it was given, takes its
 * own replies in order, whoever asks first; a request no asker claims fails the test.
 */
export function modelByAsker(
  routes: Record<string, AskerReply[]>,
): ScriptedModel {
  const queues = new Map(
    Object.entries(routes).map(([key, replies]) => [key, [...replies]]),
  );
  const total = [...queues.values()].reduce(
    (sum, replies) => sum + replies.length,
    0,
  );
  return new ScriptedModel(
    Array.from({ length: total }, () => async (request: ModelRequest) => {
      const key = [...queues.keys()].find((key) => askedBy(request, key));
      if (key === undefined)
        throw new Error(
          `no asker for this request: ${JSON.stringify(request.messages.map((message) => message.content)).slice(0, 300)}`,
        );
      const next = queues.get(key)!.shift();
      if (!next) throw new Error(`no reply left for ${key}`);
      return typeof next === 'function' ? next(request) : next;
    }),
  );
}
/** A server's `mcpServers` entry from a connection as the MCP loader takes it: its transport as the entry's type. */
export function entryOf(connection: {
  name?: string;
  transport?: string;
  [key: string]: unknown;
}): Record<string, unknown> {
  const { name: _name, transport, ...rest } = connection;
  return { ...(transport ? { type: transport } : {}), ...rest };
}
/** An `mcpServers` object of these connections, each under its name. */
export function serversOf(
  ...connections: { name: string; transport?: string; [key: string]: unknown }[]
): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    connections.map((connection) => [connection.name, entryOf(connection)]),
  );
}
/**
 * A scripted model's summary under headings a summary is asked for: an answer of the
 * conversation's own without them is taken for no summary.
 */
export const summaryOf = (text: string): string =>
  `## Goal\n${text}\n\n## Progress\nnone\n\n## Open tasks\nnone`;

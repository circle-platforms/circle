// What a compaction does to the device terminals of its conversation: nothing. They live in
// the main process, under the conversation's id, and a compaction runs in the runtime and
// writes a summary and a history file. terminal-runtime.test.ts holds the manual compaction
// that succeeds or fails; these are the others a person meets: the automatic one, the
// model's own, one stopped half way, one running while another conversation is open, and
// a runtime that starts again on the same data. Each ends with the terminal in use.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeController } from '../src/runtime-controller.ts';
import type {
  RuntimeCommandName,
  RuntimeUpdate,
} from '../src/runtime-protocol.ts';
import type { TerminalPort } from '../../../src/terminal/tools.ts';
import { TerminalSessions } from '../../../src/terminal/sessions.ts';
import type { TerminalTransport } from '../../../src/terminal/transport.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import type { AgentRuntime } from '../../../src/runtime.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import type { Message, ModelRequest } from '../../../src/types.ts';

async function until(check: () => boolean, description: string) {
  const end = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > end) throw Error(`timed out: ${description}`);
    await delay(10);
  }
}

const assistant = (
  content: string,
  calls?: Message['tool_calls'],
): Message => ({
  id: randomUUID(),
  role: 'assistant',
  content,
  tool_calls: calls,
});

// A summary under the headings the compaction asks for
const SUMMARY =
  '## Goal\ncompact summary\n\n## Progress\nnone\n\n## Open tasks\nnone';
const connect = (id: string) => ({
  message: assistant('', [
    {
      id,
      name: 'terminal_connect',
      args: { host: '192.0.2.1', user: 'synthetic' },
    },
  ]),
});
const call = (
  id: string,
  name: string,
  args: Record<string, unknown> = {},
) => ({
  message: assistant('', [{ id, name, args }]),
});
const said = (text: string) => ({ message: assistant(text) });

/**
 * The main process: the one TerminalSessions of the window, which the runtime's requests
 * reach. It counts every way a conversation's terminals can be let go.
 */
function mainProcess(t: TestContext) {
  const released: string[] = [];
  const typed: string[] = [];
  let cut = 0;
  const sessions = new TerminalSessions({
    connectors: {
      ssh: async () => {
        let receive: ((bytes: Buffer) => void) | undefined;
        const transport: TerminalTransport = {
          onData: (handler) => {
            receive = handler;
          },
          onEnd: () => {},
          write: (bytes) => {
            typed.push(Buffer.from(bytes).toString());
            receive?.(Buffer.from('ok\r\n'));
          },
          resize: () => {},
          close: () => {
            cut++;
          },
        };
        return { transport };
      },
      telnet: async () => {
        throw Error('unexpected telnet connection');
      },
    },
    profiles: () => [],
    secret: () => '',
    keyFile: (path) => path,
    onChange: () => {},
  });
  const release = sessions.releaseSession.bind(sessions);
  sessions.releaseSession = (conversation) => {
    released.push(`release ${conversation}`);
    release(conversation);
  };
  const close = sessions.close.bind(sessions);
  sessions.close = () => {
    released.push('close');
    close();
  };
  t.after(() => close());
  const port: TerminalPort = {
    async request(sessionId, action, args, signal) {
      signal.throwIfAborted();
      return sessions.request(sessionId, action, args, signal);
    },
  };
  return {
    sessions,
    port,
    released,
    typed,
    get cut() {
      return cut;
    },
  };
}

// How much each message of the conversation weighs for the model's window, so that a
// compaction starts where a test wants it: the messages a test adds weigh `heavy`.
const heavy = { tokens: 0 };
let heavyId = 0;
function weighted(model: ScriptedModel): ScriptedModel {
  return Object.assign(model, {
    estimateInput: (request: { messages: Message[] }) =>
      1500 +
      request.messages.reduce(
        (sum, message) =>
          sum +
          (message.id.startsWith('heavy-')
            ? heavy.tokens
            : Math.ceil(String(message.content).length / 4)),
        0,
      ),
  });
}
function addHistory(runtime: AgentRuntime, count: number, tokens: number) {
  heavy.tokens = tokens;
  runtime.store.append(
    runtime.session.id,
    Array.from({ length: count }, (_, index) => ({
      id: `heavy-${++heavyId}`,
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      content: `history ${index}`,
    })),
  );
}

// The runtimes started on one folder, closed before the folder goes
const started = new Map<string, RuntimeController[]>();

async function boot(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  main: ReturnType<typeof mainProcess>,
  again?: { root: string },
) {
  const root =
    again?.root ?? (await mkdtemp(join(tmpdir(), 'circle-compaction-')));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  if (!again) {
    await mkdir(home);
    await mkdir(workspace);
    await mkdir(join(workspace, '.git'));
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    started.set(root, []);
    t.after(async () => {
      for (const one of started.get(root) ?? []) await one.close();
      started.delete(root);
      await rm(root, { recursive: true, force: true });
    });
  }
  const model = weighted(new ScriptedModel(replies));
  const updates: RuntimeUpdate[] = [];
  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model,
    terminal: main.port,
    // What the worker, the supervisor and the main process do for a conversation that is deleted
    beforeDelete: async (sessionId) => main.sessions.releaseSession(sessionId),
    emit: (update) => updates.push(update),
  });
  started.get(root)!.push(controller);
  const run = (
    name: RuntimeCommandName,
    payload: Record<string, unknown> = {},
    sessionId = controller.snapshot().activeSessionId,
  ) => controller.dispatch({ id: randomUUID(), name, payload, sessionId });
  return {
    root,
    model,
    controller,
    updates,
    run,
    get runtime() {
      return (controller as unknown as { active: AgentRuntime }).active;
    },
    turns: () =>
      updates.filter((update) => update.event?.kind === 'run_end').length,
    compaction: (id: string) =>
      controller.snapshot().sessions.find((row) => row.id === id)?.compaction,
  };
}

/** What the main process does with a snapshot: it lets go of the terminals of a conversation that is not in it any more. */
function leftTheSnapshot(updates: RuntimeUpdate[], id: string): boolean {
  let known = false;
  for (const update of updates) {
    const present = update.snapshot.sessions.some((row) => row.id === id);
    if (known && !present) return true;
    known ||= present;
  }
  return false;
}

/**
 * The terminal is still the conversation's and still open, and the main process let go of
 * neither this conversation's terminals nor all of them. Another conversation deleted on
 * the way, as an unused one is when it is left, is not this one's business.
 */
function assertKept(
  main: ReturnType<typeof mainProcess>,
  f: Awaited<ReturnType<typeof boot>>,
  id: string,
) {
  assert.deepEqual(
    main.sessions.views(id).map((session) => session.id),
    ['t1'],
  );
  assert.deepEqual(
    main.released.filter((one) => one === 'close' || one === `release ${id}`),
    [],
  );
  assert.equal(main.cut, 0);
  assert.equal(f.runtime.session.id, id);
  assert.equal(leftTheSnapshot(f.updates, id), false);
}
const result = (f: Awaited<ReturnType<typeof boot>>, id: string) =>
  String(
    f.model.requests
      .flatMap((request) => request.messages)
      .findLast((message) => message.tool_call_id === id)?.content,
  );

test('an automatic compaction that succeeds leaves the conversation its terminal', async (t) => {
  const main = mainProcess(t);
  const f = await boot(
    t,
    [
      connect('open'),
      said('connected'),
      said(SUMMARY),
      call('list', 'terminal_sessions'),
      call('send', 'terminal_send', {
        session: 't1',
        text: 'printf ok',
        enter: true,
      }),
      said('done'),
    ],
    main,
  );
  await f.run('set-mode', { mode: 'auto' });
  await f.run('prompt', { text: 'open the device' });
  await until(() => f.turns() === 1, 'device connected');
  const id = f.runtime.session.id;
  addHistory(f.runtime, 8, 14000);
  await f.run('prompt', { text: 'go on' });
  await until(() => f.turns() === 2, 'the turn after the compaction');
  heavy.tokens = 0;
  assert.equal(f.compaction(id)?.status, 'succeeded');
  assert.equal(f.compaction(id)?.trigger, 'auto');
  assert.match(result(f, 'list'), /t1/);
  assert.match(result(f, 'send'), /ok/);
  assert.equal(main.typed.join(''), 'printf ok\r');
  assertKept(main, f, id);
});

test('an automatic compaction that fails leaves it too, and the next turn uses it', async (t) => {
  const main = mainProcess(t);
  const refused: Message = {
    id: 'refused-summary',
    role: 'assistant',
    content: 'partial summary',
    completion: { reason: 'filter', provider_reason: 'refusal' },
  };
  const f = await boot(
    t,
    [
      connect('open'),
      said('connected'),
      {
        message: refused,
        usage: { input_tokens: 13, output_tokens: 3, cache_read_tokens: 0 },
      },
      call('list', 'terminal_sessions'),
      said('listed'),
    ],
    main,
  );
  await f.run('set-mode', { mode: 'auto' });
  await f.run('prompt', { text: 'open the device' });
  await until(() => f.turns() === 1, 'device connected');
  const id = f.runtime.session.id;
  addHistory(f.runtime, 8, 14000);
  await f.run('prompt', { text: 'go on' });
  // The turn that needed the room ends with the failure and no answer
  await until(
    () => f.updates.some((update) => update.event?.kind === 'run_error'),
    'the turn ended with the failure',
  );
  assert.equal(f.compaction(id)?.status, 'failed');
  heavy.tokens = 0;
  await f.run('prompt', { text: 'list them' });
  await until(() => f.turns() === 2, 'the next turn');
  assert.match(result(f, 'list'), /t1/);
  assertKept(main, f, id);
});

test("the model's own compaction leaves it", async (t) => {
  const main = mainProcess(t);
  const f = await boot(
    t,
    [
      connect('open'),
      said('connected'),
      call('compact', 'compact_conversation'),
      said(SUMMARY),
      call('send', 'terminal_send', {
        session: 't1',
        text: 'printf ok',
        enter: true,
      }),
      said('done'),
    ],
    main,
  );
  await f.run('set-mode', { mode: 'auto' });
  await f.run('prompt', { text: 'open the device' });
  await until(() => f.turns() === 1, 'device connected');
  const id = f.runtime.session.id;
  // Past the point where the model may ask for it, short of the point where Circle does
  addHistory(f.runtime, 8, 7800);
  await f.run('prompt', { text: 'go on' });
  await until(() => f.turns() === 2, 'the turn with the compaction');
  heavy.tokens = 0;
  assert.equal(f.compaction(id)?.status, 'succeeded');
  assert.equal(f.compaction(id)?.trigger, 'tool');
  assert.match(result(f, 'send'), /ok/);
  assertKept(main, f, id);
});

test('a compaction stopped half way leaves it', async (t) => {
  const main = mainProcess(t);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const f = await boot(
    t,
    [
      connect('open'),
      said('connected'),
      async (request: ModelRequest) => {
        request.token('summary so far');
        entered();
        await new Promise<void>((_resolve, reject) =>
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true },
          ),
        );
        return {
          message: assistant('late'),
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
        };
      },
      call('send', 'terminal_send', {
        session: 't1',
        text: 'printf ok',
        enter: true,
      }),
      said('done'),
    ],
    main,
  );
  await f.run('set-mode', { mode: 'auto' });
  await f.run('prompt', { text: 'open the device' });
  await until(() => f.turns() === 1, 'device connected');
  const id = f.runtime.session.id;
  addHistory(f.runtime, 10, 10);
  assert.equal((await f.run('compact', {}, id)).ok, true);
  await started;
  const operation = f.compaction(id)!.operationId;
  assert.equal(
    (await f.run('abort', { compactionOperationId: operation }, id)).ok,
    true,
  );
  await until(
    () => f.compaction(id)?.status === 'cancelled',
    'compaction stopped',
  );
  await f.run('prompt', { text: 'use the device' });
  await until(() => f.turns() === 2, 'the next turn');
  assert.match(result(f, 'send'), /ok/);
  assertKept(main, f, id);
});

test('a compaction that runs while another conversation is open leaves its conversation the terminal', async (t) => {
  const main = mainProcess(t);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const f = await boot(
    t,
    [
      connect('open'),
      said('connected'),
      async (request: ModelRequest) => {
        request.token('summary so far');
        entered();
        await finished;
        return {
          message: assistant(SUMMARY),
          usage: { input_tokens: 5, output_tokens: 5, cache_read_tokens: 0 },
        };
      },
      call('send', 'terminal_send', {
        session: 't1',
        text: 'printf ok',
        enter: true,
      }),
      said('done'),
    ],
    main,
  );
  await f.run('set-mode', { mode: 'auto' });
  await f.run('prompt', { text: 'open the device' });
  await until(() => f.turns() === 1, 'device connected');
  const long = f.runtime.session.id;
  addHistory(f.runtime, 10, 10);
  assert.equal((await f.run('compact', {}, long)).ok, true);
  await started;
  await f.run('new-session');
  const other = f.controller.snapshot().activeSessionId;
  assert.notEqual(other, long);
  finish();
  await until(
    () => f.compaction(long)?.status === 'succeeded',
    'compaction done',
  );
  await f.run('select-session', { id: long }, other);
  await f.run('set-mode', { mode: 'auto' });
  await f.run('prompt', { text: 'use the device' });
  await until(() => f.turns() === 2, 'the turn back in the long conversation');
  assert.match(result(f, 'send'), /ok/);
  assertKept(main, f, long);
  // Leaving the new conversation unused deleted it, as it should: its terminals went, none
  assert.deepEqual(main.released, [`release ${other}`]);
});

test('a runtime that starts again after it was stopped in a compaction finds the conversation and its terminal', async (t) => {
  const main = mainProcess(t);
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const first = await boot(
    t,
    [
      connect('open'),
      said('connected'),
      async (request: ModelRequest) => {
        request.token('summary so far');
        entered();
        await new Promise<void>((_resolve, reject) =>
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true },
          ),
        );
        return {
          message: assistant('late'),
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
        };
      },
    ],
    main,
  );
  await first.run('set-mode', { mode: 'auto' });
  await first.run('prompt', { text: 'open the device' });
  await until(() => first.turns() === 1, 'device connected');
  const id = first.runtime.session.id;
  addHistory(first.runtime, 10, 10);
  assert.equal((await first.run('compact', {}, id)).ok, true);
  await started;
  // The runtime's process ends in the middle of the summary; the main process stays
  await first.controller.close();
  const second = await boot(
    t,
    [call('list', 'terminal_sessions'), said('listed')],
    main,
    first,
  );
  assert.equal(second.controller.snapshot().activeSessionId, id);
  assert.notEqual(second.compaction(id)?.status, 'running');
  await second.run('set-mode', { mode: 'auto' });
  await second.run('prompt', { text: 'list them' });
  await until(() => second.turns() === 1, 'the turn after the start');
  assert.match(result(second, 'list'), /t1/);
  assertKept(main, second, id);
});

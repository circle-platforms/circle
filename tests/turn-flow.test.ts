import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRuntime } from '../src/runtime.js';
import { SessionApp } from '../src/tui/session_app.js';
import { resumeHint, shellWord } from '../src/tui/exit_lines.js';
import { GatewayModel } from '../src/model.js';
import {
  defaultSettings,
  loadSettings,
  saveCredentials,
} from '../src/settings.js';
import { defaultRunOptions } from '../src/run_options.js';
import { ScriptedModel } from '../src/testing.js';
import { InputParser } from '../src/ink/parse_keypress.js';
import { dialogRows } from '../src/ink/components/dialog_card.js';
import { stripAnsi } from '../src/ink/string_width.js';
import {
  emptyUsage,
  type ChatModel,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from '../src/types.js';
import {
  cleanup,
  gate as signalGate,
  scratch,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';

type Reply =
  Partial<ModelResponse> | ((request: ModelRequest) => Promise<ModelResponse>);
type Context = Parameters<typeof scratch>[0];

function response(
  id: string,
  content: string,
  calls: ToolCall[] = [],
): ModelResponse {
  return {
    message: { id, role: 'assistant', content, tool_calls: calls },
    usage: emptyUsage(),
  };
}
const answer = (content: string): Reply => ({
  message: { id: crypto.randomUUID(), role: 'assistant', content },
});
const task = (id: string, description: string): ToolCall => ({
  id,
  name: 'task',
  args: { description, subagent_type: 'general-purpose' },
});
// Whose request it is: the session's own (`go`) or a subagent's (its task description).
const firstUser = (request: ModelRequest): string =>
  request.messages.find(
    (message) => message.role === 'user' && !message.internal,
  )!.content;
const replied = (request: ModelRequest): boolean =>
  request.messages.some((message) => message.role === 'tool');
// A model call that only ends when the turn is stopped.
const blocked = (request: ModelRequest): Promise<ModelResponse> =>
  new Promise((_resolve, reject) => {
    request.signal.throwIfAborted();
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason),
    );
  });
// The tool results that follow the reply with `id`, in the order they were stored.
function resultsAfter(messages: Message[], id: string): Message[] {
  const at = messages.findIndex((message) => message.id === id);
  assert.ok(at >= 0, `reply ${id} is in the conversation`);
  const results: Message[] = [];
  for (const message of messages.slice(at + 1)) {
    if (message.role !== 'tool') break;
    results.push(message);
  }
  return results;
}

/** A full-screen session without a terminal: the real runtime, store and keys. */
async function session(
  t: Context,
  model: ChatModel,
  options: { workspace?: string } = {},
) {
  const home = scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const settings = defaultSettings();
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  const log: [string, unknown][] = [];
  app.terminal = {
    platform: 'darwin',
    write: (text) => {
      log.push(['write', text]);
    },
    input: (on) => log.push(['input', on]),
    kill: (signal) => log.push(['kill', signal]),
  };
  await app.attach({ workspace, home, settings, model, headless: true });
  const runtime = app.runtime!;
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    ui.interactions.close();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    if (ui.animation) clearInterval(ui.animation);
    ui.input.close();
    await runtime.close();
  });
  const key = (
    name: string,
    char = Array.from(name).length === 1 ? name : '',
  ) => ui.handle({ type: 'key', key: name, char });
  const type = (text: string): void => {
    for (const char of text) key(char, char);
  };
  const screen = (): string => {
    ui.repaint();
    return rendered.map(stripAnsi).join('\n');
  };
  const card = (): string =>
    dialogRows(app.state.dialog!, 100, 80).map(stripAnsi).join('\n');
  return { app, ui, runtime, home, workspace, log, key, type, screen, card };
}

test('task calls in one reply run their subagents at the same time, the next request has the results in call order, and each subagent stops only the jobs it started', async (t) => {
  const root = scratch(t);
  const hold = join(root, 'hold.cjs');
  writeFileSync(hold, 'setTimeout(() => {}, 30000);');
  const command = `"${process.execPath}" "${hold}"`;
  let inFlight = 0;
  let peak = 0;
  const arrived = new Set<string>();
  let alphaJobWhenBetaEnded = '';
  let followUp: ModelRequest | undefined;
  let runtime!: AgentRuntime;
  const jobOf = (name: string) => {
    const child = runtime.store
      .children(runtime.session.id)
      .find((session) => session.title === `general-purpose: ${name}`);
    return runtime.jobs.list().find((job) => job.parent === child?.id);
  };
  const model: ChatModel = {
    model: 'controlled',
    complete: async (request) => {
      const user = firstUser(request);
      if (user === 'alpha' || user === 'beta') {
        // Each subagent first starts a command of its own in the background
        if (!replied(request))
          return response(`${user}-run`, '', [
            {
              id: `${user}-job`,
              name: 'execute',
              args: { command, background: true },
            },
          ]);
        inFlight++;
        peak = Math.max(peak, inFlight);
        arrived.add(user);
        try {
          // Neither answers until both are asking: one after another never gets here
          await until(() => arrived.size === 2, { timeout: 3000 });
          // alpha, the first call, ends last
          if (user === 'alpha') {
            await until(() => jobOf('beta')?.status === 'stopped');
            alphaJobWhenBetaEnded = jobOf('alpha')!.status;
          }
        } finally {
          inFlight--;
        }
        return response(`${user}-end`, `${user} report`);
      }
      if (!replied(request))
        return response('main-start', '', [
          task('t-alpha', 'alpha'),
          task('t-beta', 'beta'),
        ]);
      followUp = request;
      return response('main-end', 'both reported');
    },
  };
  runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings: defaultSettings(),
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.policy.setYolo(runtime.session.id, true);
  assert.equal((await runtime.harness.run('go')).answer, 'both reported');
  assert.equal(peak, 2, 'both subagents were waiting on the model at once');
  // The next request and the stored conversation have the results in call order
  for (const messages of [
    followUp!.messages,
    runtime.store.messages(runtime.session.id),
  ])
    assert.deepEqual(
      resultsAfter(messages, 'main-start').map((message) => [
        message.tool_call_id,
        message.content,
      ]),
      [
        ['t-alpha', 'alpha report'],
        ['t-beta', 'beta report'],
      ],
    );
  // beta's end stopped beta's command, not alpha's; alpha's stopped when alpha ended
  assert.equal(alphaJobWhenBetaEnded, 'running');
  assert.equal(jobOf('alpha')!.status, 'stopped');
  assert.equal(jobOf('beta')!.status, 'stopped');
});

test('the cards of subagents running at the same time come one at a time while the strip shows both', async (t) => {
  const arrived = new Set<string>();
  let followUp: ModelRequest | undefined;
  const model: ChatModel = {
    model: 'controlled',
    complete: async (request) => {
      const user = firstUser(request);
      if (user === 'alpha' || user === 'beta') {
        if (replied(request)) return response(`${user}-end`, `${user} wrote`);
        arrived.add(user);
        await until(() => arrived.size === 2, { timeout: 3000 });
        return response(`${user}-write`, '', [
          {
            id: `${user}-write`,
            name: 'write_file',
            args: { file_path: `${user}.txt`, content: user },
          },
        ]);
      }
      if (!replied(request))
        return response('main-start', '', [
          task('t-alpha', 'alpha'),
          task('t-beta', 'beta'),
        ]);
      followUp = request;
      return response('main-end', 'both written');
    },
  };
  const s = await session(t, model);
  const run = s.runtime.harness.run('go');
  await until(() => Boolean(s.app.state.dialog));
  assert.match(s.screen(), /Agents · 2/);
  // Both asked; one card is up and the other waits for it
  await until(() =>
    s.app.state.subagents!.every((agent) => agent.state === 'waiting'),
  );
  const first = s.card();
  assert.match(first, /Write needs your permission/);
  const [mine, other] = /alpha\.txt/.test(first)
    ? ['alpha', 'beta']
    : ['beta', 'alpha'];
  assert.doesNotMatch(first, new RegExp(`${other}\\.txt`));
  s.key('y');
  await until(() => existsSync(join(s.workspace, `${mine}.txt`)));
  await until(() => /Write needs your permission/.test(s.card()));
  assert.match(s.card(), new RegExp(`${other}\\.txt`));
  assert.equal(existsSync(join(s.workspace, `${other}.txt`)), false);
  s.key('y');
  assert.equal((await run).answer, 'both written');
  assert.equal(readFileSync(join(s.workspace, `${other}.txt`), 'utf8'), other);
  assert.deepEqual(
    resultsAfter(followUp!.messages, 'main-start').map((message) => [
      message.tool_call_id,
      message.content,
    ]),
    [
      ['t-alpha', 'alpha wrote'],
      ['t-beta', 'beta wrote'],
    ],
  );
});

test('esc stops subagents running at the same time: both end, their results are stored in call order and no request follows', async (t) => {
  const arrived = new Set<string>();
  let requests = 0;
  const model: ChatModel = {
    model: 'controlled',
    complete: async (request) => {
      requests++;
      const user = firstUser(request);
      if (user === 'alpha' || user === 'beta') {
        arrived.add(user);
        return blocked(request);
      }
      return response('main-start', '', [
        task('t-alpha', 'alpha'),
        task('t-beta', 'beta'),
      ]);
    },
  };
  const s = await session(t, model);
  const run = s.runtime.harness.run('go');
  await until(() => arrived.size === 2);
  const screen = s.screen();
  assert.match(screen, /Agents · 2/);
  // both calls' lamps are lit, not only the first one's
  assert.equal(
    screen.split('\n').filter((line) => /^ ● Agent\(/.test(line)).length,
    2,
    screen,
  );
  s.key('escape');
  await assert.rejects(run, /Interrupted/);
  await until(() => !s.runtime.busy);
  assert.deepEqual(
    resultsAfter(
      s.runtime.store.messages(s.runtime.session.id),
      'main-start',
    ).map((message) => [message.tool_call_id, message.status, message.content]),
    [
      ['t-alpha', 'error', 'Interrupted'],
      ['t-beta', 'error', 'Interrupted'],
    ],
  );
  await delay(100);
  assert.equal(requests, 3);
  assert.ok(s.app.state.subagents!.every((agent) => agent.state === 'error'));
  assert.doesNotMatch(s.screen(), /Agents ·/);
});

test('esc sends the messages the turn had not read as the next turns, one each, steering first', async (t) => {
  const model = new ScriptedModel([
    blocked,
    answer('read steer one'),
    answer('read steer two'),
    answer('read the follow-up'),
  ]);
  const s = await session(t, model);
  const first = s.app.submit('first');
  await until(() => model.requests.length === 1);
  s.type('steer one');
  s.key('enter');
  s.type('steer two');
  s.key('enter');
  s.type('later');
  s.key('ctrl+q');
  s.screen();
  assert.deepEqual(s.app.state.queue, {
    steering: ['steer one', 'steer two'],
    followUp: ['later'],
  });
  s.key('escape');
  await first;
  await until(() => model.requests.length === 4 && !s.runtime.busy);
  const last = (request: number) =>
    model.requests[request]!.messages.filter(
      (message) => message.role === 'user',
    ).map((message) => message.content);
  assert.deepEqual(last(1), ['first', 'steer one']);
  assert.deepEqual(last(2), ['first', 'steer one', 'steer two']);
  assert.deepEqual(last(3), ['first', 'steer one', 'steer two', 'later']);
  // each was a turn of its own: the answer to one came before the next message
  assert.deepEqual(
    model.requests[3]!.messages.filter(
      (message) => message.role === 'assistant',
    ).map((message) => message.content),
    ['read steer one', 'read steer two'],
  );
  assert.deepEqual(s.runtime.harness.queuedMessages, {
    steering: [],
    followUp: [],
  });
});

test('enter on an empty box has the model read the steering now: the reply it was writing is dropped and the same turn goes on', async (t) => {
  const model = new ScriptedModel([
    (request) => {
      request.token('half a rep');
      return blocked(request);
    },
    answer('read it'),
  ]);
  const s = await session(t, model);
  const runs: string[] = [];
  s.runtime.bus.subscribe((event) => {
    if (['run_start', 'run_end', 'run_error'].includes(event.kind))
      runs.push(event.kind);
  });
  const first = s.app.submit('first');
  await until(() => s.app.state.streaming === 'half a rep');
  // with nothing waiting, enter on an empty box does nothing
  s.key('enter');
  await delay(50);
  assert.equal(model.requests.length, 1);
  assert.equal(s.app.state.streaming, 'half a rep');
  s.type('look at b.ts instead');
  s.key('enter');
  assert.deepEqual(s.app.state.queue!.steering, ['look at b.ts instead']);
  s.key('enter');
  await first;
  assert.deepEqual(runs, ['run_start', 'run_end']);
  assert.equal(model.requests.length, 2);
  assert.deepEqual(
    model.requests[1]!.messages.map((message) => [
      message.role,
      message.content,
    ]),
    [
      ['user', 'first'],
      ['user', 'look at b.ts instead'],
    ],
  );
  assert.deepEqual(
    s.runtime.harness.messages.map((message) => message.content),
    ['first', 'look at b.ts instead', 'read it'],
  );
  assert.equal(s.app.state.streaming, '');
  assert.doesNotMatch(s.screen(), /half a rep|Interrupted/);
});

test('empty Enter moves the running command to the background and keeps earlier results in the next request', async (t) => {
  const root = scratch(t);
  const pidFile = join(root, 'pid');
  const hold = join(root, 'hold.cjs');
  writeFileSync(
    hold,
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
  );
  writeFileSync(join(root, 'a.txt'), 'alpha\n');
  const model = new ScriptedModel([
    response('calls', '', [
      { id: 'read', name: 'read_file', args: { file_path: 'a.txt' } },
      {
        id: 'hold',
        name: 'execute',
        args: { command: `"${process.execPath}" "${hold}"` },
      },
    ]),
    answer('stopped and read'),
  ]);
  const s = await session(t, model, { workspace: root });
  s.runtime.policy.setYolo(s.runtime.session.id, true);
  const first = s.app.submit('go');
  await until(
    () => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '',
  );
  const pid = Number(readFileSync(pidFile, 'utf8'));
  s.type('continue the build in the background');
  s.key('enter');
  const started = Date.now();
  s.key('enter');
  await first;
  assert.ok(Date.now() - started < 10000, 'the command did not hold the turn');
  process.kill(pid, 0);
  assert.equal(s.runtime.jobs.list()[0]?.status, 'running');
  const results = resultsAfter(s.runtime.harness.messages, 'calls');
  assert.deepEqual(
    results.map((message) => [message.tool_call_id, message.status]),
    [
      ['read', 'success'],
      ['hold', 'success'],
    ],
  );
  assert.match(results[0]!.content, /alpha/);
  assert.match(results[1]!.content, /continues in background/);
  const request = model.requests[1]!.messages;
  assert.deepEqual(
    request.slice(-3).map((message) => [message.role, message.status]),
    [
      ['tool', 'success'],
      ['tool', 'success'],
      ['user', undefined],
    ],
  );
  assert.equal(request.at(-1)!.content, 'continue the build in the background');
});

test('↑ in an empty box takes back the last waiting message as it was shown, and option+↑ sent as esc ↑ takes back all without stopping the turn', async (t) => {
  const model = new ScriptedModel([blocked, answer('done')]);
  const s = await session(t, model);
  const parser = new InputParser();
  const feed = (bytes: string) => {
    for (const event of parser.feed(bytes)) s.ui.handle(event);
  };
  const first = s.app.submit('first');
  await until(() => model.requests.length === 1);
  s.type('one');
  s.key('enter');
  const long = Array.from({ length: 5 }, (_, at) => `line ${at}`).join('\n');
  s.ui.handle({ type: 'paste', text: long });
  s.key('enter');
  s.type('later');
  s.key('ctrl+q');
  assert.match(s.screen(), /steering: \[Pasted text #1 \+4 lines\]/);
  s.key('up');
  assert.equal(s.app.state.draft, 'later');
  s.key('ctrl+u');
  s.key('up');
  assert.equal(s.app.state.draft, '[Pasted text #1 +4 lines]');
  assert.deepEqual(s.runtime.harness.queuedMessages, {
    steering: ['one'],
    followUp: [],
  });
  // changed and sent again, the model still reads the paste in full
  s.type(' and more');
  s.key('enter');
  assert.deepEqual(s.runtime.harness.queuedMessages.steering, [
    'one',
    long + ' and more',
  ]);
  s.type('draft');
  feed('\x1b\x1b[A');
  assert.equal(s.runtime.busy, true);
  assert.equal(
    s.app.state.draft,
    'one\n\n[Pasted text #1 +4 lines] and more\n\ndraft',
  );
  assert.equal(s.runtime.harness.pendingMessageCount, 0);
  // taking messages back does not skip numbers: the next paste is #2
  s.ui.handle({ type: 'paste', text: '\n' + long });
  assert.match(s.app.state.draft, /draft\[Pasted text #2 \+5 lines\]$/);
  s.key('enter');
  s.key('enter');
  await first;
  assert.equal(
    model.requests[1]!.messages.at(-1)!.content,
    `one\n\n${long} and more\n\ndraft\n${long}`,
  );
});

test('while a model request is tried again the busy line says which try and why, and the part it had written is gone', async (t) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = new ScriptedModel([
    async (request) => {
      request.token('half a rep');
      // what the guard says when the request timed out and is sent again
      request.notice?.({
        event: 'retry',
        kind: 'timeout',
        attempt: 3,
        max: 10,
        wait_ms: 8000,
      });
      await released;
      request.token('the whole answer');
      return response('answer', 'the whole answer');
    },
  ]);
  const s = await session(t, model);
  // a failed check must not leave the turn waiting
  cleanup(t, () => release());
  const first = s.app.submit('go');
  await until(() => s.app.state.flash === 'Retry 3/10 in 8.0s');
  const waiting = s.screen();
  assert.match(waiting, /Retrying… · timeout 3\/10 · \d+s · ↓ 0/);
  assert.doesNotMatch(waiting, /half a rep/);
  release();
  await first;
  const done = s.screen();
  assert.doesNotMatch(done, /Retrying/);
  assert.match(done, /the whole answer/);
});

test('send through the second row promotes the original shell and fences off later steering from the next request', async (t) => {
  const root = scratch(t);
  const gate = join(root, 'wait.cjs'),
    pidFile = join(root, 'pid');
  writeFileSync(
    gate,
    `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`,
  );
  const inspect = signalGate();
  const model = new ScriptedModel([
    response('shell', '', [
      {
        id: 'hold',
        name: 'execute',
        args: { command: `"${process.execPath}" "${gate}"` },
      },
    ]),
    async () => {
      await inspect.promise;
      return response('after-send', 'waiting for the backend');
    },
    answer('read the remaining messages'),
  ]);
  const s = await session(t, model, { workspace: root });
  cleanup(t, () => inspect.resolve());
  s.runtime.policy.setYolo(s.runtime.session.id, true);
  const running = s.app.submit('run the build');
  await until(
    () => existsSync(pidFile) && Boolean(readFileSync(pidFile, 'utf8')),
  );
  const pid = Number(readFileSync(pidFile, 'utf8'));
  const h = s.runtime.harness;
  h.queue('A', 'followUp');
  const b = h.queue('B');
  const c = h.queue('same'),
    d = h.queue('same');
  const forced = s.runtime.sendQueuedThrough(b);
  await until(() => model.requests.length === 2);
  const next = model.requests[1]!.messages;
  assert.deepEqual(
    next.filter((m) => m.role === 'user' && !m.internal).map((m) => m.content),
    ['run the build', 'A', 'B'],
  );
  assert.match(
    next.find((m) => m.tool_call_id === 'hold')!.content,
    /continues in background/,
  );
  assert.equal(
    s.runtime.jobs.list().filter((j) => j.status === 'running').length,
    1,
  );
  process.kill(pid, 0);
  h.editInput(c, 'same', 'C edited');
  h.removeInput(d);
  h.queue('E');
  inspect.resolve();
  await Promise.all([forced, running]);
  assert.deepEqual(
    model.requests[2]!.messages.filter(
      (m) => m.role === 'user' && !m.internal,
    ).map((m) => m.content),
    ['run the build', 'A', 'B', 'C edited', 'E'],
  );
  process.kill(pid, 0);
});

test('ten rows share one limit and the eleventh draft can be submitted after deleting a duplicate by ID', async (t) => {
  const model = new ScriptedModel([blocked, answer('received')]);
  const s = await session(t, model);
  const work = s.app.submit('initial');
  await until(() => model.requests.length === 1);
  for (let i = 0; i < 10; i++) {
    s.type(i === 8 || i === 9 ? 'duplicate' : String(i));
    s.key(i % 2 ? 'ctrl+q' : 'enter');
  }
  const h = s.runtime.harness;
  assert.equal(h.queuedRows.length, 10);
  const parser = new InputParser();
  cleanup(t, () => parser.close());
  const sendNow = () => {
    for (const event of parser.feed('\x1b[13;5u')) s.ui.handle(event);
  };
  s.type('eleven');
  sendNow();
  assert.equal(s.app.state.draft, 'eleven');
  const [first, second] = h.queuedRows.slice(8);
  h.removeInput(first!.id);
  assert.equal(h.queuedRows.at(-1)?.id, second!.id);
  sendNow();
  await work;
  const users = h.messages.filter((m) => m.role === 'user' && !m.internal);
  assert.deepEqual(
    users.slice(1).map((m) => m.content),
    ['0', '1', '2', '3', '4', '5', '6', '7', 'duplicate', 'eleven'],
  );
  assert.equal(h.pendingMessageCount, 0);
});

for (const arrival of [
  'before the waiting reply',
  'inside Stop',
  'after the turn',
] as const) {
  test(`steering ${arrival} reaches the model while its background process is still running`, async (t) => {
    const writing = signalGate(),
      finishReply = signalGate(),
      stopping = signalGate(),
      finishStop = signalGate();
    const model = new ScriptedModel([
      response('launch', '', [
        {
          id: 'bg',
          name: 'execute',
          args: {
            command: `"${process.execPath}" -e "setInterval(()=>{},1000)"`,
            background: true,
          },
        },
      ]),
      async () => {
        writing.resolve();
        await finishReply.promise;
        return response('waiting', 'waiting for the backend');
      },
      answer('handled'),
    ]);
    const s = await session(t, model);
    cleanup(t, () => {
      finishReply.resolve();
      finishStop.resolve();
    });
    s.runtime.policy.setYolo(s.runtime.session.id, true);
    const hooks = s.runtime.harness.options.hooks!;
    const has = hooks.has.bind(hooks),
      run = hooks.run.bind(hooks);
    t.mock.method(
      hooks,
      'has',
      (event: Parameters<typeof has>[0]) => event === 'Stop' || has(event),
    );
    t.mock.method(hooks, 'run', async (request: Parameters<typeof run>[0]) => {
      if (
        request.event === 'Stop' &&
        request.fields?.last_assistant_message === 'waiting for the backend'
      ) {
        stopping.resolve();
        await finishStop.promise;
      }
      return run(request);
    });
    const work = s.app.submit('start a background job');
    await writing.promise;
    if (arrival === 'before the waiting reply')
      await s.app.submit('answer now');
    finishReply.resolve();
    if (arrival === 'inside Stop') {
      await stopping.promise;
      await s.app.submit('answer now');
    }
    finishStop.resolve();
    await work;
    if (arrival === 'after the turn') await s.app.submit('answer now');
    assert.equal(model.requests.length, 3);
    assert.equal(
      model.requests[2]!.messages.filter((m) => m.content === 'answer now')
        .length,
      1,
    );
    assert.equal(s.runtime.harness.pendingMessageCount, 0);
    assert.equal(s.runtime.jobs.list()[0]!.status, 'running');
  });
}

test('clicking the prompt line reveals the original, then its predecessor on both terminal themes', async (t) => {
  const s = await session(
    t,
    new ScriptedModel([answer('a'), answer('b'), answer('c')]),
  );
  const parser = new InputParser();
  cleanup(t, () => parser.close());
  for (const p of ['A', 'B', 'C']) await s.app.submit(p);
  for (const theme of ['dark', 'light']) {
    await s.app.command('themes', theme);
    s.app.state.scroll = 0;
    s.screen();
    for (const [current, previous] of [
      ['C', 'B'],
      ['B', 'A'],
    ]) {
      const link = s.app.state.promptLink!;
      assert.equal(
        s.runtime.harness.messages.find((m) => m.id === link.id)?.content,
        current,
      );
      for (const event of parser.feed(`\x1b[<0;4;${link.row + 1}M`))
        s.ui.handle(event);
      const frame = s.screen().split('\n');
      assert.equal(frame[s.app.state.viewport!.top]!.trim(), '› ' + current);
      assert.equal(
        s.runtime.harness.messages.find(
          (m) => m.id === s.app.state.promptLink!.id,
        )?.content,
        previous,
      );
    }
  }
});

test('the terminal queue picker edits a middle row and sends exactly through it', async (t) => {
  const model = new ScriptedModel([
    blocked,
    async (req) => {
      assert.deepEqual(
        req.messages
          .filter((m) => m.role === 'user' && !m.internal)
          .map((m) => m.content),
        ['start', 'row 1', 'row 2', 'row 3', 'row 4', 'edited five'],
      );
      return response('part', 'received five');
    },
    answer('received the rest'),
  ]);
  const s = await session(t, model);
  const done = s.app.submit('start');
  await until(() => model.requests.length === 1);
  for (let i = 1; i <= 10; i++) {
    s.type('row ' + i);
    s.key('enter');
  }
  await s.app.submit('/queue');
  for (let i = 0; i < 4; i++) s.key('down');
  s.key('ctrl+r');
  await until(() => !!s.app.state.picker?.asking);
  s.key('ctrl+u');
  s.type('edited five');
  s.key('enter');
  await until(() => s.runtime.harness.queuedRows[4]?.text === 'edited five');
  s.key('down');
  s.key('ctrl+k');
  await until(() => s.runtime.harness.pendingMessageCount === 9);
  await s.app.submit('/queue');
  for (let i = 0; i < 4; i++) s.key('down');
  s.key('enter');
  await done;
  assert.equal(model.requests.length, 3);
  assert.equal(
    model.requests.at(-1)!.messages.some((m) => m.content === 'row 6'),
    false,
  );
  assert.equal(
    model.requests.at(-1)!.messages.filter((m) => m.content === 'row 10')
      .length,
    1,
  );
});

test('Ctrl+Enter immediately delivers an absolute-path message and still recognizes slash commands', async (t) => {
  let signal!: AbortSignal;
  const model = new ScriptedModel([
    async (request) => {
      signal = request.signal;
      return blocked(request);
    },
    answer('received path'),
  ]);
  const s = await session(t, model);
  const work = s.app.submit('first');
  try {
    await until(() => Boolean(signal));
    s.type('/queue');
    s.key('ctrl+enter');
    await until(() => Boolean(s.app.state.picker));
    assert.equal(signal.aborted, false);
    s.key('escape');
    s.type('/tmp/example.txt is the input');
    s.key('ctrl+enter');
    assert.equal(
      signal.aborted,
      true,
      'a path in the draft interrupts the pending request',
    );
    await work;
    assert.equal(
      model.requests[1]!.messages.at(-1)!.content,
      '/tmp/example.txt is the input',
    );
  } finally {
    await s.runtime.cancel();
    await work.catch(() => {});
  }
});

test('send-now pressed while earlier steering is being read still stops the step, so the next request has the new message', async (t) => {
  const model = new ScriptedModel([
    response('look', '', [{ id: 'list', name: 'ls', args: { path: '.' } }]),
    answer('read both'),
  ]);
  const s = await session(t, model);
  const options = s.runtime.harness.options;
  const before = options.beforeStep;
  let pressed = false;
  // The moment the step's waiting messages are in: B arrives and enter is pressed again
  options.beforeStep = () => {
    before?.();
    if (pressed || !s.runtime.harness.messages.some((m) => m.content === 'A'))
      return;
    pressed = true;
    s.runtime.harness.queue('B');
    assert.equal(s.runtime.harness.steerNow(), true);
  };
  s.runtime.harness.queue('A');
  await s.runtime.harness.run('go');
  // the very first request already has B: the step that was about to start without it stopped
  const first = model.requests[0]!.messages.filter((m) => m.role === 'user');
  assert.deepEqual(
    first.map((m) => m.content),
    ['go', 'A', 'B'],
  );
  assert.equal(model.requests.length, 2);
});

test('a steering message whose file cannot go still reaches the model, without it, and the messages after it are not lost', async (t) => {
  const workspace = scratch(t);
  writeFileSync(join(workspace, 'empty.png'), '');
  const model = new ScriptedModel([blocked, answer('read them')]);
  const s = await session(t, model, { workspace });
  const first = s.app.submit('first');
  await until(() => model.requests.length === 1);
  s.type('see @empty.png');
  s.key('enter');
  s.type('and this');
  s.key('enter');
  s.key('enter');
  await first;
  const users = model.requests[1]!.messages.filter(
    (m) => m.role === 'user',
  ).map((m) => m.content);
  assert.deepEqual(users, [
    'first',
    'see @empty.png\n\n[Not attached: empty.png (attachment must contain 1 byte to 20 MiB)]',
    'and this',
  ]);
  assert.match(
    s.screen(),
    /✖ Not attached: empty\.png \(attachment must contain 1 byte to 20 MiB\)/,
  );
});

test('esc with nothing waiting starts no turn', async (t) => {
  const model = new ScriptedModel([blocked, answer('never')]);
  const s = await session(t, model);
  const first = s.app.submit('first');
  await until(() => model.requests.length === 1);
  s.key('escape');
  await first;
  await delay(100);
  assert.equal(model.requests.length, 1);
  assert.equal(s.runtime.busy, false);
});

test('leaving prints the stopped jobs and then the command that reopens the session, after the terminal is restored', async (t) => {
  const workspace = join(scratch(t), 'my work');
  mkdirSync(workspace);
  const s = await session(t, new ScriptedModel([answer('hello')]), {
    workspace,
  });
  s.ui.theme.close = () => {};
  await s.app.submit('hi');
  s.runtime.jobs.startAgent(
    'waits',
    { sessionId: s.runtime.session.id, startedBy: 'model' },
    (signal) =>
      new Promise<string>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      ),
  );
  s.log.length = 0;
  await s.app.close();
  const restore = s.log.findIndex(
    ([kind, text]) => kind === 'write' && String(text).includes('\x1b[?1049l'),
  );
  assert.ok(restore >= 0, 'the screen was given back');
  assert.ok(
    s.log.findIndex(([kind, on]) => kind === 'input' && on === false) > restore,
    'cooked input must belong to the restored main screen',
  );
  assert.deepEqual(s.log.slice(restore + 1), [
    ['input', false],
    ['write', '1 background job stopped\n'],
    [
      'write',
      `To resume this session: circle --session ${s.runtime.session.id} ${shellWord(workspace)}\n`,
    ],
  ]);
});

test('exiting with a foreground shell never checkpoints a due loop or goal during terminal restoration', async (t) => {
  const model = new ScriptedModel([answer('unexpected automatic turn')]);
  const s = await session(t, model);
  const started = signalGate();
  t.mock.method(
    s.runtime.jobs,
    'execute',
    (_command: string, _owner: unknown, signal: AbortSignal) => {
      started.resolve();
      return new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    },
  );
  const shell = s.runtime.userShells.run('hold', true).catch(() => {});
  await started.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = t.mock.method(s.runtime.harness, 'run');
  try {
    await s.app.command('goal', 'check once');
    await s.app.command('loop', '1m do not wake during exit');
    await s.app.command('exit', '');
    await s.app.wait();
    await shell;
    t.mock.timers.tick(1);
    assert.equal(
      run.mock.callCount(),
      0,
      'no automatic turn may start after /exit',
    );
    assert.equal(
      s.runtime.harness.messages.some(
        (m) => m.internal === 'loop' || m.internal === 'goal',
      ),
      false,
    );
  } finally {
    t.mock.timers.reset();
    await s.app.close();
  }
  const resumed = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: s.home,
      workspace: s.workspace,
      session: s.runtime.session.id,
      model,
      settings: defaultSettings(),
      headless: true,
    }),
  );
  cleanup(t, () => resumed.close());
  assert.equal(
    resumed.harness.messages.some(
      (m) => m.internal === 'loop' || m.internal === 'goal',
    ),
    false,
  );
  assert.equal(resumed.store.goal(resumed.session.id)?.status, 'paused');
  assert.deepEqual(resumed.sessionAutomation('loop', ''), {
    kind: 'loops',
    loops: [],
  });
  assert.equal(model.requests.length, 0);
});

test('leaving an empty session prints no command', async (t) => {
  const s = await session(t, new ScriptedModel([]));
  s.ui.theme.close = () => {};
  s.log.length = 0;
  await s.app.close();
  assert.deepEqual(
    s.log.filter(([kind]) => kind === 'write').length,
    1,
    'only the restore sequence',
  );
});

test('the resume command names the folder only from elsewhere, quoted for the shell, and is empty without a saved session', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([answer('ok')]),
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  assert.equal(resumeHint(runtime, workspace, workspace), '', 'nothing said');
  runtime.store.rename(runtime.session.id, 'named');
  assert.equal(
    resumeHint(runtime, workspace, workspace),
    `To resume this session: circle --session ${runtime.session.id}`,
  );
  assert.equal(
    resumeHint(runtime, workspace, home, 'win32'),
    `To resume this session: circle --session ${runtime.session.id} ${workspace}`,
  );
  assert.equal(shellWord('/tmp/plain'), '/tmp/plain');
  assert.equal(shellWord('/tmp/with space', 'linux'), "'/tmp/with space'");
  assert.equal(shellWord("it's", 'linux'), `'it'"'"'s'`);
  assert.equal(
    shellWord('C:\\Program Files\\x\\', 'win32'),
    '"C:\\Program Files\\x\\\\"',
  );
  assert.equal(shellWord('C:\\plain', 'win32'), 'C:\\plain');
  const memory = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([answer('ok')]),
      headless: true,
      run: { ...defaultRunOptions(), no_session: true },
    }),
  );
  cleanup(t, () => memory.close());
  await memory.harness.run('hi');
  assert.equal(resumeHint(memory, workspace, home), '');
  await runtime.deleteSession();
  assert.equal(resumeHint(runtime, workspace, home), '', 'it was deleted');
});

test('setup in the full-screen interface saves the URL that answered, and requests then reach it', async (t) => {
  const seen: string[] = [];
  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      for await (const _chunk of request);
      seen.push(`${request.method} ${request.url}`);
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'm-one' }] }));
      } else if (
        request.method === 'POST' &&
        request.url === '/v1/chat/completions'
      ) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.end(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { content: 'pong' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      } else {
        response.writeHead(404, { 'Content-Type': 'application/json' });
        response.end('{"error":"not here"}');
      }
    },
  );
  await new Promise<void>((ready) =>
    server.listen(0, '127.0.0.1', () => ready()),
  );
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const home = scratch(t);
  const workspace = scratch(t);
  const app = new SessionApp(workspace, home, defaultSettings());
  const ui = app as any;
  ui.screen.render = () => {};
  cleanup(t, () => {
    ui.interactions.close();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
  });
  const key = (
    name: string,
    char = Array.from(name).length === 1 ? name : '',
  ) => ui.handle({ type: 'key', key: name, char });
  const fill = async (title: string, text: string): Promise<void> => {
    await until(() => app.state.dialog?.title === title);
    for (const char of text) key(char);
    key('enter');
  };
  const done = app.initialize();
  await until(() => app.state.dialog?.title === 'which provider?');
  key('enter'); // custom endpoint
  await fill("What is the API's base URL?", base);
  await fill('What is the API key?', 'test-key');
  // The model step lists what the endpoint gave; enter takes the marked one
  await until(() => app.state.dialog?.title === 'Which model?');
  assert.deepEqual(app.state.dialog!.options, ['m-one']);
  key('enter');
  await until(() => app.state.dialog?.title === 'trust');
  key('y');
  assert.equal(await done, true);
  assert.ok(seen.includes('GET /models') && seen.includes('GET /v1/models'));
  const saved = loadSettings(home);
  assert.equal(saved.auth.base_url, base + '/v1');
  assert.equal(saved.auth.protocol, 'openai');
  assert.equal(saved.auth.model, 'm-one');
  const reply = await new GatewayModel(saved, home).complete({
    system: 'system',
    messages: [{ id: 'ping', role: 'user', content: 'ping' }],
    tools: [],
    signal: new AbortController().signal,
    token: () => {},
  });
  assert.equal(reply.message.content, 'pong');
  assert.equal(seen.at(-1), 'POST /v1/chat/completions');
});

test('settings marked as set up but without a URL (an older OAuth sign-in) open setup, as print mode does', async (t) => {
  const home = scratch(t);
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      initialized: true,
      auth: { mode: 'oauth', oauth_provider: 'openai', model: 'gpt-x' },
    }),
  );
  const app = new SessionApp(scratch(t), home, loadSettings(home));
  const ui = app as any;
  ui.screen.render = () => {};
  cleanup(t, () => {
    ui.interactions.close();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
  });
  const done = app.initialize();
  await until(() => app.state.dialog?.title === 'which provider?');
  ui.handle({ type: 'key', key: 'enter', char: '' }); // custom endpoint
  await until(() => app.state.dialog?.title === "What is the API's base URL?");
  ui.handle({ type: 'key', key: 'escape', char: '' });
  assert.equal(await done, false);
});

test('a key the endpoint turns down (401, 403) ends the red line with where to change it; other failures do not', async (t) => {
  let status = 401;
  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      for await (const _chunk of request);
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: {
            message: status === 400 ? 'bad request' : 'Incorrect API key',
            type: 'invalid_request_error',
          },
        }),
      );
    },
  );
  await new Promise<void>((ready) =>
    server.listen(0, '127.0.0.1', () => ready()),
  );
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = `http://127.0.0.1:${address.port}/v1`;
  settings.auth.model = 'm-one';
  saveCredentials({ api_key: 'wrong-key' }, home);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  // The runtime talks to the endpoint as a session does: no scripted model
  await app.attach({ workspace, home, settings, headless: true });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    await app.runtime?.close();
  });
  for (const [code, hint] of [
    [401, true],
    [403, true],
    [400, false],
  ] as const) {
    status = code;
    await app.submit(`try ${code}`);
    const line = app.state.notices.at(-1)!;
    assert.match(line, /^✖ /);
    assert.equal(line.endsWith(' · /login to change the key'), hint, line);
  }
});

test("a plan the endpoint reports used up by its code is a quota in the red line and the pause, and Model Studio's tokens a minute are not", async (t) => {
  // The same code and type say both; only the words tell a plan from a minute
  let said = '';
  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      for await (const _chunk of request);
      // Two weeks: the request is not sent again, so the failure is the first answer
      response.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '1209600',
      });
      response.end(
        JSON.stringify({
          error: {
            message: said,
            type: 'insufficient_quota',
            code: 'insufficient_quota',
          },
        }),
      );
    },
  );
  await new Promise<void>((ready) =>
    server.listen(0, '127.0.0.1', () => ready()),
  );
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = `http://127.0.0.1:${address.port}/v1`;
  settings.auth.model = 'm-one';
  saveCredentials({ api_key: 'a-key' }, home);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  await app.attach({ workspace, home, settings, headless: true });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    await app.runtime?.close();
  });
  said = 'Your token-plan quota has been exhausted.';
  await app.submit('a plan');
  assert.match(
    app.state.notices.at(-1)!,
    /^✖ Quota or credit balance exhausted/,
  );
  assert.equal(app.runtime!.pausedTurn?.reason, 'quota');
  said =
    'Allocated quota exceeded, please increase your quota limit. For details, see: https://example.com/error-code';
  await app.submit('a minute');
  assert.doesNotMatch(app.state.notices.at(-1)!, /Quota or credit balance/);
  assert.equal(app.runtime!.pausedTurn?.reason, 'rate_limit');
});

test('statusless invalid api key and HTTP 400 Incorrect API key explain key failure and point to /login', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = 'http://127.0.0.1:1/v1';
  settings.auth.model = 'm-one';
  saveCredentials({ api_key: 'wrong-key' }, home);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    model: new ScriptedModel([]),
    headless: true,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    await app.runtime?.close();
  });

  app.runtime!.bus.emit('run_error', {
    payload: { message: 'invalid api key' },
  });
  const noStatusLine = app.state.notices.at(-1)!;
  assert.match(noStatusLine, /^✖ API key or authentication rejected/);
  assert.match(noStatusLine, /invalid api key/);
  assert.equal(noStatusLine.endsWith(' · /login to change the key'), true);

  app.runtime!.bus.emit('run_error', {
    payload: {
      status: 400,
      message:
        '400 {"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}',
    },
  });
  const badStatusKeyLine = app.state.notices.at(-1)!;
  assert.match(badStatusKeyLine, /^✖ API key or authentication rejected/);
  assert.match(badStatusKeyLine, /Incorrect API key/);
  assert.equal(badStatusKeyLine.endsWith(' · /login to change the key'), true);
});

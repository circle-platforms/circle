import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.js';
import type { RuntimeCommand } from '../src/runtime-protocol.js';
import type { JobWake } from '../../../src/job_wake.js';
import type { AgentRuntime } from '../../../src/runtime.js';
import { RetriesExhausted, StreamStalled } from '../../../src/model_guard.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../../../src/types.js';
import {
  cleanup,
  cleanupServer,
  gate,
  scratch,
  until,
} from '../../../tests/helpers.js';

const LIMIT =
  "Usage limit reached · your ChatGPT plan, or Circle's limit within it · Manage usage: https://chatgpt.com/settings/usage";
const fails =
  (error: () => Error) =>
  async (_request: ModelRequest): Promise<never> => {
    throw error();
  };
const withStatus = (message: string, status: number) =>
  Object.assign(new Error(message), { status });
const limited = fails(() => withStatus(LIMIT, 429));
const reads: Partial<ModelResponse> = {
  message: {
    id: 'calls',
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'read', name: 'read_file', args: { path: 'kept.txt' } }],
  },
  usage: emptyUsage(),
};
const says = (id: string, content: string): Partial<ModelResponse> => ({
  message: { id, role: 'assistant', content },
  usage: emptyUsage(),
});

type Window = ReturnType<RuntimeController['snapshot']>['sessions'][number];
/** The failure line that offers to go on, as the window reads it. */
const goesOn = (session: Window) =>
  session.stopped?.resumable ? session.stopped.failure : undefined;
/** The runtime of the open conversation. */
const opened = (controller: RuntimeController) =>
  (controller as unknown as { active: AgentRuntime }).active;

/** A window's runtime in a trusted folder, its model answering with `replies`. */
function desktop(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  root = scratch(t),
) {
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'kept.txt'), 'kept\n');
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const model = new ScriptedModel(replies);
  let tools = 0;
  // What the window holds: the last state it was sent, not one asked for
  let sent: ReturnType<RuntimeController['snapshot']> | undefined;
  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    model,
    emit(update) {
      sent = update.snapshot;
      if (update.event?.kind === 'tool_start') tools++;
    },
  });
  cleanup(t, () => controller.close());
  const session = () =>
    sent!.sessions.find((s) => s.id === sent!.activeSessionId)!;
  return {
    root,
    home,
    controller,
    model,
    session,
    tools: () => tools,
    failures: () =>
      session().messages.filter((message) => message.id.startsWith('failure-')),
    call: (
      name: RuntimeCommand['name'],
      payload: Record<string, unknown> = {},
    ) =>
      controller.dispatch({
        id: randomUUID(),
        name,
        sessionId: controller.snapshot().activeSessionId,
        payload,
      }),
    /** The model was asked `count` times and the window shows the conversation at rest. */
    rest: (count: number) =>
      until(
        () => model.requests.length === count && session().state === 'idle',
        { label: `at rest after ${count} requests` },
      ),
  };
}

test('a turn a plan limit stopped goes on from its failure line, without its tools or its message again', async (t) => {
  const held = gate();
  const f = desktop(t, [
    reads,
    limited,
    limited,
    async () => {
      await held.promise;
      return says('done', 'went on') as ModelResponse;
    },
  ]);
  // Let go of first, so that a failed check does not leave the runtime waiting to close
  t.after(held.resolve);
  const prompted = await f.call('prompt', { text: 'read what is kept' });
  assert.equal(prompted.ok, true, prompted.error);
  await f.rest(2);
  const [first] = f.failures();
  assert.equal(f.failures().length, 1);
  assert.equal(first?.text, `✖ ${LIMIT}`);
  assert.equal(first?.failureCause, 'rate_limit');
  assert.equal(goesOn(f.session()), first?.id);

  // Finished jobs had been left waiting for the person, who acts by this as by a message
  const { jobWakes } = f.controller as unknown as {
    jobWakes: WeakMap<AgentRuntime, JobWake>;
  };
  const wake = jobWakes.get(opened(f.controller))!;
  wake.snooze();
  // The limit still holds: the same line said anew, not one more under it
  const early = await f.call('resume-paused-turn');
  assert.equal(early.ok, true, early.error);
  assert.equal(wake.snoozed, false);
  await f.rest(3);
  const [second] = f.failures();
  assert.equal(f.failures().length, 1);
  assert.notEqual(second?.id, first?.id);
  assert.equal(goesOn(f.session()), second?.id);

  const later = await f.call('resume-paused-turn');
  assert.equal(later.ok, true, later.error);
  await until(() => f.model.requests.length === 4);
  assert.equal(f.session().state, 'waiting');
  assert.equal(
    goesOn(f.session()),
    undefined,
    'a running turn is not offered to go on',
  );
  held.resolve();
  await f.rest(4);
  const asked = f.model.requests[3]!.messages;
  assert.deepEqual(
    asked
      .filter((message) => message.role === 'user' && !message.internal)
      .map((message) => message.content),
    ['read what is kept'],
  );
  assert.equal(asked.filter((message) => message.role === 'tool').length, 1);
  assert.equal(f.tools(), 1, 'the finished tool ran once');
  assert.equal(goesOn(f.session()), undefined);
  assert.deepEqual(
    f
      .session()
      .messages.slice(-2)
      .map((message) => message.text),
    [`✖ ${LIMIT}`, 'went on'],
    'the line stays where the turn stopped, above its answer',
  );
  const again = await f.call('resume-paused-turn');
  assert.equal(again.ok, false);
  assert.match(again.error ?? '', /no paused turn to resume/);
  assert.equal(f.model.requests.length, 4);
});

test('a turn the network or a timeout stopped goes on from its failure line too', async (t) => {
  for (const [cause, error] of [
    ['network', () => new TypeError('fetch failed')],
    // What the retries leave when an endpoint goes quiet, and a gateway's own timeout
    ['timeout', () => new RetriesExhausted(new StreamStalled(180_000), 10)],
    ['timeout', () => withStatus('504 status code (no body)', 504)],
    [
      'dns',
      () =>
        Object.assign(new Error('getaddrinfo ENOTFOUND api.example.test'), {
          code: 'ENOTFOUND',
        }),
    ],
  ] as const)
    await t.test(error().message, async (t) => {
      const f = desktop(t, [reads, fails(error), says('done', 'went on')]);
      await f.call('prompt', { text: 'read what is kept' });
      await f.rest(2);
      const [failure] = f.failures();
      assert.equal(failure?.failureCause, cause);
      assert.equal(goesOn(f.session()), failure?.id);
      const resumed = await f.call('resume-paused-turn');
      assert.equal(resumed.ok, true, resumed.error);
      await f.rest(3);
      assert.equal(f.tools(), 1);
      assert.equal(f.session().messages.at(-1)?.text, 'went on');
      assert.equal(goesOn(f.session()), undefined);
    });
});

test('a plan the endpoint reports used up by its code is a quota on its failure line, and the tokens a minute of Model Studio a rate limit', async (t) => {
  // The same code and type say both: only the words tell a plan from a minute
  for (const [message, cause] of [
    ['429 Your token-plan quota has been exhausted.', 'quota'],
    [
      '429 Allocated quota exceeded, please increase your quota limit.',
      'rate_limit',
    ],
  ] as const)
    await t.test(cause, async (t) => {
      const f = desktop(t, [
        fails(() =>
          Object.assign(withStatus(message, 429), {
            error: { code: 'insufficient_quota', type: 'insufficient_quota' },
          }),
        ),
      ]);
      await f.call('prompt', { text: 'first' });
      await f.rest(1);
      const [failure] = f.failures();
      assert.equal(failure?.failureCause, cause);
      assert.equal(goesOn(f.session()), failure?.id);
    });
});

test('a message sent since, a rejected key and a refused request leave nothing to go on from', async (t) => {
  await t.test('a message sent since', async (t) => {
    const f = desktop(t, [limited, says('other', 'answered')]);
    await f.call('prompt', { text: 'first' });
    await f.rest(1);
    assert.ok(goesOn(f.session()));
    await f.call('prompt', { text: 'second' });
    await f.rest(2);
    assert.equal(f.failures().length, 1, 'the line stays as a record');
    assert.equal(goesOn(f.session()), undefined);
    const resumed = await f.call('resume-paused-turn');
    assert.equal(resumed.ok, false);
    assert.equal(f.model.requests.length, 2);
  });
  await t.test('a `!!` command says nothing in it', async (t) => {
    const f = desktop(t, [limited]);
    await f.call('prompt', { text: 'first' });
    await f.rest(1);
    const stopped = f.session().stopped;
    const ran = await f.call('shell', { command: 'echo hi', quiet: true });
    assert.equal(ran.ok, true, ran.error);
    await until(
      () =>
        f.session().state === 'idle' &&
        f
          .session()
          .messages.some((message) => message.shell?.output.trim() === 'hi'),
    );
    assert.deepEqual(f.session().stopped, stopped);
  });
  await t.test('a reply that had begun', async (t) => {
    const f = desktop(t, [
      async (request) => {
        request.token('half an answer');
        throw new TypeError('fetch failed');
      },
    ]);
    await f.call('prompt', { text: 'first' });
    await f.rest(1);
    // What came is kept as an interrupted reply: the conversation no longer ends on a question
    assert.ok(f.session().messages.some((m) => m.text === 'half an answer'));
    assert.equal(f.failures()[0]?.failureCause, 'network');
    assert.equal(goesOn(f.session()), undefined);
    assert.equal((await f.call('resume-paused-turn')).ok, false);
  });
  for (const [status, message, cause] of [
    [401, 'invalid api key', 'auth'],
    [403, 'Country, region, or territory not supported', 'refused'],
    [400, 'messages: unexpected role', undefined],
    // Their words name a timeout; it was not the way to the endpoint that failed
    [400, "Extra inputs are not permitted: 'timeout'", undefined],
    [
      503,
      'upstream connect error, reset reason: connection timeout',
      undefined,
    ],
  ] as const)
    await t.test(message, async (t) => {
      const f = desktop(t, [fails(() => withStatus(message, status))]);
      await f.call('prompt', { text: 'first' });
      await f.rest(1);
      const [failure] = f.failures();
      assert.equal(failure?.failureCause, cause);
      assert.deepEqual(
        f.session().stopped,
        cause ? { failure: failure?.id, resumable: false } : undefined,
      );
    });
});

test('a folder no longer trusted goes on with nothing', async (t) => {
  const f = desktop(t, [limited, says('done', 'went on')]);
  await f.call('prompt', { text: 'first' });
  await f.rest(1);
  assert.ok(goesOn(f.session()));
  saveSettings(defaultSettings(), f.home);
  const resumed = await f.call('resume-paused-turn');
  assert.equal(resumed.ok, false);
  assert.equal(f.model.requests.length, 1);
  await f.call('state');
  assert.equal(goesOn(f.session()), undefined);
});

test('an archived conversation goes on with nothing until it is restored', async (t) => {
  const f = desktop(t, [limited]);
  await f.call('prompt', { text: 'first' });
  await f.rest(1);
  const { id } = f.session();
  const archived = await f.call('archive-session', { id, archived: true });
  assert.equal(archived.ok, true, archived.error);
  const kept = f.controller.snapshot().sessions.find((row) => row.id === id);
  assert.ok(kept?.archivedAt);
  assert.equal(kept.stopped, undefined);
  const resumed = await f.call('resume-paused-turn');
  assert.equal(resumed.ok, false);
  assert.match(resumed.error ?? '', /restore this session/);
  assert.equal(f.model.requests.length, 1);
});

test('a turn refused before it starts says why and is still there to go on with', async (t) => {
  for (const error of [
    () => withStatus(LIMIT, 429),
    () => new TypeError('fetch failed'),
  ])
    await t.test(error().message, async (t) => {
      const f = desktop(t, [fails(error), says('done', 'went on')]);
      await f.call('prompt', { text: 'first' });
      await f.rest(1);
      const { harness } = opened(f.controller);
      const run = harness.run;
      let refusals = 0;
      // As the check before a turn refuses it when the saved connection changed elsewhere
      harness.run = async () => {
        refusals++;
        throw new Error('saved connection changed');
      };
      for (const pressed of [1, 2]) {
        await f.call('resume-paused-turn');
        await until(
          () => refusals === pressed && goesOn(f.session()) !== undefined,
        );
        // Said once, however often it is tried
        assert.deepEqual(
          f.failures().map((message) => message.text),
          [f.failures()[0]?.text, '✖ saved connection changed'],
        );
        assert.equal(goesOn(f.session()), f.failures()[0]?.id);
      }
      harness.run = run;
      await f.call('resume-paused-turn');
      await f.rest(2);
      assert.equal(f.session().messages.at(-1)?.text, 'went on');
    });
});

test('one line for each place and cause a conversation stopped at', async (t) => {
  await t.test('another place', async (t) => {
    const f = desktop(t, [limited, limited]);
    await f.call('prompt', { text: 'first' });
    await f.rest(1);
    await f.call('prompt', { text: 'second' });
    await f.rest(2);
    assert.deepEqual(
      f.session().messages.map((message) => message.text),
      ['first', `✖ ${LIMIT}`, 'second', `✖ ${LIMIT}`],
    );
    assert.equal(goesOn(f.session()), f.failures()[1]?.id);
  });
  await t.test('another cause', async (t) => {
    const f = desktop(t, [limited, fails(() => new TypeError('fetch failed'))]);
    await f.call('prompt', { text: 'first' });
    await f.rest(1);
    await f.call('resume-paused-turn');
    await f.rest(2);
    assert.deepEqual(
      f.failures().map((message) => message.failureCause),
      ['rate_limit', 'network'],
    );
    assert.equal(goesOn(f.session()), f.failures()[1]?.id);
  });
});

/** A window's runtime on a saved connection, whose endpoint turns down `spent` for its balance and answers any other key. */
async function connected(t: TestContext) {
  const asked: { key?: string; model?: string; effort?: string }[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    if (!request.url?.endsWith('/chat/completions')) {
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
      return;
    }
    const key = request.headers.authorization?.replace('Bearer ', '');
    const { model, reasoning_effort: effort } = JSON.parse(raw) as {
      model: string;
      reasoning_effort?: string;
    };
    asked.push({ key, model, effort });
    if (key === 'spent') {
      response
        .writeHead(402, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'insufficient_quota' } }));
      return;
    }
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(
        chunk({ content: 'went on' }, null) +
          chunk({}, 'stop') +
          'data: [DONE]\n\n',
      );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  cleanupServer(t, server);
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  settings.auth.model = 'model-a';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'spent' }, home);
  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    emit: () => {},
  });
  cleanup(t, () => controller.close());
  const session = () => {
    const state = controller.snapshot();
    return state.sessions.find((row) => row.id === state.activeSessionId)!;
  };
  const call = (
    name: RuntimeCommand['name'],
    payload: Record<string, unknown> = {},
  ) =>
    controller.dispatch({
      id: randomUUID(),
      name,
      sessionId: controller.snapshot().activeSessionId,
      payload,
    });
  const model = await call('set-model', { modelId: 'model-b', listed: false });
  assert.equal(model.ok, true, model.error);
  await call('set-effort', { effort: 'high' });
  // As after the settings were read again: the depth is this conversation's, not a saved one
  opened(controller).options.settings.default_thinking = '';
  await call('prompt', { text: 'first' });
  await until(() => Boolean(goesOn(session())));
  return { home, settings, asked, session, call };
}

test('a turn goes on with the key saved elsewhere since it stopped, on the model and the depth the conversation uses', async (t) => {
  const f = await connected(t);
  assert.deepEqual(f.asked, [
    { key: 'spent', model: 'model-b', effort: 'high' },
  ]);
  // As `/login` does in a terminal's Circle
  saveCredentials({ api_key: 'topped-up' }, f.home);
  const resumed = await f.call('resume-paused-turn');
  assert.equal(resumed.ok, true, resumed.error);
  await until(() => f.session().messages.at(-1)?.text === 'went on');
  assert.deepEqual(f.asked[1], {
    key: 'topped-up',
    model: 'model-b',
    effort: 'high',
  });
});

test('an endpoint changed elsewhere is not gone on to: the command says so and the turn is kept', async (t) => {
  const f = await connected(t);
  f.settings.auth.base_url = 'http://127.0.0.1:9/v1';
  saveSettings(f.settings, f.home);
  const resumed = await f.call('resume-paused-turn');
  assert.equal(resumed.ok, false);
  assert.match(resumed.error ?? '', /saved connection changed/);
  assert.ok(goesOn(f.session()));
  assert.equal(f.asked.length, 1);
});

test('a ChatGPT plan that is not signed in stops with its own words and the way to the settings', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'chatgpt';
  settings.auth.model = 'model-a';
  saveSettings(settings, home);
  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    model: new ScriptedModel([
      fails(
        () =>
          new Error(
            'not signed in to ChatGPT · /login or `circle --init` signs in again',
          ),
      ),
    ]),
    emit: () => {},
  });
  cleanup(t, () => controller.close());
  const session = () => controller.snapshot().sessions[0]!;
  await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    sessionId: session().id,
    payload: { text: 'first' },
  });
  await until(() =>
    session().messages.some((message) => message.failureCause === 'sign_in'),
  );
  assert.equal(goesOn(session()), undefined);
});

/** Holds the next turns before they start, as a server whose tools are listed again does, until they are stopped. */
function heldBeforeStart(controller: RuntimeController) {
  const waiting = gate();
  const { mcp } = opened(controller);
  mcp.refreshExpired = (signal) => {
    waiting.resolve();
    return new Promise((resolve) =>
      signal!.addEventListener('abort', () => resolve(), { once: true }),
    );
  };
  return waiting.promise;
}

test('a turn stopped by the person is not gone on to, at once or at the next start', async (t) => {
  for (const [name, error] of [
    ['limit', limited],
    ['network', fails(() => new TypeError('fetch failed'))],
  ] as const) {
    await t.test(`${name}, before it started`, async (t) => {
      const f = desktop(t, [error]);
      await f.call('prompt', { text: 'first' });
      await f.rest(1);
      const waiting = heldBeforeStart(f.controller);
      await f.call('resume-paused-turn');
      await waiting;
      const stopped = await f.call('abort');
      assert.equal(stopped.ok, true, stopped.error);
      await until(() => f.session().state === 'idle');
      assert.equal(f.session().stopped, undefined);
      assert.equal(f.failures().length, 1, 'their own stop is no failure');
      await f.controller.close();
      const next = desktop(t, [says('alone', 'went on alone')], f.root);
      await next.controller.initialize();
      const runtime = opened(next.controller);
      assert.equal(runtime.canResumePausedTurn(), false);
      assert.equal(runtime.canContinueNetworkInterruptedTurn(), false);
      assert.equal(next.model.requests.length, 0);
    });
    await t.test(`${name}, once it ran`, async (t) => {
      const f = desktop(t, [
        error,
        (request) =>
          new Promise((_, reject) =>
            request.signal.addEventListener('abort', () =>
              reject(request.signal.reason),
            ),
          ),
      ]);
      await f.call('prompt', { text: 'first' });
      await f.rest(1);
      await f.call('resume-paused-turn');
      await until(() => f.model.requests.length === 2);
      await f.call('abort');
      await until(() => f.session().state === 'idle');
      assert.equal(f.session().stopped, undefined);
    });
  }
});

test('a turn its own compaction stopped has its line and goes on from it', async (t) => {
  const f = desktop(t, [
    limited,
    says('summary', 'a summary'),
    says('done', 'went on'),
  ]);
  Object.assign(f.model, { contextWindow: 32_000, outputBudget: 100 });
  const { store, session } = opened(f.controller);
  store.append(
    session.id,
    Array.from({ length: 8 }, (_, index) => ({
      id: `before-${index}`,
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      content: 'x'.repeat(4100),
    })),
  );
  await f.call('prompt', { text: 'continue' });
  await f.rest(1);
  const [failure] = f.failures();
  assert.match(failure?.text ?? '', /Usage limit reached/);
  assert.equal(goesOn(f.session()), failure?.id);
  const resumed = await f.call('resume-paused-turn');
  assert.equal(resumed.ok, true, resumed.error);
  await f.rest(3);
  assert.equal(f.session().messages.at(-1)?.text, 'went on');
});

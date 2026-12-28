import { isModelFailure } from '../src/model_guard.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, REPETITION_CONTINUE } from '../src/harness.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { ApprovalPolicy, ApprovalStore } from '../src/approvals.js';
import { ScriptedModel } from '../src/testing.js';
import { withoutRepeatedTail } from '../src/text_repetition.js';
import type { Message, ModelCompletion, Tool } from '../src/types.js';
import type { CircleEvent } from '../src/events.js';
import { scratch, cleanup, isolatedRuntimeOptions } from './helpers.js';

function setup(
  t: Parameters<typeof scratch>[0],
  replies: ConstructorParameters<typeof ScriptedModel>[0],
) {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const model = new ScriptedModel(replies);
  const session = store.create(root, model.model);
  const sideEffect = join(root, 'must-not-exist');
  const tool: Tool = {
    name: 'effect',
    description: 'write a sentinel',
    parameters: { type: 'object' },
    effect: 'read',
    run: async () => {
      writeFileSync(sideEffect, 'executed');
      return 'done';
    },
  };
  const harness = new Harness({
    model,
    store,
    session,
    tools: [tool],
    system: 'test',
    policy: new ApprovalPolicy(
      new ApprovalStore(join(root, 'approvals')),
      root,
    ),
  });
  const events: CircleEvent[] = [];
  harness.bus.subscribe((event) => events.push(event));
  return { root, store, model, session, harness, events, sideEffect };
}
function assistant(
  completion?: ModelCompletion,
  content = '',
  tools = false,
): Message {
  return {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    ...(completion ? { completion } : {}),
    ...(tools
      ? { tool_calls: [{ id: 'call', name: 'effect', args: {} }] }
      : {}),
  };
}
const failures = [
  ['stop', 'empty_response'],
  ['length', 'output_limit'],
  ['missing', 'missing_finish'],
  ['filter', 'filtered'],
  ['pause', 'paused'],
  ['unknown', 'unknown_finish'],
] as const;
for (const [reason, code] of failures) {
  test(`${reason} fails once, preserves evidence and usage without completing`, async (t) => {
    const message = assistant(
      { reason, provider_reason: reason, output_limit: 32000 },
      reason === 'stop' ? '' : 'partial text',
    );
    message.provider_content = [
      { type: 'thinking', thinking: '', signature: 'untouched' },
    ];
    const usage = {
      input_tokens: 12,
      output_tokens: 32000,
      cache_read_tokens: 2,
    };
    const state = setup(t, [{ message, usage }]);
    await assert.rejects(state.harness.run('go'), isModelFailure);
    assert.equal(state.model.requests.length, 1);
    assert.equal(state.events.filter((e) => e.kind === 'run_end').length, 0);
    const failure = state.events.find((e) => e.kind === 'run_error')!;
    assert.equal(failure.payload.completion_failure, code);
    assert.equal(failure.payload.completion_message_id, message.id);
    assert.deepEqual(failure.usage, usage);
    assert.deepEqual(
      state.store.messages(state.session.id).at(-1)?.completion,
      message.completion,
    );
    assert.deepEqual(
      state.store.messages(state.session.id).at(-1)?.provider_content,
      message.provider_content,
    );
    assert.equal(state.events.filter((e) => e.kind === 'llm_end').length, 1);
  });
}
for (const reason of [
  'length',
  'missing',
  'unknown',
  'filter',
  'pause',
] as const) {
  test(`${reason} prevents even valid tool arguments and repairs history without replay`, async (t) => {
    const message = assistant({ reason }, 'partial', true);
    const state = setup(t, [{ message }]);
    await assert.rejects(state.harness.run('go'));
    assert.equal(existsSync(state.sideEffect), false);
    assert.equal(state.model.requests.length, 1);
    const result = state.store.messages(state.session.id).at(-1)!;
    assert.equal(result.role, 'tool');
    assert.equal(result.tool_call_id, 'call');
    assert.equal(result.status, 'error');
    assert.match(result.content, /not run/);
    assert.equal(state.events.filter((e) => e.kind === 'tool_start').length, 0);
    // A reconstructed harness neither replays the failed request nor executes the call.
    const resumed = new Harness({
      ...state.harness.options,
      session: state.store.get(state.session.id)!,
    });
    assert.equal(resumed.messages.at(-1)?.id, result.id);
    assert.equal(state.model.requests.length, 1);
    assert.equal(existsSync(state.sideEffect), false);
  });
}
test('legacy truncated responses fail closed without inventing an output limit', async (t) => {
  const message = { ...assistant(undefined, 'partial', true), truncated: true };
  const state = setup(t, [{ message }]);
  await assert.rejects(state.harness.run('go'));
  assert.equal(existsSync(state.sideEffect), false);
  assert.equal(
    state.events.find((e) => e.kind === 'run_error')?.payload
      .completion_failure,
    'unknown_finish',
  );
  assert.equal(
    state.store.messages(state.session.id)[1]?.completion,
    undefined,
  );
});
test('old models without completion metadata remain compatible and completed tools do not replay', async (t) => {
  const state = setup(t, [
    { message: assistant(undefined, 'checking', true) },
    { message: assistant({ reason: 'length' }, 'partial') },
    { message: assistant(undefined, 'finished') },
  ]);
  await assert.rejects(state.harness.run('go'));
  assert.equal(existsSync(state.sideEffect), true);
  const firstResult = state.store
    .messages(state.session.id)
    .find((m) => m.role === 'tool');
  const result = await state.harness.run('continue');
  assert.equal(result.answer, 'finished');
  assert.equal(state.model.requests.length, 3);
  assert.equal(
    state.store.messages(state.session.id).filter((m) => m.role === 'tool')
      .length,
    1,
  );
  assert.equal(
    state.model.requests[2]!.messages.find((m) => m.role === 'tool')?.id,
    firstResult?.id,
  );
});
const LOOP = `Reading the manual first.\n\n${'The login takes a client certificate. Import the client CA before the next try.\n\n'.repeat(9)}`;
const repeating = (tools = false) => ({
  message: assistant(
    { reason: 'missing', client_stop: 'repetition' },
    LOOP,
    tools,
  ),
});
const reminders = (messages: Message[]) =>
  messages.filter((m) => m.internal === 'repetition-guard');

test('a response stopped for repeating itself is followed by one more request, without its repeats or its tools', async (t) => {
  const state = setup(t, [
    repeating(true),
    { message: assistant(undefined, 'finished') },
  ]);
  const result = await state.harness.run('go');
  assert.equal(result.answer, 'finished');
  assert.equal(existsSync(state.sideEffect), false);
  assert.equal(
    state.events.some((e) => e.kind === 'run_error'),
    false,
  );

  // History keeps the response as it was written, the call it did not run, and the note
  const stored = state.store.messages(state.session.id);
  assert.equal(stored.find((m) => m.role === 'assistant')?.content, LOOP);
  assert.equal(
    stored.find((m) => m.role === 'tool')?.content,
    'not run: model response stopped after repeating; response incomplete',
  );
  assert.deepEqual(
    reminders(stored).map((m) => m.content),
    [REPETITION_CONTINUE],
  );

  // The next request reads the response without its repeats, and ends with the note
  const next = state.model.requests[1]!.messages;
  const sent = next.find((m) => m.role === 'assistant')!;
  assert.equal(sent.content, withoutRepeatedTail(LOOP));
  assert.equal(sent.content.split('Import the client CA').length - 1, 1);
  assert.deepEqual(sent.tool_calls, [{ id: 'call', name: 'effect', args: {} }]);
  assert.equal(next.at(-1)?.internal, 'repetition-guard');
  assert.equal(next.at(-2)?.role, 'tool');
});
test('a second response stopped for repeating itself ends the turn, and the next turn has its own', async (t) => {
  const state = setup(t, [
    repeating(),
    repeating(),
    repeating(),
    { message: assistant(undefined, 'finished') },
  ]);
  await assert.rejects(state.harness.run('go'));
  assert.equal(
    state.events.find((e) => e.kind === 'run_error')?.payload
      .completion_failure,
    'repetition_stopped',
  );
  assert.equal(state.model.requests.length, 2);
  assert.equal(reminders(state.store.messages(state.session.id)).length, 1);

  const result = await state.harness.run('again');
  assert.equal(result.answer, 'finished');
  assert.equal(state.model.requests.length, 4);
  assert.equal(reminders(state.store.messages(state.session.id)).length, 2);
  // No request carries a repeat of any of the three stopped responses
  for (const message of state.model.requests[3]!.messages)
    if (message.role === 'assistant')
      assert.equal(message.content.split('Import the client CA').length - 1, 1);
});
test('what an attempt wrote before the guard sent the request again is not saved with a later failure', async (t) => {
  const state = setup(t, [
    async (request) => {
      request.token('looping thought ', true);
      request.notice?.({ event: 'repeat_retry', attempt: 1, period: 8 });
      request.token('fresh thought', true);
      throw new Error('endpoint failed');
    },
  ]);
  await assert.rejects(state.harness.run('go'), /endpoint failed/);
  const partial = state.store
    .messages(state.session.id)
    .find((m) => m.interrupted);
  assert.equal(partial?.thinking, 'fresh thought');
});

test('failed completion survives a database reopen without replay or dangling tool calls', async (t) => {
  const state = setup(t, [
    {
      message: assistant(
        { reason: 'length', provider_reason: 'max_tokens' },
        '',
        true,
      ),
    },
  ]);
  await assert.rejects(state.harness.run('go'));
  const before = state.store.messages(state.session.id);
  state.store.close();
  const reopened = new CheckpointStore(state.root);
  cleanup(t, () => reopened.close());
  const resumed = new Harness({
    ...state.harness.options,
    store: reopened,
    session: reopened.get(state.session.id)!,
  });
  assert.deepEqual(resumed.messages, before);
  assert.equal(state.model.requests.length, 1);
  const { validateMessages } = await import('../src/session_graph.js');
  validateMessages(resumed.messages);
});

test('user cancellation after streaming does not save or retry a late response', async (t) => {
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => (entered = resolve));
  const state = setup(t, [
    async (request) => {
      request.token('partial');
      entered();
      await new Promise<void>((resolve) =>
        request.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      return {
        message: assistant({ reason: 'length' }, 'late'),
        usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0 },
      };
    },
  ]);
  const running = state.harness.run('go');
  const rejected = assert.rejects(running);
  await ready;
  await state.harness.cancel();
  await rejected;
  assert.equal(state.model.requests.length, 1);
  // The late response is dropped. What streamed before the stop is kept as
  // an interrupted partial, as a stop in the terminal shows it.
  assert.deepEqual(
    state.store
      .messages(state.session.id)
      .filter((m) => m.role === 'assistant')
      .map((m) => [m.content, m.interrupted, m.completion]),
    [['partial', true, undefined]],
  );
  assert.equal(state.events.filter((e) => e.kind === 'run_end').length, 0);
  assert.equal(
    state.events.find((e) => e.kind === 'run_error')?.payload.interrupted,
    true,
  );
  assert.equal(
    state.events.find((e) => e.kind === 'run_error')?.payload
      .completion_failure,
    undefined,
  );
});

test('steering aborts a late incomplete response and sends only the user steering next', async (t) => {
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => (entered = resolve));
  const state = setup(t, [
    async (request) => {
      entered();
      await new Promise<void>((resolve) =>
        request.signal.addEventListener('abort', () => resolve(), {
          once: true,
        }),
      );
      return {
        message: assistant({ reason: 'length' }, 'late', true),
        usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0 },
      };
    },
    { message: assistant({ reason: 'stop' }, 'done') },
  ]);
  const running = state.harness.run('go');
  await ready;
  state.harness.queue('new direction');
  assert.equal(state.harness.steerNow(), true);
  assert.equal((await running).answer, 'done');
  assert.equal(state.model.requests.length, 2);
  assert.deepEqual(
    state.model.requests[1]!.messages.map((m) => m.content),
    ['go', 'new direction'],
  );
  assert.equal(existsSync(state.sideEffect), false);
  assert.equal(state.events.filter((e) => e.kind === 'run_error').length, 0);
});

test('a tool-call finish without any call cannot become a successful text answer', async (t) => {
  const state = setup(t, [
    {
      message: assistant(
        { reason: 'tool_calls', provider_reason: 'tool_use' },
        'preparing a call',
      ),
    },
  ]);
  await assert.rejects(state.harness.run('go'));
  assert.equal(
    state.events.find((e) => e.kind === 'run_error')?.payload
      .completion_failure,
    'unknown_finish',
  );
  assert.equal(state.model.requests.length, 1);
});

test('a subagent whose response is cut at its output limit goes on and hands back its report', async (t) => {
  const { AgentRuntime } = await import('../src/runtime.js');
  const { defaultSettings } = await import('../src/settings.js');
  const root = scratch(t);
  const model = new ScriptedModel([
    {
      message: {
        ...assistant({ reason: 'tool_calls' }),
        tool_calls: [
          {
            id: 'child-task',
            name: 'task',
            args: {
              description: 'write it',
              subagent_type: 'general-purpose',
            },
          },
        ],
      },
    },
    ...[1, 2, 3].map((part) => ({
      message: {
        ...assistant(
          { reason: 'length', provider_reason: 'length', output_limit: 32000 },
          'Writing the script.',
        ),
        // The arguments broke off, as an endpoint sends them
        tool_calls: [
          {
            id: `child-write-${part}`,
            name: 'write_file',
            args: {},
            raw_args: `{"file_path":"script-${part}.txt","content":"line 1`,
            argument_error:
              'tool arguments must be a JSON object; repair the call before retrying',
          },
        ],
      },
    })),
    {
      message: {
        ...assistant({ reason: 'tool_calls' }),
        tool_calls: [{ id: 'child-look', name: 'ls', args: { path: '.' } }],
      },
    },
    { message: assistant({ reason: 'stop' }, 'the report') },
    { message: assistant({ reason: 'stop' }, 'done') },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model,
      headless: true,
      bundledExtensions: false,
      screenshot: false,
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  assert.equal((await runtime.harness.run('parent work')).answer, 'done');
  const report = runtime.harness.messages.find(
    (m) => m.tool_call_id === 'child-task',
  )!;
  assert.notEqual(report.status, 'error');
  assert.match(report.content, /the report/);
  // It goes on in its own conversation, with the call that did not run
  const next = model.requests[2]!.messages;
  assert.equal(next.at(-1)?.internal, 'output-limit');
  assert.equal(next.at(-2)?.tool_call_id, 'child-write-1');
  assert.equal(next.at(-2)?.status, 'error');
  // Three different files that were cut are not the same call made three times
  assert.equal(
    model.requests[5]!.messages.some((m) => m.internal === 'loop-guard'),
    false,
  );
});

test('child incomplete responses propagate as task errors without child effects', async (t) => {
  const { AgentRuntime } = await import('../src/runtime.js');
  const { defaultSettings } = await import('../src/settings.js');
  const root = scratch(t);
  const taskCall = {
    id: 'child-task',
    name: 'task',
    args: { description: 'child work', subagent_type: 'general-purpose' },
  };
  const parent = {
    ...assistant({ reason: 'tool_calls' }),
    tool_calls: [taskCall],
  };
  const child = {
    ...assistant(
      { reason: 'length', provider_reason: 'max_tokens' },
      'child partial',
    ),
    tool_calls: [
      {
        id: 'child-write',
        name: 'write_file',
        args: { file_path: 'child-effect', content: 'must not write' },
      },
    ],
  };
  const model = new ScriptedModel([
    {
      message: parent,
      usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0 },
    },
    // It goes on after three in a row, and the fourth ends it
    ...[1, 2, 3, 4].map((time) => ({
      message: {
        ...child,
        id: crypto.randomUUID(),
        tool_calls: [{ ...child.tool_calls[0]!, id: `child-write-${time}` }],
      },
      usage: { input_tokens: 3, output_tokens: 4, cache_read_tokens: 0 },
    })),
    {
      message: assistant({ reason: 'stop' }, 'child failed safely'),
      usage: { input_tokens: 5, output_tokens: 6, cache_read_tokens: 0 },
    },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model,
      headless: true,
      bundledExtensions: false,
      screenshot: false,
    }),
  );
  cleanup(t, () => runtime.close());
  const events: CircleEvent[] = [];
  runtime.bus.subscribe((e) => events.push(e));
  await runtime.initialize();
  const result = await runtime.harness.run('parent work');
  assert.equal(result.answer, 'child failed safely');
  assert.equal(model.requests.length, 6);
  assert.equal(existsSync(join(root, 'child-effect')), false);
  const childFailure = events.find(
    (e) => e.kind === 'run_error' && e.tags.subagent,
  );
  assert.equal(childFailure?.payload.completion_failure, 'output_limit');
  assert.equal(
    events.filter((e) => e.kind === 'tool_start' && e.tags.subagent).length,
    0,
  );
  const taskResult = runtime.harness.messages.find(
    (m) => m.role === 'tool' && m.tool_call_id === 'child-task',
  )!;
  assert.equal(taskResult.status, 'error');
  assert.match(taskResult.content, /output limit/);
  assert.equal(
    model.requests[5]!.messages.find((m) => m.id === taskResult.id)?.content,
    taskResult.content,
  );
  const childSession = runtime.store.children(runtime.session.id)[0]!;
  const childMessages = runtime.store.messages(childSession.id);
  assert.equal(
    childMessages.find((m) => m.role === 'assistant')?.completion?.reason,
    'length',
  );
  assert.equal(childMessages.at(-1)?.status, 'error');
  assert.deepEqual(runtime.stats().usage, {
    input_tokens: 18,
    output_tokens: 24,
    cache_read_tokens: 0,
  });
});

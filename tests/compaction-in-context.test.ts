import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { GatewayModel } from '../src/model.js';
import { AgentRuntime } from '../src/runtime.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import type { Message } from '../src/types.js';
import { cleanup, cleanupServer, scratch } from './helpers.js';

const INSTRUCTION = 'circle-compaction';
const SUMMARIZER = 'Summarize historical conversation data';
interface Seen {
  session?: string;
  body: Record<string, any>;
}
const text = (words: string) => [
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] },
  },
  {
    type: 'response.output_text.delta',
    output_index: 0,
    item_id: 'msg_1',
    content_index: 0,
    delta: words,
  },
  {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'output_text', text: words, annotations: [] }],
    },
  },
];
const call = (name: string) => [
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name,
      arguments: '',
    },
  },
  {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name,
      arguments: '{}',
    },
  },
];
/** What a request ends with, as text. */
const last = (body: Record<string, any>): string =>
  JSON.stringify((body.input ?? body.messages ?? []).at(-1) ?? '');
const asksConversation = (body: Record<string, any>) =>
  last(body).includes(INSTRUCTION);
const asksSummarizer = (body: Record<string, any>) =>
  String(body.instructions ?? '').startsWith(SUMMARIZER);

/** A Responses endpoint whose answers the test scripts by what a request asks. */
async function responses(
  t: Parameters<typeof scratch>[0],
  answer: (body: Record<string, any>) => Record<string, unknown>[],
) {
  const seen: Seen[] = [];
  const server = createServer(async (request, response: ServerResponse) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : {};
    const session = request.headers.session_id;
    seen.push({ session: Array.isArray(session) ? session[0] : session, body });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const events = [
      ...answer(body),
      {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          model: 'gpt-test',
          status: 'completed',
          usage: { input_tokens: 10, output_tokens: 4 },
        },
      },
    ];
    for (const event of events)
      response.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    response.end();
  });
  cleanupServer(t, server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const root = scratch(t);
  const home = join(root, 'home');
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    protocol: 'responses',
    base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    model: 'gpt-test',
  };
  // A tenth of the window stays as it is; the older messages below are more than that, and
  // the runtime's own prompt and tools with them are well short of where it compacts itself.
  settings.models['gpt-test'] = { context_window: 60000, output_limit: 2000 };
  saveCredentials({ api_key: 'test-key' }, home);
  const runtime = new AgentRuntime({
    workspace: root,
    home,
    userHome: root,
    localContext: false,
    headless: true,
    bundledExtensions: false,
    model: new GatewayModel(settings, home),
    settings,
  });
  cleanup(t, () => runtime.close());
  runtime.store.append(
    runtime.session.id,
    Array.from({ length: 6 }, (_, i) => ({
      id: 'old-' + i,
      role: i % 2 ? ('assistant' as const) : ('user' as const),
      content: 'older message ' + i + ' ' + 'word '.repeat(2500),
    })),
  );
  return { seen, runtime };
}

test('a summary is first asked of the conversation itself: its own request with one instruction after it', async (t) => {
  const f = await responses(t, (body) =>
    asksConversation(body)
      ? text('Goal\nship the fix')
      : asksSummarizer(body)
        ? text('Goal\nfrom the summarizer')
        : text('answered'),
  );
  assert.equal((await f.runtime.harness.run('now')).answer, 'answered');
  const step = f.seen.findLast((item) => item.session)!;
  await f.runtime.compact('keep the plan');
  const asked = f.seen.filter(
    (item) => asksConversation(item.body) || asksSummarizer(item.body),
  );
  assert.equal(asked.length, 1, 'one request, and none of the summarizer');
  const summary = asked[0]!;
  // The start an endpoint cached for the last step: its prompt, its tools, its messages.
  assert.equal(summary.body.instructions, step.body.instructions);
  assert.deepEqual(summary.body.tools, step.body.tools);
  assert.ok(step.body.tools.length > 0, 'the conversation has tools');
  assert.deepEqual(
    summary.body.input.slice(0, step.body.input.length),
    step.body.input,
  );
  assert.deepEqual(summary.body.reasoning, step.body.reasoning);
  // Named as the conversation, so it reaches the machine that holds that cache.
  assert.equal(summary.session, f.runtime.session.id);
  assert.equal(summary.body.prompt_cache_key, f.runtime.session.id);
  const instruction = last(summary.body);
  assert.match(instruction, /do not call tools/);
  assert.match(instruction, /Additional focus: keep the plan/);
  assert.equal(
    summary.body.input.filter((item: unknown) =>
      JSON.stringify(item).includes(INSTRUCTION),
    ).length,
    1,
  );
  // The instruction is the request's alone: the conversation keeps no trace of it.
  assert.equal(
    f.runtime.store
      .messages(f.runtime.session.id)
      .some((m) => m.content.includes(INSTRUCTION)),
    false,
  );
  const record = f.runtime.compactionHistory().at(-1)!;
  assert.equal(record.status, 'succeeded');
  assert.equal(record.attempts, 1);
  assert.equal((await f.runtime.harness.run('after')).answer, 'answered');
  const next = JSON.stringify(
    f.seen.findLast((item) => item.session)!.body.input,
  );
  assert.match(next, /Earlier conversation summary:\\nGoal\\nship the fix/);
  assert.doesNotMatch(next, /older message 0/);
});

test("when the conversation answers with a tool call instead of a summary, the summarizer's own request takes over", async (t) => {
  const f = await responses(t, (body) =>
    asksConversation(body)
      ? call('read_file')
      : asksSummarizer(body)
        ? text('Goal\nfrom the summarizer')
        : text('answered'),
  );
  await f.runtime.harness.run('now');
  await f.runtime.compact();
  const asked = f.seen.filter(
    (item) => asksConversation(item.body) || asksSummarizer(item.body),
  );
  assert.deepEqual(
    asked.map((item) =>
      asksConversation(item.body) ? 'conversation' : 'summarizer',
    ),
    ['conversation', 'summarizer'],
  );
  // As before this change: the history as text under the summarizer's prompt, no tools.
  assert.equal(asked[1]!.body.tools, undefined);
  assert.equal(asked[1]!.body.input.length, 1);
  assert.match(JSON.stringify(asked[1]!.body.input), /older message 0/);
  const record = f.runtime.compactionHistory().at(-1)!;
  assert.equal(record.status, 'succeeded');
  assert.equal(record.attempts, 2, 'the refused answer is on the record');
  await f.runtime.harness.run('after');
  assert.match(
    JSON.stringify(f.seen.findLast((item) => item.session)!.body.input),
    /Earlier conversation summary:\\nGoal\\nfrom the summarizer/,
  );
});

/** A Chat Completions endpoint for the context manager alone. */
async function chat(
  t: Parameters<typeof scratch>[0],
  window: number,
  outputLimit = 2000,
  finish = 'stop',
) {
  const bodies: Record<string, any>[] = [];
  const server = createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    bodies.push(JSON.parse(data));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      'data: ' +
        JSON.stringify({
          choices: [
            { index: 0, delta: { content: 'summary' }, finish_reason: finish },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 5 },
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  cleanupServer(t, server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const home = scratch(t);
  saveCredentials({ api_key: 'synthetic-only' }, home);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    protocol: 'openai',
    base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    model: 'fixture',
  };
  settings.models.fixture = {
    context_window: window,
    output_limit: outputLimit,
  };
  const model = new GatewayModel(settings, home, undefined, {
    wait: async () => {},
  });
  const store = new CheckpointStore(home);
  cleanup(t, () => store.close());
  const session = store.create(home, 'in-context', 'synthetic');
  store.claimSession(session.id);
  return {
    bodies,
    model,
    store,
    session,
    context: new ContextManager(store, join(home, 'data')),
  };
}
const turns = (count: number, words: number): Message[] =>
  Array.from({ length: count }, (_, i) => ({
    id: 'm' + i,
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    content: 'message ' + i + ' ' + 'word '.repeat(words),
  }));

test('a conversation that no longer fits a request of its own is summarized in parts, as before', async (t) => {
  const f = await chat(t, 8192);
  // About 7,500 estimated tokens at the unmeasured factor: more than a request can carry.
  f.store.append(f.session.id, turns(10, 400));
  await f.context.compact(
    f.session.id,
    f.model,
    new AbortController().signal,
    '',
    {
      system: 'the conversation prompt',
      tools: [],
    },
  );
  assert.ok(f.bodies.length > 1, 'bounded parts');
  for (const body of f.bodies) {
    assert.equal(asksConversation(body), false);
    assert.match(body.messages[0].content, new RegExp('^' + SUMMARIZER));
  }
  assert.equal(
    f.store.compactions.operations(f.session.id).at(-1)!.snapshot.status,
    'succeeded',
  );
});

test('a summary the model asked for leaves out the call that asked, which has no result yet', async (t) => {
  const f = await chat(t, 32000);
  f.store.append(f.session.id, [
    ...turns(8, 1200),
    {
      id: 'asks',
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'compact-call', name: 'compact_conversation', args: {} },
      ],
    },
  ]);
  await f.context.compact(
    f.session.id,
    f.model,
    new AbortController().signal,
    'the open steps',
    {
      system: 'the conversation prompt',
      tools: [],
      trigger: 'tool',
    },
  );
  assert.equal(f.bodies.length, 1);
  const body = f.bodies[0]!;
  assert.equal(body.messages[0].content, 'the conversation prompt');
  assert.equal(asksConversation(body), true);
  assert.match(last(body), /Additional focus: the open steps/);
  assert.equal(JSON.stringify(body.messages).includes('compact-call'), false);
  assert.match(JSON.stringify(body.messages), /message 7 /);
});

test("a compaction without the conversation's own frame asks the summarizer only", async (t) => {
  const f = await chat(t, 32000);
  f.store.append(f.session.id, turns(8, 1200));
  await f.context.compact(f.session.id, f.model, new AbortController().signal);
  assert.equal(f.bodies.length, 1);
  assert.equal(asksConversation(f.bodies[0]!), false);
  assert.match(f.bodies[0]!.messages[0].content, new RegExp('^' + SUMMARIZER));
});

for (const overshoot of ['small', 'large'] as const)
  test(`a conversation whose next step no longer fits is asked for its summary with less room for the answer when the overshoot is ${overshoot === 'small' ? 'small, and' : 'large,'} ${overshoot === 'small' ? 'that is enough' : 'not: the summarizer takes it'}`, async (t) => {
    // A step's answer is kept 32,000 tokens of a 200,000 window, and 16,384 stay free: a
    // request of more than 151,616 does not fit beside a whole answer.
    const f = await chat(t, 200000, 64000);
    // About 155,600 or 176,000 measured tokens, at the unmeasured factor.
    f.store.append(
      f.session.id,
      turns(20, overshoot === 'small' ? 4150 : 4700),
    );
    await f.context.compact(
      f.session.id,
      f.model,
      new AbortController().signal,
      '',
      {
        system: 'the conversation prompt',
        tools: [],
        trigger: 'overflow',
      },
    );
    const operation = f.store.compactions.operations(f.session.id).at(-1)!;
    assert.equal(operation.snapshot.status, 'succeeded');
    if (overshoot === 'small') {
      assert.equal(f.bodies.length, 1);
      assert.equal(asksConversation(f.bodies[0]!), true);
      const cap = f.bodies[0]!.max_completion_tokens ?? f.bodies[0]!.max_tokens;
      // The summary is asked for in 8,192 tokens; twice that is the least room it is given.
      assert.ok(cap >= 16384 && cap < 32000, `${cap} tokens for the answer`);
      assert.equal(operation.snapshot.budget!.fits, true);
    } else {
      // The history without its newest tenth is less, and fits the summarizer's own request.
      assert.ok(f.bodies.length >= 1);
      for (const body of f.bodies) {
        assert.equal(asksConversation(body), false);
        assert.match(body.messages[0].content, new RegExp('^' + SUMMARIZER));
      }
    }
  });

test('a refusal to answer ends the compaction as it does for the summarizer: no second request', async (t) => {
  const f = await chat(t, 32000, 2000, 'content_filter');
  f.store.append(f.session.id, turns(8, 1200));
  await assert.rejects(
    f.context.compact(f.session.id, f.model, new AbortController().signal, '', {
      system: 'the conversation prompt',
      tools: [],
    }),
  );
  assert.equal(f.bodies.length, 1);
  assert.equal(asksConversation(f.bodies[0]!), true);
  const record = f.store.compactions.operations(f.session.id).at(-1)!.snapshot;
  assert.equal(record.status, 'failed');
  assert.ok(record.failureCode, 'a typed reason');
  assert.equal(f.store.contextState(f.session.id).summary, undefined);
});

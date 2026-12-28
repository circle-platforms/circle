import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { GatewayModel } from '../src/model.js';
import { cacheRateLabel } from '../src/pricing.js';
import { AgentRuntime } from '../src/runtime.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import type { Message } from '../src/types.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  isolatedRuntimeOptions,
} from './helpers.js';

const INSTRUCTION = 'circle-compaction';
const SUMMARIZER = 'Summarize historical conversation data';
/** A summary under the headings the instruction asks for. */
const SUMMARY =
  '## Goal\nship the fix\n\n## Constraints\nnone\n\n## Decisions\nnone\n\n## Progress\nhalf of it\n\n## Open tasks\nthe rest\n\n## Files & evidence\nnone';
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
  cacheReads?: (body: Record<string, any>) => number | undefined,
) {
  const seen: Seen[] = [];
  const server = createServer(async (request, response: ServerResponse) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : {};
    const session = request.headers.session_id;
    seen.push({ session: Array.isArray(session) ? session[0] : session, body });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const cached = cacheReads?.(body);
    const events = [
      ...answer(body),
      {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          model: 'gpt-test',
          status: 'completed',
          usage: {
            input_tokens: 10,
            output_tokens: 4,
            ...(cached === undefined
              ? {}
              : { input_tokens_details: { cached_tokens: cached } }),
          },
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
  settings.default_thinking = 'high';
  saveCredentials({ api_key: 'test-key' }, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      userHome: root,
      localContext: false,
      headless: true,
      bundledExtensions: false,
      model: new GatewayModel(settings, home),
      settings,
    }),
  );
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

for (const cached of [undefined, 0]) {
  test(`the cache rate after a summary whose endpoint ${cached === undefined ? 'omits cache reads' : 'reports zero cache reads'}`, async (t) => {
    const { runtime } = await responses(
      t,
      (body) => text(asksConversation(body) ? SUMMARY : 'answered'),
      (body) => (asksConversation(body) ? cached : 6),
    );
    await runtime.harness.run('continue');
    await runtime.compact();
    const usage = runtime.stats().usage;
    assert.equal(runtime.compactionHistory().at(-1)?.status, 'succeeded');
    assert.equal(usage.input_tokens, 20);
    assert.equal(usage.cache_read_tokens, 6);
    assert.equal(
      cacheRateLabel(usage),
      cached === undefined ? '60.0%' : '30.0%',
    );
  });
}

test('a summary is first asked of the conversation itself: its own request with one instruction after it', async (t) => {
  const f = await responses(t, (body) =>
    asksConversation(body)
      ? text(SUMMARY)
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
  assert.ok(step.body.reasoning, 'the conversation thinks at a set depth');
  assert.deepEqual(summary.body.reasoning, step.body.reasoning);
  // Named as the conversation, so it reaches the machine that holds that cache.
  assert.equal(summary.session, f.runtime.session.id);
  assert.equal(summary.body.prompt_cache_key, f.runtime.session.id);
  const instruction = last(summary.body);
  assert.match(instruction, /its most recent messages stay as they are/);
  assert.match(instruction, /do not call tools/);
  assert.match(
    instruction,
    /Use headings Goal, Constraints, Decisions, Progress, Files & evidence, Open tasks, Current work/,
  );
  assert.match(instruction, /Additional focus: keep the plan/);
  assert.match(instruction, /approximately \d+ tokens/);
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
  assert.match(next, /Earlier conversation summary:\\n## Goal\\nship the fix/);
  // Of what it replaced, the user's messages are quoted and the answers are not
  assert.match(next, /word for word:\\n<user_message>\\nolder message 0 /);
  assert.doesNotMatch(next, /older message 1 /);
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
  // As before this change: the history as text under the summarizer's prompt, no tools,
  // and not named as the conversation, whose cache holds nothing of this request.
  assert.equal(asked[1]!.session, undefined);
  assert.equal(asked[1]!.body.prompt_cache_key, undefined);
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

type Scripted =
  | { status: number; error: Record<string, unknown> }
  | { content: string; finish?: string };
/** A summary for the conversation's own request, a word for the summarizer's. */
const summarize = (body: Record<string, any>): Scripted => ({
  content: asksConversation(body) ? SUMMARY : 'summary',
});

/** A Chat Completions endpoint for the context manager alone, answering as scripted. */
async function chat(
  t: Parameters<typeof scratch>[0],
  window: number,
  outputLimit = 2000,
  answer: (body: Record<string, any>) => Scripted = summarize,
  options: ConstructorParameters<typeof ContextManager>[2] = {},
) {
  const bodies: Record<string, any>[] = [];
  const server = createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    bodies.push(body);
    const scripted = answer(body);
    if ('status' in scripted) {
      response.writeHead(scripted.status, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify({ error: scripted.error }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      'data: ' +
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: scripted.content },
              finish_reason: scripted.finish ?? 'stop',
            },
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
    context: new ContextManager(store, join(home, 'data'), options),
  };
}
type Fixture = Awaited<ReturnType<typeof chat>>;
const turns = (count: number, words: number, word = 'word'): Message[] =>
  Array.from({ length: count }, (_, i) => ({
    id: 'm' + i,
    role: i % 2 ? ('assistant' as const) : ('user' as const),
    content: 'message ' + i + ' ' + (word + ' ').repeat(words),
  }));
const compact = (
  f: Fixture,
  frame: Record<string, unknown> = {},
  hint = '',
  signal = new AbortController().signal,
) =>
  f.context.compact(f.session.id, f.model, signal, hint, {
    system: 'the conversation prompt',
    tools: [],
    ...frame,
  });
/** Who each request asked, in order. */
const asked = (f: Fixture) =>
  f.bodies.map((body) =>
    asksConversation(body) ? 'conversation' : 'summarizer',
  );
const record = (f: Fixture) =>
  f.store.compactions.operations(f.session.id).at(-1)!.snapshot;
const cap = (body: Record<string, any>): number =>
  body.max_completion_tokens ?? body.max_tokens;

test('a conversation that no longer fits a request of its own is summarized in parts, as before', async (t) => {
  const f = await chat(t, 8192);
  // About 7,500 estimated tokens at the unmeasured factor: more than a request can carry.
  f.store.append(f.session.id, turns(10, 400));
  await compact(f);
  assert.ok(f.bodies.length > 1, 'bounded parts');
  for (const body of f.bodies) {
    assert.equal(asksConversation(body), false);
    assert.match(body.messages[0].content, new RegExp('^' + SUMMARIZER));
  }
  assert.equal(record(f).status, 'succeeded');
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
  await compact(f, { trigger: 'tool' }, 'the open steps');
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
    await compact(f, { trigger: 'overflow' });
    assert.equal(record(f).status, 'succeeded');
    assert.equal(f.bodies.length, 1);
    if (overshoot === 'small') {
      assert.equal(asksConversation(f.bodies[0]!), true);
      // The summary is asked for in 8,192 tokens; twice that is the least room it is given.
      assert.ok(
        cap(f.bodies[0]!) >= 16384 && cap(f.bodies[0]!) < 32000,
        `${cap(f.bodies[0]!)} tokens for the answer`,
      );
      assert.equal(record(f).budget!.fits, true);
    } else {
      // The history without its newest tenth is less, and fits the summarizer's own request.
      assert.equal(asksConversation(f.bodies[0]!), false);
      assert.match(
        f.bodies[0]!.messages[0].content,
        new RegExp('^' + SUMMARIZER),
      );
    }
  });

test('a compaction that starts by itself before a step asks the conversation too', async (t) => {
  const f = await chat(t, 200000, 2000);
  // Past where a 200,000 window compacts, and short of where a summary's request stops fitting.
  f.store.append(f.session.id, turns(20, 4700));
  await f.context.prepare(
    f.session.id,
    f.model,
    'the conversation prompt',
    [],
    new AbortController().signal,
  );
  assert.equal(record(f).trigger, 'auto');
  assert.equal(record(f).status, 'succeeded');
  assert.deepEqual(asked(f), ['conversation']);
  assert.equal(f.bodies[0]!.messages[0].content, 'the conversation prompt');
});

test("the summary request thinks at the depth of the conversation's own steps", async (t) => {
  const f = await chat(t, 32000);
  f.store.append(f.session.id, turns(8, 1200));
  await compact(f, { effort: 'high' });
  assert.deepEqual(asked(f), ['conversation']);
  assert.equal(f.bodies[0]!.reasoning_effort, 'high');
});

test('the instruction says what stays when a compaction keeps no recent message', async (t) => {
  const f = await chat(t, 32000);
  f.store.append(f.session.id, turns(8, 1200));
  await compact(f, { tail: 'nothing' });
  assert.deepEqual(asked(f), ['conversation']);
  const instruction = last(f.bodies[0]!);
  assert.match(instruction, /none of its answers and results stay/);
  assert.doesNotMatch(instruction, /most recent messages stay/);
  assert.equal(record(f).kept, 0, 'nothing after the summary');
});

for (const [refused, error] of [
  [
    'as too long',
    {
      message: "This model's maximum context length is 32000 tokens",
      code: 'context_length_exceeded',
      type: 'invalid_request_error',
    },
  ],
  [
    'as malformed',
    { message: 'Invalid value for tools[0]', type: 'invalid_request_error' },
  ],
] as const)
  test(`a request of the conversation's own that the endpoint refuses ${refused} is then put by the summarizer`, async (t) => {
    const f = await chat(t, 32000, 2000, (body) =>
      asksConversation(body) ? { status: 400, error } : summarize(body),
    );
    f.store.append(f.session.id, turns(8, 1200));
    await compact(f);
    assert.deepEqual(asked(f), ['conversation', 'summarizer']);
    assert.equal(record(f).status, 'succeeded');
    assert.equal(f.store.contextState(f.session.id).summary?.text, 'summary');
  });

for (const [answer, scripted] of [
  ['nothing', { content: '   ' }],
  [
    'a reply that goes on with the work',
    {
      content: 'Sure, I will go on with the task now. Progress so far is good.',
    },
  ],
  [
    'a summary cut off at the output limit',
    {
      content: SUMMARY,
      finish: 'length',
    },
  ],
] as const)
  test(`when the conversation answers with ${answer}, the summarizer's own request takes over`, async (t) => {
    const f = await chat(t, 32000, 2000, (body) =>
      asksConversation(body) ? scripted : summarize(body),
    );
    f.store.append(f.session.id, turns(8, 1200));
    await compact(f);
    assert.deepEqual(asked(f), ['conversation', 'summarizer']);
    assert.equal(record(f).status, 'succeeded');
    assert.equal(f.store.contextState(f.session.id).summary?.text, 'summary');
  });

test('an answer of the conversation that is too long is asked for again shorter, and then the summarizer is asked at the full length', async (t) => {
  const f = await chat(t, 32000, 2000, (body) =>
    asksConversation(body)
      ? { content: SUMMARY + '\n' + 'word '.repeat(1400) }
      : summarize(body),
  );
  f.store.append(f.session.id, turns(8, 1200));
  await compact(f);
  assert.deepEqual(asked(f), ['conversation', 'conversation', 'summarizer']);
  assert.match(last(f.bodies[0]!), /approximately 1000 tokens/);
  assert.match(last(f.bodies[1]!), /approximately 500 tokens/);
  assert.match(f.bodies[2]!.messages[0].content, /approximately 1000 tokens/);
  assert.equal(record(f).status, 'succeeded');
});

test('an output limit the endpoint names is kept by the same request asked again, not handed to the summarizer', async (t) => {
  const f = await chat(t, 32000, 2000, (body) =>
    cap(body) > 1000
      ? {
          status: 400,
          error: {
            message: 'max_tokens is too large for this model',
            type: 'invalid_request_error',
            max_output_tokens: 1000,
          },
        }
      : summarize(body),
  );
  f.store.append(f.session.id, turns(8, 1200));
  await compact(f);
  assert.deepEqual(asked(f), ['conversation', 'conversation']);
  assert.deepEqual(f.bodies.map(cap), [2000, 1000]);
  assert.equal(record(f).status, 'succeeded');
  assert.equal(f.store.contextState(f.session.id).summary?.text, SUMMARY);
});

test('a failure of the account ends the compaction: the summarizer is not asked', async (t) => {
  const f = await chat(t, 32000, 2000, () => ({
    status: 401,
    error: {
      message: 'Incorrect API key provided',
      type: 'invalid_request_error',
      code: 'invalid_api_key',
    },
  }));
  f.store.append(f.session.id, turns(8, 1200));
  await assert.rejects(compact(f));
  assert.deepEqual(asked(f), ['conversation']);
  assert.equal(record(f).status, 'failed');
});

test('a refusal to answer ends the compaction as it does for the summarizer: no second request', async (t) => {
  const f = await chat(t, 32000, 2000, () => ({
    content: SUMMARY,
    finish: 'content_filter',
  }));
  f.store.append(f.session.id, turns(8, 1200));
  await assert.rejects(compact(f));
  assert.deepEqual(asked(f), ['conversation']);
  assert.equal(record(f).status, 'failed');
  assert.equal(record(f).failureCode, 'filtered');
  assert.equal(f.store.contextState(f.session.id).summary, undefined);
});

for (const follows of ['the same', 'other'] as const)
  test(`a summary the conversation wrote of itself is ${follows === 'the same' ? 'taken again' : 'not taken'} by a compaction of the same records that ${follows} messages follow`, async (t) => {
    // Stopped once its summary is saved and before it is installed.
    const stop = new AbortController();
    const f = await chat(t, 32000, 2000, summarize, {
      progress: (event) => {
        if (event.snapshot?.completed) stop.abort(new Error('stopped'));
      },
    });
    // A tenth of the window stays: the two newest messages, which the summary's writer sees.
    const cut = f.store.append(f.session.id, turns(6, 1200));
    f.store.append(f.session.id, turns(8, 1200).slice(6));
    await assert.rejects(compact(f, {}, '', stop.signal));
    assert.deepEqual(asked(f), ['conversation']);
    assert.equal(f.store.contextState(f.session.id).summary, undefined);
    if (follows === 'other') {
      // Back to the last summarized record, and on from there another way.
      f.store.select(f.session.id, cut);
      f.store.append(f.session.id, turns(8, 1200, 'ward').slice(6));
    }
    await f.context.compact(
      f.session.id,
      f.model,
      new AbortController().signal,
      '',
      { system: 'the conversation prompt', tools: [] },
    );
    assert.equal(f.store.contextState(f.session.id).summary?.text, SUMMARY);
    assert.deepEqual(
      asked(f),
      follows === 'other' ? ['conversation', 'conversation'] : ['conversation'],
    );
    if (follows === 'other')
      assert.match(JSON.stringify(f.bodies[1]!.messages), /ward ward/);
  });

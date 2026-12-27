import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { GatewayModel } from '../src/model.js';
import { isModelStudio } from '../src/providers.js';
import { CheckpointStore, emptyContextState } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import {
  nextPruneState,
  pruneMessages,
  tokenLen,
} from '../src/middleware/tool_result_prune.js';
import { recallInputReceipts, requestBudget } from '../src/request_budget.js';
import { defaultSettings } from '../src/settings.js';
import type { Message, ModelRequest } from '../src/types.js';
import { cleanup, scratch } from './helpers.js';

type Test = Parameters<typeof scratch>[0] & {
  mock: { method(...args: any[]): unknown };
};
const BEIJING = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
/** What a person sets for a model that is not to be sent its reasoning back. */
const OFF = { replay_reasoning: false };
const SUMMARY =
  '## Goal\nship\n\n## Constraints\nnone\n\n## Decisions\nnone\n\n## Progress\nhalf\n\n## Open tasks\nrest\n\n## Files & evidence\nnone';

/** What an endpoint counts for the messages it was sent. */
const counted = (body: Record<string, any>): number =>
  tokenLen(JSON.stringify(body.messages));
/** An endpoint at any address that thinks, answers and keeps every request it was sent. */
function endpoint(
  t: Test,
  options: {
    think?: (index: number) => string;
    say?: (body: Record<string, any>, index: number) => string;
    refuse?: (body: Record<string, any>) => string | undefined;
    count?: (body: Record<string, any>) => number;
    /** Whether it says what it read from its cache. */
    cached?: boolean;
  } = {},
): Record<string, any>[] {
  const bodies: Record<string, any>[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const refusal = options.refuse?.(body);
      if (refusal)
        return new Response(JSON.stringify({ error: { message: refusal } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      const index = bodies.length;
      const event = (delta: unknown, finish: string | null = null) =>
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      return new Response(
        event({
          reasoning_content: options.think?.(index) ?? `thought ${index}`,
        }) +
          event(
            { content: options.say?.(body, index) ?? `answer ${index}` },
            'stop',
          ) +
          `data: ${JSON.stringify({
            choices: [],
            usage: {
              prompt_tokens: (options.count ?? counted)(body),
              completion_tokens: 10,
              ...(options.cached === false
                ? {}
                : { prompt_tokens_details: { cached_tokens: 0 } }),
            },
          })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } },
      );
    },
  );
  return bodies;
}
function studio(
  t: Test,
  options: {
    base?: string;
    model?: string;
    key?: string;
    own?: Record<string, unknown>;
  } = {},
): GatewayModel {
  const settings = defaultSettings();
  settings.auth.base_url = options.base ?? BEIJING;
  settings.auth.model = options.model ?? 'qwen3.8-flash';
  if (options.own) settings.models[settings.auth.model] = options.own;
  return new GatewayModel(
    settings,
    scratch(t),
    undefined,
    { wait: async () => {} },
    undefined,
    options.key ?? 'fixture',
  );
}
const request = (messages: Message[] = []): ModelRequest => ({
  system: 'system',
  messages: [{ id: 'user', role: 'user', content: 'hello' }, ...messages],
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
});
const next: Message = { id: 'next', role: 'user', content: 'and then?' };
/** The reasoning each earlier answer of a request went back with. */
const replayed = (body: Record<string, any>): unknown[] =>
  body.messages
    .filter((message: Record<string, unknown>) => message.role === 'assistant')
    .map((message: Record<string, unknown>) => message.reasoning_content);
/** The first answer of a connection, then what its second request takes back of it. */
async function secondRequest(
  model: GatewayModel,
  bodies: Record<string, any>[],
): Promise<Record<string, any>> {
  const first = await model.complete(request());
  await model.complete(request([first.message, next]));
  return bodies.at(-1)!;
}

test('Model Studio is sent the reasoning back at each of its own addresses, and not where replay_reasoning is false', async (t) => {
  const bodies = endpoint(t);
  for (const base of [
    BEIJING,
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
    'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
    'https://llm-1a2b3c.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://trial.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://coding.dashscope.aliyuncs.com/v1',
  ]) {
    let body = await secondRequest(studio(t, { base, own: OFF }), bodies);
    assert.deepEqual(replayed(body), [undefined], `${base} was told not to`);
    assert.equal('preserve_thinking' in body, false);
    // A model that keeps none by default is told to: so the address is known as its own
    const asked = studio(t, { base, model: 'qwen3.7-plus' });
    body = await secondRequest(asked, bodies);
    assert.equal('preserve_thinking' in bodies.at(-2)!, false, 'none to keep');
    assert.deepEqual(
      replayed(body),
      [`thought ${bodies.length - 1}`],
      `no reasoning went back to ${base}`,
    );
    assert.equal(body.preserve_thinking, true, base);
  }
  // It is the provider's own default for these: nothing has to ask for it
  for (const model of [
    'qwen4-max',
    'qwen3.8-max',
    'qwen3.8-max-0902',
    'qwen3.8-flash',
    'qwen3.8-omni-flash',
    'kimi-k3.1-pro',
    'kimi-k3',
    'kimi-k2.7-code',
    'kimi/kimi-k2.7-code',
    'kimi/kimi-k2.7-code-highspeed',
  ]) {
    const body = await secondRequest(studio(t, { model }), bodies);
    assert.deepEqual(
      replayed(body),
      [`thought ${bodies.length - 1}`],
      `no reasoning went back to ${model}`,
    );
    assert.equal('preserve_thinking' in body, false, model);
  }
});

test('a model of Model Studio that keeps no reasoning by default is asked to, and an address that is not its own is not', async (t) => {
  const bodies = endpoint(t, {
    refuse: (body) =>
      body.model === 'qwen3.6-flash' && 'preserve_thinking' in body
        ? 'Unknown parameter: preserve_thinking'
        : undefined,
  });
  for (const model of [
    'qwen3.7-max',
    'qwen3.7-plus',
    'qwen3.8-27b',
    'kimi-k2.6',
    'kimi/kimi-k3.1-pro',
    'deepseek-v4-pro',
  ]) {
    const body = await secondRequest(studio(t, { model }), bodies);
    assert.deepEqual(replayed(body), [`thought ${bodies.length - 1}`], model);
    assert.equal(body.preserve_thinking, true, model);
  }
  // The parameter is Model Studio's: a relay is sent the reasoning alone
  for (const base of [
    'https://relay.example.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com.example.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com@example.com/compatible-mode/v1',
    'https://example.com/dashscope.aliyuncs.com/v1',
    'https://help.aliyun.com/v1',
  ]) {
    assert.equal(isModelStudio(base), false, base);
    const body = await secondRequest(
      studio(t, { base, model: 'qwen3.7-plus' }),
      bodies,
    );
    assert.deepEqual(replayed(body), [`thought ${bodies.length - 1}`], base);
    assert.equal('preserve_thinking' in body, false, base);
  }
  assert.equal(isModelStudio('not an address'), false);
  // And a model that does not know it is asked again without it
  const refused = studio(t, { model: 'qwen3.6-flash' });
  const body = await secondRequest(refused, bodies);
  assert.equal('preserve_thinking' in body, false);
  assert.deepEqual(Object.keys(refused.downgrades), ['preserve_thinking']);
  // It would leave the reasoning out: none is sent, and none counted
  assert.deepEqual(replayed(body), [undefined]);
});

test('the model that wants every earlier answer with its reasoning is told when one has none', async (t) => {
  const bodies = endpoint(t);
  const omni = studio(t, { model: 'qwen3.8-omni-flash' });
  const { message } = await omni.complete(request());
  await omni.complete(request([message, next]));
  assert.equal('preserve_thinking' in bodies.at(-1)!, false);
  // One answer of a conversation that another model began
  const other: Message = { id: 'other', role: 'assistant', content: 'before' };
  await omni.complete(request([other, next, message, next]));
  assert.deepEqual(replayed(bodies.at(-1)!), [undefined, 'thought 1']);
  assert.equal(bodies.at(-1)!.preserve_thinking, false);
  // The others take such an answer as it is, and keep the reasoning there is
  const flash = studio(t);
  const own = await flash.complete(request());
  await flash.complete(request([other, next, own.message, next]));
  assert.equal(replayed(bodies.at(-1)!).length, 2);
  assert.equal('preserve_thinking' in bodies.at(-1)!, false);
  // Where the setting is off it is sent none, and is told so too
  const without = studio(t, { model: 'qwen3.8-omni-flash', own: OFF });
  await secondRequest(without, bodies);
  assert.deepEqual(replayed(bodies.at(-1)!), [undefined]);
  assert.equal(bodies.at(-1)!.preserve_thinking, false);
});

test('Model Studio is sent the reasoning of the same address, key and model alone', async (t) => {
  const bodies = endpoint(t);
  const first = await studio(t).complete(request());
  assert.equal(first.message.thinking, 'thought 1');
  for (const other of [
    { key: 'another key' },
    { model: 'qwen3.8-max' },
    { base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
  ]) {
    await studio(t, other).complete(request([first.message, next]));
    assert.deepEqual(
      replayed(bodies.at(-1)!),
      [undefined],
      JSON.stringify(other),
    );
  }
  await studio(t).complete(request([first.message, next]));
  assert.deepEqual(replayed(bodies.at(-1)!), ['thought 1']);
});

/**
 * A conversation of `turns` answers from before the replay was turned on for its model: each
 * answer has its reasoning and whose it is, no request took any of it back, and the counts are
 * those of the requests as they were sent.
 */
async function begunWithout(
  t: Test,
  store: CheckpointStore,
  root: string,
  turns: number,
  own: Record<string, unknown>,
): Promise<string> {
  const before = studio(t, { own: { ...own, ...OFF } });
  const session = store.create(root, 'test');
  for (let turn = 0; turn < turns; turn++) {
    store.append(session.id, [
      { id: `ask-${turn}`, role: 'user', content: `question ${turn}` },
    ]);
    const { message, usage } = await before.complete({
      ...request(),
      messages: store.messages(session.id),
      enforceBudget: true,
    });
    store.append(session.id, [
      { ...message, usage, request_model: before.model },
    ]);
  }
  store.append(session.id, [next]);
  return session.id;
}
const THOUGHT = (index: number) => `step ${index}: ` + 'weigh it '.repeat(1000);

test('a conversation begun without its reasoning goes on with it, and the reasoning is counted before it is sent', async (t) => {
  const bodies = endpoint(t, { think: THOUGHT });
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const own = { context_window: 200000, output_limit: 2000 };
  const session = await begunWithout(t, store, root, 3, own);
  assert.deepEqual(replayed(bodies.at(-1)!), [undefined, undefined]);
  const without = counted(bodies.at(-1)!);

  const model = studio(t, { own });
  const manager = new ContextManager(store, join(root, 'data'));
  const signal = new AbortController().signal;
  const messages = await manager.prepare(session, model, 'system', [], signal);
  const frame = { system: 'system', tools: [], messages };
  const budget = requestBudget(model, frame);
  await model.complete({ ...request(), ...frame, enforceBudget: true });
  const body = bodies.at(-1)!;
  assert.deepEqual(replayed(body), [THOUGHT(1), THOUGHT(2), THOUGHT(3)]);
  // The last count of the endpoint is of a request without any reasoning: what comes on top of
  // it is every answer's reasoning, not the last answer alone
  assert.ok(counted(body) > without + 3 * tokenLen(THOUGHT(1)));
  assert.ok(
    budget.input >= counted(body),
    `counted ${budget.input} before the request, and the endpoint ${counted(body)}`,
  );
  assert.equal(store.contextState(session).summary, undefined);
});

test('a conversation that has no room for the reasoning it was begun without is summarized first, never sent too long', async (t) => {
  // Room for the conversation as it was sent, and not for its reasoning beside it
  const own = { context_window: 12000, output_limit: 1000 };
  const tooLong: number[] = [];
  const bodies = endpoint(t, {
    think: THOUGHT,
    say: (body) =>
      JSON.stringify(body.messages.at(-1)).includes('circle-compaction') ||
      String(body.messages[0]?.content).startsWith('Summarize historical')
        ? SUMMARY
        : 'answered',
    refuse: (body) => {
      if (counted(body) <= own.context_window) return undefined;
      tooLong.push(counted(body));
      return `This model's maximum context length is ${own.context_window} tokens`;
    },
  });
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = await begunWithout(t, store, root, 6, own);
  assert.ok(counted(bodies.at(-1)!) < own.context_window / 10);

  const model = studio(t, { own });
  const manager = new ContextManager(store, join(root, 'data'));
  const messages = await manager.prepare(
    session,
    model,
    'system',
    [],
    new AbortController().signal,
  );
  const summaries = bodies.slice(6);
  assert.ok(summaries.length > 0, 'a summary was asked for');
  assert.match(store.contextState(session).summary!.text, /## Goal\nship/);
  await model.complete({
    ...request(),
    system: 'system',
    messages,
    enforceBudget: true,
  });
  assert.deepEqual(tooLong, []);
  // The person's last message stays, and the record keeps every answer with its reasoning
  assert.match(JSON.stringify(bodies.at(-1)!.messages), /and then\?/);
  assert.equal(
    store.messages(session).filter((message) => message.thinking).length,
    6,
  );
});

/** What an endpoint counts that gives the model no reasoning of turns that are over. */
const forgetful = (body: Record<string, any>): number => {
  const last = body.messages.findLastIndex(
    (message: Record<string, unknown>) => message.role === 'user',
  );
  return tokenLen(
    JSON.stringify(
      body.messages.map((message: Record<string, unknown>, at: number) =>
        at < last ? { ...message, reasoning_content: undefined } : message,
      ),
    ),
  );
};
for (const cached of [true, false])
  test(`a conversation is not taken for full where the endpoint counts no reasoning of finished turns${cached ? '' : ', and names no cache'}`, async (t) => {
    const bodies = endpoint(t, { think: THOUGHT, count: forgetful, cached });
    const own = { context_window: 100000, output_limit: 2000 };
    const model = studio(t, { own });
    const messages: Message[] = [];
    for (let turn = 0; turn < 12; turn++) {
      messages.push({ id: `ask-${turn}`, role: 'user', content: `q ${turn}` });
      const { message, usage } = await model.complete({
        ...request(),
        messages,
        enforceBudget: true,
      });
      messages.push({ ...message, usage, request_model: model.model });
    }
    messages.push(next);
    const frame = { system: '', tools: [], messages };
    const last = bodies.at(-1)!;
    assert.ok(counted(last) > 20_000 && forgetful(last) < 2000);
    // Once two turns with reasoning behind them have been counted, none of it is reckoned with
    const measured = requestBudget(model, frame).input;
    assert.ok(measured < 4500, String(measured));
    // A new conversation without any is not measured the smaller for it
    const plain = {
      id: 'long',
      role: 'user' as const,
      content: 'word '.repeat(8000),
    };
    const other = requestBudget(model, { ...frame, messages: [plain] });
    assert.ok(other.input >= 9000, String(other.input));
    // After a restart the stored answers say the same
    const again = studio(t, { own });
    recallInputReceipts(again, messages);
    assert.equal(requestBudget(again, frame).input, measured);
  });

test('an endpoint that counts the reasoning of finished turns is reckoned with as it counts', async (t) => {
  const bodies = endpoint(t, { think: THOUGHT });
  const model = studio(t, {
    own: { context_window: 100000, output_limit: 2000 },
  });
  const messages: Message[] = [];
  for (let turn = 0; turn < 8; turn++) {
    messages.push({ id: `ask-${turn}`, role: 'user', content: `q ${turn}` });
    const { message, usage } = await model.complete({
      ...request(),
      messages,
      enforceBudget: true,
    });
    messages.push({ ...message, usage, request_model: model.model });
  }
  messages.push(next);
  const { input } = requestBudget(model, { system: '', tools: [], messages });
  assert.ok(input >= counted(bodies.at(-1)!) + 2000, String(input));
});

test('a question without thinking says nothing of what the endpoint counts in the turns', async (t) => {
  const thinks = (body: Record<string, any>) =>
    body.thinking?.type !== 'disabled';
  // It gives the model the reasoning of earlier turns while that thinks, and none otherwise
  const bodies = endpoint(t, {
    think: THOUGHT,
    count: (body) =>
      thinks(body)
        ? counted(body)
        : counted({
            messages: body.messages.map((message: object) => ({
              ...message,
              reasoning_content: undefined,
            })),
          }),
  });
  const model = studio(t, {
    base: 'https://api.deepseek.com',
    model: 'deepseek-v4-pro',
    own: { context_window: 100000, output_limit: 2000 },
  });
  const messages: Message[] = [];
  const ask = (over: Partial<ModelRequest> = {}) =>
    model.complete({ ...request(), messages, enforceBudget: true, ...over });
  for (let turn = 0; turn < 6; turn++) {
    messages.push({ id: `ask-${turn}`, role: 'user', content: `q ${turn}` });
    const { message, usage } = await ask();
    messages.push({ ...message, usage, request_model: model.model });
  }
  messages.push(next);
  const frame = { system: '', tools: [], messages };
  const { input } = requestBudget(model, frame);
  await ask({ effort: '' });
  assert.equal(thinks(bodies.at(-1)!), false);
  assert.ok(
    replayed(bodies.at(-1)!).every(Boolean),
    'it was sent all the same',
  );
  assert.equal(requestBudget(model, frame).input, input);
});

test('reasoning that is text alone stays with its answer when older tool output is pruned', async (t) => {
  const bodies = endpoint(t);
  const model = studio(t);
  const messages: Message[] = [];
  for (let step = 0; step < 3; step++) {
    const { message } = await model.complete(request(messages));
    const call = { id: `call-${step}`, name: 'read_file', args: { step } };
    messages.push(
      { ...message, tool_calls: [call] },
      {
        id: `result-${step}`,
        role: 'tool',
        content: 'x'.repeat(40000),
        tool_call_id: call.id,
        name: call.name,
        status: 'success',
      },
    );
  }
  const state = nextPruneState(messages, emptyContextState(), {
    protectTokens: 10000,
  });
  assert.deepEqual(state.prunedIds, ['result-0', 'result-1']);
  await model.complete(request(pruneMessages(messages, state)));
  const body = bodies.at(-1)!;
  assert.match(
    JSON.stringify(body.messages),
    /older tool output pruned to free context/,
  );
  assert.deepEqual(replayed(body), ['thought 1', 'thought 2', 'thought 3']);
});

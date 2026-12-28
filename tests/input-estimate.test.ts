import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { GatewayModel } from '../src/model.js';
import { AgentRuntime } from '../src/runtime.js';
import { ExtensionHost } from '../src/extensions.js';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import {
  keepInputReceipt,
  providerInputEstimate,
  recallInputReceipts,
  receiptFactor,
  requestBudget,
  type InputReceipt,
} from '../src/request_budget.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import type { ChatModel, Message, ModelRequest } from '../src/types.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  isolatedRuntimeOptions,
} from './helpers.js';

/**
 * A Chat Completions endpoint that reports a count of its own for Circle's estimate of the
 * request, and what it read of that from its cache: nothing, unless `cached` says otherwise,
 * and no such field at all when `cached` gives none.
 */
async function fixture(
  t: Parameters<typeof scratch>[0],
  reported: (estimate: number) => number,
  window = 32000,
  cached: (estimate: number) => number | undefined = () => 0,
) {
  const home = scratch(t);
  const bodies: Record<string, any>[] = [];
  const server = createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = JSON.parse(data);
    bodies.push(body);
    const estimate = providerInputEstimate({
      system: body.system,
      messages: body.messages,
      tools: body.tools,
    });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      'data: ' +
        JSON.stringify({
          choices: [
            { index: 0, delta: { content: 'answer' }, finish_reason: 'stop' },
          ],
          usage: {
            prompt_tokens: reported(estimate),
            completion_tokens: 5,
            ...(cached(estimate) === undefined
              ? {}
              : { prompt_tokens_details: { cached_tokens: cached(estimate) } }),
          },
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  cleanupServer(t, server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  saveCredentials({ api_key: 'synthetic-only' }, home);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    protocol: 'openai',
    base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    model: 'fixture',
  };
  settings.default_thinking = 'medium';
  settings.models.fixture = {
    context_window: window,
    input_limit: window,
    output_limit: 4096,
  };
  const model = new GatewayModel(settings, home, undefined, {
    wait: async () => {},
  });
  return { model, bodies, home };
}
const request = (content: string): ModelRequest => ({
  system: 'Answer with synthetic data.',
  messages: [{ id: 'prompt', role: 'user', content }],
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
  // As the conversation sends it: the answer then carries the budget of its request.
  enforceBudget: true,
});
const long = 'word '.repeat(4000);

test('a connection measures the next request by what the endpoint reported for the last', async (t) => {
  const f = await fixture(t, (estimate) => Math.round(estimate * 0.5));
  const before = requestBudget(f.model, request(long));
  assert.equal(before.factor, 1.5);
  assert.equal(before.input, Math.ceil(before.estimate * 1.5));
  const answer = await f.model.complete(request(long));
  assert.equal(
    answer.usage.input_tokens,
    Math.round(before.estimate * 0.5),
    'the endpoint counted half of the estimate',
  );
  const after = requestBudget(f.model, request(long));
  assert.equal(after.estimate, before.estimate);
  assert.ok(
    Math.abs(after.factor - 0.55) < 0.001,
    `the receipt and a tenth of headroom, not ${after.factor}`,
  );
  assert.equal(after.input, Math.ceil(after.estimate * after.factor));
  assert.ok(after.input >= answer.usage.input_tokens);
});

test('an endpoint that counts more than the estimate raises the measure', async (t) => {
  const f = await fixture(t, (estimate) => estimate * 2);
  await f.model.complete(request(long));
  assert.ok(
    Math.abs(requestBudget(f.model, request(long)).factor - 2.2) < 0.001,
  );
});

test("a gateway's placeholder count is not believed", async (t) => {
  const f = await fixture(t, () => 100);
  await f.model.complete(request(long));
  assert.equal(f.model.inputEstimateFactor, undefined);
  assert.equal(requestBudget(f.model, request(long)).factor, 1.5);
});

test('a small request does not measure a long conversation that has a receipt of its own size', () => {
  const receipts: InputReceipt[] = [];
  assert.equal(receiptFactor(receipts, 1000), undefined);
  keepInputReceipt(receipts, 400000, 220000);
  // A title request: the endpoint's fixed overhead is most of what it counts.
  keepInputReceipt(receipts, 200, 600);
  assert.ok(Math.abs(receiptFactor(receipts, 500000)! - 0.55 * 1.1) < 0.001);
  assert.ok(Math.abs(receiptFactor(receipts, 300)! - 3 * 1.1) < 0.001);
  // Nothing of its size: every receipt counts, the cautious one first.
  const small: InputReceipt[] = [];
  keepInputReceipt(small, 200, 600);
  assert.ok(Math.abs(receiptFactor(small, 500000)! - 3.3) < 0.001);
  // No count, a zero and a placeholder leave the receipts as they were.
  keepInputReceipt(small, 0, 600);
  keepInputReceipt(small, 500000, 0);
  keepInputReceipt(small, 500000, 100);
  assert.equal(small.length, 1);
  for (let i = 0; i < 100; i++) keepInputReceipt(small, 1000, 1000);
  assert.equal(small.length, 32);
  // The oldest is the one that goes: the factor follows what the endpoint counts now.
  assert.ok(Math.abs(receiptFactor(small, 300)! - 1.1) < 0.001);
});

test('a request is counted from the newest answer and only what was added since is estimated', async (t) => {
  const f = await fixture(t, (estimate) => Math.round(estimate * 0.5));
  const first = request(long);
  const answered = await f.model.complete(first);
  const answer: Message = {
    ...answered.message,
    usage: answered.usage,
    // What the conversation stores with each answer.
    request_model: 'fixture',
  };
  const receipt = {
    input: answered.usage.input_tokens,
    estimate: answer.request_budget!.estimate,
  };
  const grown: ModelRequest = {
    ...first,
    messages: [
      ...first.messages,
      answer,
      { id: 'more', role: 'user', content: 'more '.repeat(800) },
    ],
  };
  const budget = requestBudget(f.model, grown);
  assert.deepEqual(budget.anchor, receipt);
  assert.ok(budget.estimate > receipt.estimate);
  assert.equal(
    budget.input,
    Math.ceil(receipt.input + (budget.estimate - receipt.estimate) * 1.5),
    'the receipt, and the addition at the unmeasured factor',
  );
  assert.ok(
    budget.input < budget.estimate * 1.5,
    'less than the whole frame at the unmeasured factor',
  );
  // The model measures the request it sends the same way.
  const next = await f.model.complete(grown);
  assert.deepEqual(next.message.request_budget!.anchor, receipt);
  assert.equal(next.message.request_budget!.input, budget.input);
  assert.ok(next.usage.input_tokens <= budget.input);

  // Summarized since: the frame is smaller than the one the receipt measured.
  const summarized = requestBudget(f.model, {
    ...first,
    messages: [answer, { id: 'short', role: 'user', content: 'and then?' }],
  });
  assert.equal(summarized.anchor, undefined);
  assert.equal(
    summarized.input,
    Math.ceil(summarized.estimate * summarized.factor),
  );
  // Another model's or connection's answer, and a stopped one, measure nothing here.
  for (const foreign of [
    { request_model: 'another' },
    { interrupted: true },
    {
      request_budget: { ...answer.request_budget!, identity: 'another' },
    },
  ])
    assert.equal(
      requestBudget(f.model, {
        ...grown,
        messages: [first.messages[0]!, { ...answer, ...foreign }],
      }).anchor,
      undefined,
    );
});

test('a placeholder count anchors nothing', async (t) => {
  const f = await fixture(t, () => 100);
  const first = request(long);
  const answered = await f.model.complete(first);
  const budget = requestBudget(f.model, {
    ...first,
    messages: [
      ...first.messages,
      { ...answered.message, usage: answered.usage, request_model: 'fixture' },
      { id: 'more', role: 'user', content: 'more' },
    ],
  });
  assert.equal(budget.anchor, undefined);
  assert.equal(budget.input, Math.ceil(budget.estimate * 1.5));
});

for (const stored of [true, false])
  test(`a reopened long conversation ${stored ? 'is measured by its stored receipts and left whole' : 'without receipts is summarized at the unmeasured factor'}`, async (t) => {
    const f = await fixture(t, (estimate) => Math.round(estimate * 0.5));
    const store = new CheckpointStore(f.home);
    cleanup(t, () => store.close());
    const session = store.create(f.home, 'reopened', 'synthetic reopened');
    store.claimSession(session.id);
    const system = 'Answer with synthetic data.';
    // 19,000 estimated tokens in a 32,000 window: over 85% of it at 1.5, a third at 0.55.
    const user: Message = {
      id: 'asked',
      role: 'user',
      content: 'word '.repeat(15200),
    };
    const sent = requestBudget(f.model, {
      system,
      tools: [],
      messages: [user],
    });
    assert.ok(sent.input >= sent.window * 0.85, 'unmeasured, it would compact');
    store.append(session.id, [
      user,
      {
        id: 'answered',
        role: 'assistant',
        content: 'a short answer',
        request_model: 'fixture',
        // What the gateway model records with each answer.
        ...(stored
          ? {
              request_budget: sent,
              usage: {
                input_tokens: Math.round(sent.estimate * 0.5),
                output_tokens: 5,
                cache_read_tokens: 0,
              },
            }
          : {}),
      },
      { id: 'next', role: 'user', content: 'and then?' },
    ]);
    assert.equal(f.model.inputEstimateFactor, undefined, 'a fresh connection');
    const context = new ContextManager(store, join(f.home, 'data'));
    const projected = await context.prepare(
      session.id,
      f.model,
      system,
      [],
      new AbortController().signal,
    );
    const operations = store.compactions.operations(session.id);
    if (stored) {
      assert.equal(f.bodies.length, 0, 'no summary was requested');
      assert.equal(operations.length, 0);
      assert.equal(
        projected.find((message) => message.id === 'asked')?.content,
        user.content,
      );
      assert.ok(Math.abs(f.model.inputEstimateFactor! - 0.55) < 0.001);
    } else {
      assert.ok(f.bodies.length > 0, 'a summary was requested');
      assert.equal(operations.at(-1)?.snapshot.trigger, 'auto');
    }
  });

test("a stopped step's estimated usage and another connection's receipts are not recalled", async (t) => {
  const f = await fixture(t, (estimate) => estimate);
  const store = new CheckpointStore(f.home);
  cleanup(t, () => store.close());
  const session = store.create(f.home, 'foreign', 'synthetic foreign');
  store.claimSession(session.id);
  const budget = requestBudget(f.model, request('short'));
  const receipt = {
    request_model: 'fixture',
    request_budget: budget,
    usage: { input_tokens: 4000, output_tokens: 1, cache_read_tokens: 0 },
  };
  store.append(session.id, [
    { id: 'u', role: 'user', content: 'short' },
    {
      id: 'stopped',
      role: 'assistant',
      content: 'cut',
      ...receipt,
      interrupted: true,
    },
    {
      id: 'other-model',
      role: 'assistant',
      content: 'a',
      ...receipt,
      request_model: 'another',
    },
    {
      id: 'other-connection',
      role: 'assistant',
      content: 'b',
      ...receipt,
      request_budget: { ...budget, identity: 'another connection' },
    },
    { id: 'u2', role: 'user', content: 'again' },
  ]);
  await new ContextManager(store, join(f.home, 'data')).prepare(
    session.id,
    f.model,
    'Answer with synthetic data.',
    [],
    new AbortController().signal,
  );
  assert.equal(f.model.inputEstimateFactor, undefined);
});

/** An answer as the conversation stores it. */
const stored = (
  answered: Awaited<ReturnType<GatewayModel['complete']>>,
): Message => ({
  ...answered.message,
  usage: answered.usage,
  request_model: 'fixture',
});
const after = (
  first: ModelRequest,
  messages: Message[],
  content: string,
): ModelRequest => ({
  ...first,
  messages: [
    ...first.messages,
    ...messages,
    { id: 'next-' + messages.length, role: 'user', content },
  ],
});

test('the newest of several answers is the one a request is counted from, a stopped one passed over', async (t) => {
  const f = await fixture(t, (estimate) => Math.round(estimate * 0.5));
  const first = request(long);
  const one = stored(await f.model.complete(first));
  const second = after(first, [one], 'more '.repeat(800));
  const two = stored(await f.model.complete(second));
  const receipt = {
    input: two.usage!.input_tokens,
    estimate: two.request_budget!.estimate,
  };
  assert.notEqual(receipt.estimate, one.request_budget!.estimate);
  const third = after(first, [one, second.messages.at(-1)!, two], 'again');
  assert.deepEqual(requestBudget(f.model, third).anchor, receipt);
  const stopped = after(
    first,
    [
      one,
      second.messages.at(-1)!,
      two,
      { ...two, id: 'stopped', interrupted: true },
    ],
    'again',
  );
  assert.deepEqual(requestBudget(f.model, stopped).anchor, receipt);
});

test("what was added since the receipt is counted at the connection's own factor when that is above the unmeasured one", async (t) => {
  const f = await fixture(t, (estimate) => estimate * 2);
  const first = request(long);
  const answer = stored(await f.model.complete(first));
  const budget = requestBudget(
    f.model,
    after(first, [answer], 'more '.repeat(800)),
  );
  assert.ok(budget.anchor);
  assert.ok(Math.abs(budget.factor - 2.2) < 0.001);
  assert.equal(
    budget.input,
    Math.ceil(
      budget.anchor.input +
        (budget.estimate - budget.anchor.estimate) * budget.factor,
    ),
  );
});

test("a small request's receipt does not measure the connection's long requests", async (t) => {
  // A fixed overhead on every request: most of what a title counts, little of a conversation.
  const f = await fixture(t, (estimate) =>
    estimate < 200 ? estimate + 60 : Math.round(estimate * 0.5),
  );
  await f.model.complete({ ...request('hi'), enforceBudget: false });
  await f.model.complete(request(long));
  const budget = requestBudget(f.model, request(long));
  assert.ok(Math.abs(budget.factor - 0.55) < 0.001, `not ${budget.factor}`);
});

test('an endpoint that does not say what it read from its cache can raise the measure and not lower it', async (t) => {
  // Its count may be of what it did not read there alone: half the estimate here.
  const f = await fixture(
    t,
    (estimate) => Math.round(estimate * 0.5),
    32000,
    () => undefined,
  );
  const first = request(long);
  const answered = await f.model.complete(first);
  assert.equal(answered.message.cache_reported, false);
  const same = requestBudget(f.model, first);
  assert.equal(same.factor, 1.5, 'the unmeasured factor at least');
  assert.equal(same.input, Math.ceil(same.estimate * 1.5));
  const grown = requestBudget(
    f.model,
    after(first, [stored(answered)], 'more '.repeat(800)),
  );
  assert.equal(grown.anchor, undefined, 'and no request is counted from it');
  assert.equal(grown.input, Math.ceil(grown.estimate * 1.5));
  // A count above the estimate is believed whoever reports it.
  const more = await fixture(
    t,
    (estimate) => estimate * 2,
    32000,
    () => undefined,
  );
  await more.model.complete(request(long));
  assert.ok(
    Math.abs(requestBudget(more.model, request(long)).factor - 2.2) < 0.001,
  );
});

test('a relay that counts what it read from its cache beside its input is counted whole', async (t) => {
  // A Messages count passed through unchanged: the input is what was not read from cache.
  // The first request reads nothing there, the second nine tenths, the third four tenths.
  const shares = [0, 0.9, 0.4];
  let step = 0;
  const f = await fixture(
    t,
    (estimate) => Math.round(estimate * (1 - shares[step]!)),
    64000,
    (estimate) => Math.round(estimate * shares[step]!),
  );
  const first = request(long);
  const one = stored(await f.model.complete(first));
  step = 1;
  const second = after(first, [one], 'more '.repeat(800));
  const two = stored(await f.model.complete(second));
  assert.ok(two.usage!.cache_read_tokens > two.usage!.input_tokens);
  const whole = two.request_budget!.estimate;
  const third = after(
    first,
    [one, second.messages.at(-1)!, two],
    'more '.repeat(800),
  );
  // The input and the cache beside it: the endpoint's whole count, not its tenth.
  assert.deepEqual(requestBudget(f.model, third).anchor, {
    input: two.usage!.input_tokens + two.usage!.cache_read_tokens,
    estimate: whole,
  });
  assert.ok(Math.abs(f.model.estimateFactorFor(whole)! - 1.1) < 0.001);
  step = 2;
  // A later count with less read from cache than not is as partial, on the connection
  // that has shown how it counts.
  const three = stored(await f.model.complete(third));
  assert.ok(three.usage!.cache_read_tokens < three.usage!.input_tokens);
  const fourth = after(
    first,
    [one, second.messages.at(-1)!, two, third.messages.at(-1)!, three],
    'and then?',
  );
  assert.deepEqual(requestBudget(f.model, fourth).anchor, {
    input: three.usage!.input_tokens + three.usage!.cache_read_tokens,
    estimate: three.request_budget!.estimate,
  });
});

test('a connection that has measured is not fed stored receipts again', () => {
  const noted: unknown[][] = [];
  const model = {
    model: 'm',
    contextWindow: 10000,
    inputEstimateFactor: 1.2 as number | undefined,
    noteInputReceipt: (...receipt: unknown[]) => noted.push(receipt),
    complete: async () => {
      throw new Error('unused');
    },
  };
  const messages: Message[] = [
    {
      id: 'a',
      role: 'assistant',
      content: 'x',
      request_model: 'm',
      usage: { input_tokens: 1000, output_tokens: 1, cache_read_tokens: 0 },
      request_budget: {
        ...requestBudget(model as ChatModel, {
          system: '',
          tools: [],
          messages: [],
        }),
        estimate: 1000,
      },
    },
  ];
  recallInputReceipts(model as ChatModel, messages);
  assert.deepEqual(noted, []);
  model.inputEstimateFactor = undefined;
  recallInputReceipts(model as ChatModel, messages);
  assert.deepEqual(noted, [[1000, 1000, true, undefined]]);
  // An answer whose endpoint named no cache is recalled as the partial count it may be.
  noted.length = 0;
  recallInputReceipts(model as ChatModel, [
    { ...messages[0]!, cache_reported: false },
  ]);
  assert.deepEqual(noted, [[1000, 1000, false, undefined]]);
});

test("an extension's model wrapper passes receipts on to the model and reads its factor", async (t) => {
  const f = await fixture(t, (estimate) => Math.round(estimate * 0.5));
  const root = scratch(t);
  const wrapper = new ExtensionHost({
    workspace: root,
    home: root,
    trusted: false,
  }).model(f.model);
  assert.equal(wrapper.reportsAttempts, true);
  wrapper.noteInputReceipt!(1000, 500);
  assert.ok(Math.abs(wrapper.estimateFactorFor!(1000)! - 0.55) < 0.001);
  assert.ok(Math.abs(f.model.inputEstimateFactor! - 0.55) < 0.001);
  wrapper.noteInputReceipt!(1000, 500, false);
  assert.equal(wrapper.estimateFactorFor!(1000), 1.5);
});

for (const protocol of ['openai', 'responses', 'anthropic'] as const)
  test(`a conversation stores with each answer what the next request is counted from (${protocol})`, async (t) => {
    const server = createServer(async (request, response) => {
      let data = '';
      for await (const chunk of request) data += chunk;
      const body = data ? JSON.parse(data) : {};
      const reported = Math.round(
        providerInputEstimate(
          protocol === 'responses'
            ? {
                system: body.instructions,
                messages: body.input,
                tools: body.tools,
              }
            : {
                system: body.system,
                messages: body.messages,
                tools: body.tools,
              },
        ) * 0.5,
      );
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, data: Record<string, unknown>) =>
        response.write(
          `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
        );
      if (protocol === 'openai')
        response.write(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  index: 0,
                  delta: { content: 'answered' },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: reported,
                completion_tokens: 2,
                prompt_tokens_details: { cached_tokens: 0 },
              },
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      else if (protocol === 'responses') {
        event('response.output_item.done', {
          output_index: 0,
          item: {
            type: 'message',
            id: 'm',
            role: 'assistant',
            content: [
              { type: 'output_text', text: 'answered', annotations: [] },
            ],
          },
        });
        event('response.completed', {
          response: {
            id: 'r',
            model: 'fixture',
            status: 'completed',
            usage: {
              input_tokens: reported,
              output_tokens: 2,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        });
      } else {
        event('message_start', {
          message: {
            id: 'm',
            type: 'message',
            role: 'assistant',
            model: 'fixture',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: reported,
              output_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
          },
        });
        event('content_block_start', {
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        event('content_block_delta', {
          index: 0,
          delta: { type: 'text_delta', text: 'answered' },
        });
        event('content_block_stop', { index: 0 });
        event('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 2 },
        });
        event('message_stop', {});
      }
      response.end();
    });
    cleanupServer(t, server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const root = scratch(t);
    const home = join(root, 'home');
    const settings = defaultSettings();
    settings.auth = {
      ...settings.auth,
      protocol,
      base_url:
        `http://127.0.0.1:${(server.address() as { port: number }).port}` +
        (protocol === 'anthropic' ? '' : '/v1'),
      model: 'fixture',
    };
    settings.models.fixture = { context_window: 60000, output_limit: 2000 };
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
    await runtime.harness.run('first question');
    await runtime.harness.run('second question');
    const answers = runtime.store
      .messages(runtime.session.id)
      .filter((message) => message.role === 'assistant');
    assert.equal(answers.length, 2);
    assert.equal(answers[0]!.request_budget!.anchor, undefined);
    assert.deepEqual(answers[1]!.request_budget!.anchor, {
      input: answers[0]!.usage!.input_tokens,
      estimate: answers[0]!.request_budget!.estimate,
    });
  });

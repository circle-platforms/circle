import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { GatewayModel } from '../src/model.js';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import {
  keepInputReceipt,
  providerInputEstimate,
  receiptFactor,
  requestBudget,
  type InputReceipt,
} from '../src/request_budget.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import type { Message, ModelRequest } from '../src/types.js';
import { cleanup, cleanupServer, scratch } from './helpers.js';

/** A Chat Completions endpoint that reports `share` of Circle's own estimate as the input. */
async function fixture(
  t: Parameters<typeof scratch>[0],
  reported: (estimate: number) => number,
  window = 32000,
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
          usage: { prompt_tokens: reported(estimate), completion_tokens: 5 },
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

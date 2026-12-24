import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GatewayModel } from '../src/model.js';
import {
  isMissingReasoningError,
  isReasoningContentError,
  rejectedParameters,
} from '../src/model_guard.js';
import { defaultSettings } from '../src/settings.js';
import type { Message, ModelRequest } from '../src/types.js';
import { scratch } from './helpers.js';

// An endpoint that wants the reasoning of every earlier step back, and a conversation in which
// another model made one: it holds none that this endpoint may be sent.

type Protocol = 'openai' | 'responses' | 'anthropic';
type Test = Parameters<typeof scratch>[0] & {
  mock: { method(...args: any[]): unknown };
};
/** What a request sends back of each step that called a tool: its reasoning, or undefined. */
const STEPS: Record<Protocol, (body: Record<string, any>) => unknown[]> = {
  openai: (body) =>
    body.messages
      .filter((message: any) => message.tool_calls)
      .map((message: any) => message.reasoning_content),
  anthropic: (body) =>
    body.messages
      .filter(
        (message: any) =>
          message.role === 'assistant' &&
          message.content.some((block: any) => block.type === 'tool_use'),
      )
      .map(
        (message: any) =>
          message.content.find((block: any) => block.type === 'thinking')
            ?.thinking,
      ),
  responses: (body) =>
    body.input.flatMap((item: any, index: number) => {
      const before = body.input[index - 1];
      return item.type !== 'function_call'
        ? []
        : [before?.type === 'reasoning' ? before.content[0].text : undefined];
    }),
};
/** DeepSeek's words on each protocol on 2026-12-24. */
const REFUSALS: Record<Protocol, string> = {
  openai:
    'The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: 1)',
  anthropic:
    'The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: 1)',
  responses:
    'The `reasoning_text` in the thinking mode must be passed back to the API. (request_id: 1)',
};
/** An answer with a tool call, after some thought. */
function events(protocol: Protocol, index: number): string {
  const line = (data: any) =>
    (data.type ? `event: ${data.type}\n` : '') +
    `data: ${JSON.stringify(data)}\n\n`;
  const id = `call_${index}`;
  if (protocol === 'openai')
    return (
      line({
        choices: [
          {
            index: 0,
            delta: {
              reasoning_content: `thought ${index}`,
              tool_calls: [
                {
                  index: 0,
                  id,
                  type: 'function',
                  function: { name: 'ready', arguments: '{}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }) + 'data: [DONE]\n\n'
    );
  if (protocol === 'anthropic')
    return [
      {
        type: 'message_start',
        message: {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'test-model',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'thinking',
          thinking: `thought ${index}`,
          signature: 'signed',
        },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id, name: 'ready', input: {} },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ]
      .map(line)
      .join('');
  const item = {
    type: 'function_call',
    id: 'fc_1',
    call_id: id,
    name: 'ready',
    arguments: '{}',
  };
  return [
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        model: 'test-model',
        status: 'completed',
        usage: { input_tokens: 10, output_tokens: 4 },
      },
    },
  ]
    .map(line)
    .join('');
}
function strict(
  t: Test,
  protocol: Protocol,
  accepts = (sent: unknown[]) => sent.every((text) => text),
  refusal = REFUSALS[protocol],
) {
  const bodies: Record<string, any>[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return accepts(STEPS[protocol](body))
        ? new Response(events(protocol, bodies.length), {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        : new Response(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: refusal,
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
    },
  );
  return bodies;
}
function connect(
  t: Test,
  protocol: Protocol,
  own: Record<string, unknown> = {},
): GatewayModel {
  const settings = defaultSettings();
  settings.auth.protocol = protocol;
  settings.auth.base_url = 'https://strict.example.com/v1';
  settings.auth.model = 'test-model';
  settings.models['test-model'] = own;
  return new GatewayModel(
    settings,
    scratch(t),
    undefined,
    { wait: async () => {} },
    undefined,
    'fixture',
  );
}
const result = (id: string): Message => ({
  id: 'result-' + id,
  role: 'tool',
  name: 'ready',
  tool_call_id: id,
  status: 'success',
  content: 'ok',
});
const THEIRS = 'what another model thought';
const request = (more: Message[] = []): ModelRequest => ({
  system: 'system',
  messages: [
    { id: 'user', role: 'user', content: 'hello' },
    {
      id: 'theirs',
      role: 'assistant',
      content: '',
      thinking: THEIRS,
      thinking_scope: 'another connection',
      tool_calls: [{ id: 'call_theirs', name: 'ready', args: {} }],
    },
    result('call_theirs'),
    ...more,
  ],
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
});

for (const protocol of ['openai', 'responses', 'anthropic'] as const)
  test(`a conversation goes on when another model made its earlier steps and the endpoint wants their reasoning: ${protocol}`, async (t) => {
    const bodies = strict(t as Test, protocol);
    const model = connect(t as Test, protocol);
    const { message } = await model.complete(request());
    assert.equal(message.tool_calls?.length, 1);
    assert.equal(bodies.length, 2, 'refused once, and asked again');
    assert.deepEqual(STEPS[protocol](bodies[0]!), [undefined]);
    assert.deepEqual(STEPS[protocol](bodies[1]!), [' ']);
    // From then on at once. What this model thought itself goes back as it was
    const call = message.tool_calls![0]!.id;
    await model.complete(request([message, result(call)]));
    assert.equal(bodies.length, 3);
    assert.deepEqual(
      STEPS[protocol](bodies[2]!),
      protocol === 'responses' ? [' ', ' '] : [' ', 'thought 2'],
    );
    // Another model's reasoning is given to nobody
    assert.equal(JSON.stringify(bodies).includes(THEIRS), false);
  });

for (const protocol of ['openai', 'responses', 'anthropic'] as const)
  test(`requests of one connection that are refused at the same time are each sent again: ${protocol}`, async (t) => {
    const bodies = strict(t as Test, protocol);
    const model = connect(t as Test, protocol);
    const answers = await Promise.all(
      Array.from({ length: 3 }, () => model.complete(request())),
    );
    assert.equal(answers.length, 3);
    assert.equal(bodies.length, 6);
  });

test('so are those whose reasoning the endpoint does not take', async (t) => {
  const bodies = strict(
    t as Test,
    'openai',
    (sent) => !sent.some((text) => String(text).includes('thought')),
    'messages[4]: unknown field reasoning_content',
  );
  const model = connect(t as Test, 'openai');
  const { message } = await model.complete(request());
  const more = [message, result(message.tool_calls![0]!.id)];
  await Promise.all(
    Array.from({ length: 3 }, () => model.complete(request(more))),
  );
  assert.equal(bodies.length, 1 + 6);
  await model.complete(request(more));
  assert.equal(bodies.length, 1 + 6 + 1, 'and from then on left out');
});

test('an endpoint that does not say what it refuses is asked once without the reasoning, until it has taken some', async (t) => {
  const vague = strict(
    t as Test,
    'openai',
    (sent) => !sent.some((text) => String(text).includes('thought')),
    'body/messages/4 must NOT have more fields',
  );
  const model = connect(t as Test, 'openai');
  const { message } = await model.complete(request());
  const more = [message, result(message.tool_calls![0]!.id)];
  await model.complete(request(more));
  assert.equal(vague.length, 3);
  await model.complete(request(more));
  assert.equal(vague.length, 4, 'and from then on left out');

  // One that refuses the request without it as well says why the first time
  let broken = false;
  const bad = strict(t as Test, 'openai', () => !broken, 'no such luck');
  const taken = connect(t as Test, 'openai');
  const first = await taken.complete(request());
  const next = [first.message, result(first.message.tool_calls![0]!.id)];
  broken = true;
  await assert.rejects(taken.complete(request(next)), /no such luck/);
  assert.equal(bad.length, 3);
  broken = false;
  await taken.complete(request(next));
  assert.ok(
    STEPS.openai(bad.at(-1)!).includes('thought 1'),
    'it is sent again',
  );
  // Now it has taken some: a refusal is about something else
  broken = true;
  await assert.rejects(taken.complete(request(next)), /no such luck/);
  assert.equal(bad.length, 5);
});

test('the space stands in where the setting keeps the reasoning back too, and a refusal that stays is not asked again and again', async (t) => {
  const bodies = strict(t as Test, 'openai');
  const off = connect(t as Test, 'openai', { replay_reasoning: false });
  const { message } = await off.complete(request());
  await off.complete(request([message, result(message.tool_calls![0]!.id)]));
  assert.deepEqual(STEPS.openai(bodies.at(-1)!), [' ', ' ']);
  assert.equal(bodies.length, 3);

  const refused = strict(t as Test, 'openai', () => false);
  const model = connect(t as Test, 'openai');
  await assert.rejects(model.complete(request()), /must be passed back/);
  assert.equal(refused.length, 2);
  await assert.rejects(model.complete(request()), /must be passed back/);
  assert.equal(refused.length, 3);
});

test('an endpoint that misses the reasoning is told apart from one that refuses it', () => {
  const said = (status: number, message: string) =>
    Object.assign(new Error(message), { status });
  for (const text of [
    ...Object.values(REFUSALS),
    '400 thinking is enabled but reasoning_content is missing in assistant tool call message at index 2',
    '400 Missing required parameter: messages[3].reasoning_content',
  ]) {
    assert.equal(isMissingReasoningError(said(400, text)), true, text);
    assert.equal(isReasoningContentError(said(400, text)), false, text);
    assert.deepEqual(rejectedParameters(said(400, text)), [], text);
    // As the Anthropic client words it, with the whole answer
    const whole = JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: text },
    });
    assert.deepEqual(rejectedParameters(said(400, whole)), [], whole);
  }
  for (const text of [
    'messages[1]: unknown field reasoning_content',
    "'messages.2' : property 'reasoning_content' is unsupported",
    "'messages.2' : property 'reasoning' is unsupported",
    'messages.2.assistant.reasoning: Extra inputs are not permitted',
    // The refused value, and what other kinds of messages need, are in the same text
    '{"type":"extra_forbidden","loc":["body","messages",2,"assistant","reasoning_content"],"msg":"Extra inputs are not permitted","input":"the import is missing, and the field is required"}',
    '[{"type":"missing","loc":["body","messages",2,"tool","tool_call_id"],"msg":"Field required"},{"type":"extra_forbidden","loc":["body","messages",2,"assistant","reasoning_content"]}]',
  ]) {
    assert.equal(isMissingReasoningError(said(400, text)), false, text);
    assert.equal(isReasoningContentError(said(400, text)), true, text);
  }
  // Without a place in a message the short name counts where one was sent with it
  for (const text of [
    "Additional properties are not allowed ('reasoning' was unexpected) - 'messages.2'",
    'json: unknown field "reasoning"',
    'Unknown name "reasoning" at \'messages[2]\': Cannot find field.',
    'messages[2]: unknown field reasoning',
    'body -> messages -> 2 -> reasoning: extra fields not permitted',
  ])
    assert.equal(
      isReasoningContentError(said(400, text), new Set(['reasoning'])),
      true,
      text,
    );
  // A refused depth is one, also in the words of a relay that repeats the whole answer
  for (const text of [
    "Unsupported parameter: 'reasoning.effort' is not supported with this model.",
    "Error code: 400 - {'error': {'message': \"Unsupported parameter: 'reasoning.effort' is not supported with this model.\"}}",
    '{"type":"error","error":{"type":"invalid_request_error","message":"Unsupported parameter: \'reasoning.effort\' is not supported with this model."}}',
  ]) {
    const error = said(400, text);
    assert.equal(isReasoningContentError(error), false, text);
    assert.equal(
      isReasoningContentError(error, new Set(['reasoning'])),
      false,
      text,
    );
    assert.ok(rejectedParameters(error).length, text);
  }
  // Of the server's own trouble neither says anything
  assert.equal(isMissingReasoningError(said(500, REFUSALS.openai)), false);
  // Nor of what Claude says of an answer that has to start with its thinking
  assert.equal(
    isMissingReasoningError(
      said(
        400,
        'messages.1.content.0.type: Expected `thinking` or `redacted_thinking`, but found `tool_use`. When `thinking` is enabled, a final `assistant` message must start with a thinking block',
      ),
    ),
    false,
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { GatewayModel } from '../src/model.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import type { Message, ModelRequest } from '../src/types.js';
import { cleanupServer, scratch, isolatedRuntimeOptions } from './helpers.js';

interface Seen {
  session?: string;
  requestId?: string;
  turnState?: string;
  cacheKey?: unknown;
  /** The token this answer carried. */
  given: string;
}
const header = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;
const completed = {
  type: 'response.completed',
  response: {
    id: 'resp_1',
    model: 'gpt-test',
    status: 'completed',
    usage: { input_tokens: 10, output_tokens: 4 },
  },
};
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
  completed,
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
    type: 'response.function_call_arguments.delta',
    output_index: 0,
    item_id: 'fc_1',
    delta: '{}',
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
  completed,
];
/**
 * A Responses endpoint that gives every answer a sticky-routing token of its own, as the
 * plan route gives one to a request that brought none.
 */
async function endpoint(
  t: Parameters<typeof scratch>[0],
  answer: (
    body: Record<string, any>,
    count: number,
  ) => Record<string, unknown>[] = () => text('done'),
) {
  const seen: Seen[] = [];
  const server = createServer(async (request, response: ServerResponse) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : {};
    const given = 'token-' + (seen.length + 1);
    seen.push({
      session: header(request.headers.session_id),
      requestId: header(request.headers['x-client-request-id']),
      turnState: header(request.headers['x-codex-turn-state']),
      cacheKey: body.prompt_cache_key,
      given,
    });
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'x-codex-turn-state': given,
    });
    for (const event of answer(body, seen.length))
      response.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
    response.end();
  });
  cleanupServer(t, server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    protocol: 'responses',
    base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    model: 'gpt-test',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  return { seen, home, settings, model: new GatewayModel(settings, home) };
}
const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  system: 'you are circle',
  messages: [{ id: 'u', role: 'user', content: 'hello' } as Message],
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
  ...extra,
});

test('a Responses request names its conversation in the headers the plan route routes by', async (t) => {
  const f = await endpoint(t);
  await f.model.complete(request({ cacheKey: 'circle-one', turn: 'turn-1' }));
  // A side request, a session title or a summary, names no conversation.
  await f.model.complete(request());
  assert.deepEqual(
    f.seen.map(({ session, requestId, cacheKey }) => ({
      session,
      requestId,
      cacheKey,
    })),
    [
      {
        session: 'circle-one',
        requestId: 'circle-one',
        cacheKey: 'circle-one',
      },
      { session: undefined, requestId: undefined, cacheKey: undefined },
    ],
  );
});

test("an endpoint's sticky-routing token goes back with the later requests of its turn, and with no other request", async (t) => {
  const f = await endpoint(t);
  const send = (cacheKey: string, turn?: string) =>
    f.model.complete(request({ cacheKey, ...(turn ? { turn } : {}) }));
  await send('circle-one', 'turn-1'); // 1: brings none, is given token-1
  await send('circle-one', 'turn-1'); // 2
  await send('circle-one', 'turn-1'); // 3: the first token of the turn, not the one answer 2 carried
  await send('circle-two', 'turn-1'); // 4: another conversation, even with a turn of the same name
  await send('circle-two', 'turn-1'); // 5
  await send('circle-one', 'turn-2'); // 6: a new turn starts without the token of the turn before
  await send('circle-one', 'turn-2'); // 7
  await send('circle-one'); // 8: a request of no turn brings none and keeps none
  await send('circle-one', 'turn-2'); // 9
  await send('circle-two', 'turn-1'); // 10: the other conversation's turn kept its own
  assert.deepEqual(
    f.seen.map((item) => item.turnState),
    [
      undefined,
      'token-1',
      'token-1',
      undefined,
      'token-4',
      undefined,
      'token-6',
      undefined,
      'token-6',
      'token-4',
    ],
  );
  assert.ok(
    f.seen.every(
      (item, i) =>
        item.session ===
        (i === 3 || i === 4 || i === 9 ? 'circle-two' : 'circle-one'),
    ),
  );
});

test('the steps of one turn of a conversation bring the token back, and the next turn starts anew', async (t) => {
  // The first step of the first turn calls a tool, so the turn has a second step.
  const f = await endpoint(t, (body, count) =>
    body.prompt_cache_key && count === 1
      ? call('no_such_tool')
      : text('answered'),
  );
  const root = scratch(t);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: f.home,
      userHome: root,
      localContext: false,
      headless: true,
      bundledExtensions: false,
      model: f.model,
      settings: f.settings,
    }),
  );
  try {
    assert.equal((await runtime.harness.run('first')).answer, 'answered');
    assert.equal((await runtime.harness.run('second')).answer, 'answered');
  } finally {
    await runtime.close();
  }
  // Session titles and other side requests name no conversation; leave them out.
  const steps = f.seen.filter((item) => item.session);
  assert.equal(
    steps.length,
    3,
    'two steps of the first turn and one of the second',
  );
  assert.ok(steps.every((item) => item.session === runtime.session.id));
  assert.ok(steps.every((item) => item.requestId === runtime.session.id));
  assert.ok(steps.every((item) => item.cacheKey === runtime.session.id));
  assert.equal(steps[0]!.turnState, undefined);
  assert.equal(steps[1]!.turnState, steps[0]!.given, "the turn's own token");
  assert.equal(steps[2]!.turnState, undefined, 'a new turn brings none');
});

test('a conversation whose name no header can carry is still named in the body, and its request is sent', async (t) => {
  const f = await endpoint(t);
  // Not ASCII, a line break, and longer than the endpoint takes a request id.
  const names = ['会话-1', 'circle\none', 'c'.repeat(513)];
  for (const cacheKey of names)
    await f.model.complete(request({ cacheKey, turn: 'turn-1' }));
  await f.model.complete(
    request({ cacheKey: 'c'.repeat(512), turn: 'turn-1' }),
  );
  assert.deepEqual(
    f.seen.map(({ session, requestId, turnState, cacheKey }) => ({
      session,
      requestId,
      turnState,
      cacheKey,
    })),
    [
      ...names.map((cacheKey) => ({
        session: undefined,
        requestId: undefined,
        turnState: undefined,
        cacheKey,
      })),
      {
        session: 'c'.repeat(512),
        requestId: 'c'.repeat(512),
        turnState: undefined,
        cacheKey: 'c'.repeat(512),
      },
    ],
  );
});

test('a connection keeps the tokens of its 64 newest conversations', async (t) => {
  const f = await endpoint(t);
  const send = (cacheKey: string) =>
    f.model.complete(request({ cacheKey, turn: 'turn-1' }));
  for (let i = 0; i < 65; i++) await send('circle-' + i);
  await send('circle-64'); // the newest kept its token
  await send('circle-0'); // the oldest of 65 lost its own, and starts anew
  assert.deepEqual(
    f.seen.slice(65).map((item) => item.turnState),
    ['token-65', undefined],
  );
});

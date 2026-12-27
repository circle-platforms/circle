import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ModelGuard,
  BUDGETS,
  errorKind,
  retryAfterMs,
  backoffMs,
  rateLimitBudget,
  modelRetryLimit,
  workflowPatienceMs,
  RetriesExhausted,
} from '../src/model_guard.js';
import { GatewayModel } from '../src/model.js';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import { RepetitionMonitor } from '../src/text_repetition.js';
import type { ModelRequest, ModelResponse, ModelNotice } from '../src/types.js';
import { scratch, cleanup } from './helpers.js';
const answer = (content: string): ModelResponse => ({
  message: { id: crypto.randomUUID(), role: 'assistant', content },
  usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
});
const request = (): ModelRequest => ({
  system: 'system',
  messages: [{ id: 'user', role: 'user', content: 'hello' }],
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
});
const error = (
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
): Error => Object.assign(new Error(message), { status, ...extra });
function chunk(
  response: ServerResponse,
  delta: Record<string, unknown>,
  finish: string | null = null,
): void {
  response.write(
    'data: ' +
      JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      '\n\n',
  );
}
async function gateway(
  t: Parameters<typeof scratch>[0],
  handler: (
    request: IncomingMessage,
    response: ServerResponse,
    body: Record<string, unknown>,
  ) => void,
): Promise<string> {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const data of request) body += data;
    handler(request, response, body ? JSON.parse(body) : {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(
    t,
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}/v1`;
}
function model(
  t: Parameters<typeof scratch>[0],
  base: string,
  wait?: (ms: number, signal: AbortSignal) => Promise<void>,
  stallMs?: number,
): GatewayModel {
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth.base_url = base;
  settings.auth.model = 'test-model';
  settings.default_thinking = 'high';
  saveCredentials({ api_key: 'fake-key' }, home);
  return new GatewayModel(settings, home, undefined, { wait, stallMs });
}
test('retry classification distinguishes transient failures and never retries exhausted quota or unrelated client errors', () => {
  assert.equal(errorKind(error(429, 'rate limit')), 'rate_limit');
  assert.equal(errorKind(error(503, 'busy')), 'server');
  assert.equal(
    errorKind(Object.assign(new Error('network'), { code: 'ECONNRESET' })),
    'network',
  );
  for (const failure of [
    error(402, 'quota'),
    error(429, 'quota', { error: { code: 'insufficient_quota' } }),
    error(400, 'invalid request', {
      error: {
        type: 'invalid_request_error',
        message: 'Your credit balance is too low to access the API.',
      },
    }),
    error(401, 'key'),
    error(400, 'context too large'),
  ])
    assert.equal(errorKind(failure), undefined);
  // Model Studio's tokens-a-minute throttle is worded and coded like a used-up quota, and is a rate limit
  assert.equal(
    errorKind(
      error(
        429,
        '429 Allocated quota exceeded, please increase your quota limit. For details, see: https://example.com/error-code',
        { error: { code: 'insufficient_quota', type: 'insufficient_quota' } },
      ),
    ),
    'rate_limit',
  );
  assert.equal(
    errorKind(
      error(429, 'limited', {
        error: { code: 'Throttling.AllocationQuota', message: 'limited' },
      }),
    ),
    'rate_limit',
  );
  // An allowance that is used up for hours or days says the same words after another one, in the same code, and is not
  // sent again; nor is the sentence on a status that is not a rate limit, or an exhausted plan in other words
  const spent = (message: string) =>
    error(429, `429 ${message}`, {
      error: {
        code: 'insufficient_quota',
        type: 'insufficient_quota',
        message,
      },
    });
  for (const failure of [
    spent('hour allocated quota exceeded'),
    spent('week allocated quota exceeded'),
    spent('month allocated quota exceeded'),
    spent('Free allocated quota exceeded.'),
    spent('Your token-plan quota has been exhausted.'),
    error(429, '429 month allocated quota exceeded'),
    error(
      403,
      '403 Allocated quota exceeded, please increase your quota limit.',
      { error: { code: 'insufficient_quota' } },
    ),
  ])
    assert.equal(errorKind(failure), undefined, failure.message);
  assert.equal(
    retryAfterMs(
      error(429, 'slow', {
        headers: new Headers({ 'retry-after-ms': '7000' }),
      }),
    ),
    7000,
  );
  assert.equal(retryAfterMs(error(429, 'try again in 2 minutes')), 120000);
  assert.equal(backoffMs('network', 2), 12000);
});
test('a shared retry count, endpoint hints and no retry after streaming output', async () => {
  const notices: ModelNotice[] = [];
  const waits: number[] = [];
  const guard = new ModelGuard(() => false, {
    wait: async (ms) => {
      waits.push(ms);
    },
    random: () => 0.5,
  });
  const input = request();
  input.notice = (event) => notices.push(event);
  let call = 0;
  const result = await guard.execute(input, async () => {
    if (call++ === 0)
      throw error(429, 'limited', {
        headers: new Headers({ 'retry-after': '7' }),
      });
    if (call === 2) throw error(503, 'server');
    return answer('done');
  });
  assert.equal(result.message.content, 'done');
  assert.deepEqual(waits, [7000, 4000]);
  assert.deepEqual(
    notices.map((event) => event.kind),
    ['rate_limit', 'server'],
  );
  let attempts = 0;
  await assert.rejects(
    guard.execute(request(), async (input) => {
      attempts++;
      input.token('partial');
      throw error(503, 'failure after output');
    }),
    /after output/,
  );
  assert.equal(attempts, 1);
  const network = new ModelGuard(() => false, { wait: async () => {} });
  let failures = 0;
  await assert.rejects(
    network.execute(request(), async () => {
      failures++;
      throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
    }),
  );
  assert.equal(failures, BUDGETS.network.maxRetries + 1);
});
test('real SDK retries, drops only rejected parameters and retains the downgrade on later calls', async (t) => {
  const bodies: Record<string, unknown>[] = [];
  const base = await gateway(t, (_request, response, body) => {
    bodies.push(body);
    if (bodies.length === 1) {
      response
        .writeHead(429, {
          'Content-Type': 'application/json',
          'retry-after-ms': '100',
        })
        .end(
          JSON.stringify({
            error: { message: 'limited', type: 'rate_limit_error' },
          }),
        );
      return;
    }
    if (body.reasoning_effort) {
      response.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: {
            message:
              'Unsupported value: the reasoning_effort parameter is invalid',
            param: 'reasoning_effort',
          },
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(response, { content: 'done' }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  const waits: number[] = [];
  const instance = model(t, base, async (ms) => {
    waits.push(ms);
  });
  await instance.complete(request());
  const { message } = await instance.complete(request());
  assert.equal(message.request_effort, undefined, 'none was sent');
  assert.equal(bodies.length, 4);
  assert.equal(bodies[0]!.reasoning_effort, 'high');
  assert.ok(!('reasoning_effort' in bodies[2]!));
  assert.ok(!('reasoning_effort' in bodies[3]!));
  assert.equal(
    instance.downgrades.reasoning_effort,
    'rejected by the endpoint (400)',
  );
  assert.deepEqual(waits, [100]);
});
test('cancellation interrupts an actual Retry-After wait and never sends the queued retry', async (t) => {
  let calls = 0;
  const base = await gateway(t, (_request, response) => {
    calls++;
    response
      .writeHead(429, {
        'Content-Type': 'application/json',
        'retry-after': '60',
      })
      .end(
        JSON.stringify({
          error: { message: 'limited', type: 'rate_limit_error' },
        }),
      );
  });
  const instance = model(t, base);
  const controller = new AbortController();
  const input = request();
  input.signal = controller.signal;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  input.notice = (event) => {
    if (event.event === 'retry') entered();
  };
  const running = instance.complete(input);
  const rejected = assert.rejects(running, /abort|Interrupted/i);
  await ready;
  controller.abort(new Error('Interrupted'));
  await rejected;
  await delay(20);
  assert.equal(calls, 1);
});
test('a stalled stream is a timeout: sent again up to 10 times, also after part of the answer came, which is not kept', async (t) => {
  let calls = 0;
  const base = await gateway(t, (request, response) => {
    calls++;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (calls === 3) {
      chunk(response, { content: 'recovered' }, 'stop');
      response.end('data: [DONE]\n\n');
      return;
    }
    // the first stream sends only keep-alives, the second some text, then each goes quiet
    chunk(response, calls === 2 ? { content: 'already output' } : {});
    const interval = setInterval(() => chunk(response, {}), 10);
    response.on('close', () => clearInterval(interval));
  });
  const waits: number[] = [];
  const notices: ModelNotice[] = [];
  const input = request();
  input.notice = (event) => notices.push(event);
  const instance = model(
    t,
    base,
    async (ms) => {
      waits.push(ms);
    },
    50,
  );
  const result = await instance.complete(input);
  assert.equal(result.message.content, 'recovered');
  assert.equal(calls, 3);
  assert.deepEqual(
    notices.map((event) => [event.event, event.kind, event.attempt, event.max]),
    [
      ['retry', 'timeout', 1, 10],
      ['retry', 'timeout', 2, 10],
    ],
  );
  assert.equal(waits.length, 2);
  let stalls = 0;
  const silent = await gateway(t, (_request, response) => {
    stalls++;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(response, { content: 'part' });
  });
  await assert.rejects(
    model(t, silent, async () => {}, 50).complete(request()),
    /^RetriesExhausted: no content from the model for 0s \(gave up after 10 retries\)$/,
  );
  assert.equal(stalls, 11);
});
test('timeouts are told apart from other failures, also through the SDKs, whose errors are all named Error', () => {
  for (const timedOut of [
    new OpenAI.APIConnectionTimeoutError(),
    new Anthropic.APIConnectionTimeoutError(),
    error(504, 'upstream timed out'),
    error(524, 'origin timed out'),
    error(408, 'request timeout'),
    Object.assign(new Error('connect'), { code: 'ETIMEDOUT' }),
    new TypeError('terminated', {
      cause: Object.assign(new Error('body'), { code: 'UND_ERR_BODY_TIMEOUT' }),
    }),
    new OpenAI.APIConnectionError({
      cause: Object.assign(new Error('fetch failed'), {
        cause: Object.assign(new Error('connect'), {
          code: 'UND_ERR_CONNECT_TIMEOUT',
        }),
      }),
    }),
  ])
    assert.equal(errorKind(timedOut), 'timeout', String(timedOut));
  assert.equal(errorKind(new OpenAI.APIConnectionError({})), 'network');
  // An answer that breaks off, as undici tells it: the other side closed, or this side's network went
  for (const code of [
    'UND_ERR_SOCKET',
    'ENETDOWN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'EHOSTDOWN',
    'EADDRNOTAVAIL',
  ])
    assert.equal(
      errorKind(
        new TypeError('terminated', {
          cause: Object.assign(new Error('read ' + code), { code }),
        }),
      ),
      'network',
      code,
    );
  assert.equal(
    errorKind(
      new OpenAI.APIError(
        undefined,
        { message: 'overloaded' },
        'x',
        new Headers(),
      ),
    ),
    'inband',
  );
  assert.equal(errorKind(error(503, 'busy')), 'server');
  assert.equal(BUDGETS.timeout.maxRetries, 10);
});
test('each timeout doubles how long the next request waits for the answer to start, up to 8 times; a dropped connection is sent again after output too', async () => {
  const scales: (number | undefined)[] = [];
  const notices: ModelNotice[] = [];
  const guard = new ModelGuard(() => false, { wait: async () => {} });
  const input = request();
  input.notice = (event) => notices.push(event);
  await assert.rejects(
    guard.execute(input, async (current) => {
      scales.push(current.timeoutScale);
      throw new OpenAI.APIConnectionTimeoutError();
    }),
    /Request timed out\. \(gave up after 10 retries\)/,
  );
  assert.deepEqual(scales, [undefined, 2, 4, 8, 8, 8, 8, 8, 8, 8, 8]);
  assert.deepEqual(
    notices.map((event) => `${event.attempt}/${event.max}`),
    [
      '1/10',
      '2/10',
      '3/10',
      '4/10',
      '5/10',
      '6/10',
      '7/10',
      '8/10',
      '9/10',
      '10/10',
    ],
  );
  let attempts = 0;
  const result = await guard.execute(request(), async (current) => {
    if (attempts++) return answer('whole');
    current.token('half an ans');
    throw new TypeError('terminated', {
      cause: Object.assign(new Error('other side closed'), {
        code: 'UND_ERR_SOCKET',
      }),
    });
  });
  assert.equal(result.message.content, 'whole');
  assert.equal(attempts, 2);
});
test('an answer that breaks off with an error in its stream is asked for again, however long it had run', async () => {
  let now = 0,
    attempts = 0;
  const guard = new ModelGuard(() => false, {
    wait: async (ms) => {
      now += ms;
    },
    now: () => now,
  });
  const result = await guard.execute(request(), async (current) => {
    if (++attempts > 2) return answer('whole');
    current.token('half an ans');
    // Longer than the time a kind of failure is retried for: it counts from the failure.
    now += 20 * 60_000;
    throw new OpenAI.APIError(
      undefined,
      {
        code: 'INTERNAL',
        message: 'h2 protocol error: error reading a body from connection',
      },
      undefined,
      undefined,
    );
  });
  assert.equal(result.message.content, 'whole');
  assert.equal(attempts, 3);
});
test('a request that times out waits longer the next time, so a slow endpoint answers in the end', async (t) => {
  const before = process.env.CIRCLE_LLM_TIMEOUT;
  process.env.CIRCLE_LLM_TIMEOUT = '5';
  cleanup(t, () => {
    if (before === undefined) delete process.env.CIRCLE_LLM_TIMEOUT;
    else process.env.CIRCLE_LLM_TIMEOUT = before;
  });
  let calls = 0;
  // takes 6 s to start answering: more than 5 s, less than 10 s
  const base = await gateway(t, (_request, response) => {
    calls++;
    const timer = setTimeout(() => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(response, { content: 'slow but here' }, 'stop');
      response.end('data: [DONE]\n\n');
    }, 6000);
    response.on('close', () => clearTimeout(timer));
  });
  const notices: ModelNotice[] = [];
  const input = request();
  input.notice = (event) => notices.push(event);
  const result = await model(t, base, async () => {}).complete(input);
  assert.equal(result.message.content, 'slow but here');
  assert.equal(calls, 2);
  assert.deepEqual(
    notices.map((event) => [event.kind, event.attempt]),
    [['timeout', 1]],
  );
});
test('missing-finish streams preserve empty or partial evidence without replaying the request', async (t) => {
  let calls = 0;
  const base = await gateway(t, (_request, response) => {
    calls++;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (calls === 1) chunk(response, {});
    else chunk(response, { content: 'done' }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  const empty = await model(t, base).complete(request());
  assert.equal(empty.message.content, '');
  assert.equal(empty.message.completion?.reason, 'missing');
  assert.equal(empty.message.truncated, true);
  assert.equal(calls, 1);
  let partialCalls = 0;
  const partialBase = await gateway(t, (_request, response) => {
    partialCalls++;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(response, { content: 'partial' });
    response.end('data: [DONE]\n\n');
  });
  const result = await model(t, partialBase).complete(request());
  assert.equal(result.message.content, 'partial');
  assert.equal(result.message.truncated, true);
  assert.equal(result.message.completion?.reason, 'missing');
  assert.equal(partialCalls, 1);
});
test('thinking repetition receives a bounded recovery reminder and varied text is left alone', async (t) => {
  const bodies: Record<string, unknown>[] = [];
  const base = await gateway(t, (_request, response, body) => {
    bodies.push(body);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (bodies.length === 1)
      chunk(response, {
        reasoning_content: 'one two three four five six seven eight '.repeat(
          40,
        ),
      });
    else chunk(response, { content: 'changed approach' }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  const result = await model(t, base).complete(request());
  assert.equal(result.message.request_effort, 'high');
  assert.equal(result.message.content, 'changed approach');
  assert.equal(bodies.length, 2);
  assert.match(JSON.stringify(bodies[1]!.messages), /different approach/);
  const monitor = new RepetitionMonitor();
  assert.equal(
    monitor.feed(
      Array.from({ length: 800 }, (_, index) => 'unique' + index).join(' ') +
        ' ',
    ),
    undefined,
  );
});
test('stream stall deadline starts after connection and does not replay a slow successful handshake', async (t) => {
  let calls = 0;
  const base = await gateway(t, (_request, response) => {
    calls++;
    setTimeout(() => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      chunk(response, { content: 'one response' }, 'stop');
      response.end('data: [DONE]\n\n');
    }, 120);
  });
  const result = await model(t, base, undefined, 20).complete(request());
  assert.equal(result.message.content, 'one response');
  assert.equal(calls, 1);
});

test('an Anthropic tool call whose arguments stream for longer than the stall timeout is not taken for a stall', async (t) => {
  let calls = 0;
  const base = await gateway(t, (_request, response) => {
    calls++;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type: string, body: Record<string, unknown>) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`,
      );
    event('message_start', {
      message: {
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    });
    event('content_block_start', {
      index: 0,
      content_block: {
        type: 'tool_use',
        id: 'call',
        name: 'write_file',
        input: {},
      },
    });
    // the arguments come a piece every 50 ms for 600 ms, twice the stall timeout; each gap is
    // a sixth of it, so a slow runner's late timer is not a stall
    const pieces = [
      '{"file_path": "a.txt", "content": "',
      ...Array(10).fill('x'),
      '"}',
    ];
    let at = 0;
    const timer = setInterval(() => {
      event('content_block_delta', {
        index: 0,
        delta: { type: 'input_json_delta', partial_json: pieces[at++] },
      });
      if (at < pieces.length) return;
      clearInterval(timer);
      event('content_block_stop', { index: 0 });
      event('message_delta', {
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 20 },
      });
      event('message_stop', {});
      response.end();
    }, 50);
    response.on('close', () => clearInterval(timer));
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth.protocol = 'anthropic';
  settings.auth.base_url = base.replace(/\/v1$/, '');
  settings.auth.model = 'claude-test';
  saveCredentials({ api_key: 'fake-key' }, home);
  const result = await new GatewayModel(settings, home, undefined, {
    wait: async () => {},
    stallMs: 300,
  }).complete(request());
  assert.deepEqual(result.message.tool_calls, [
    {
      id: 'call',
      name: 'write_file',
      args: { file_path: 'a.txt', content: 'xxxxxxxxxx' },
    },
  ]);
  assert.equal(calls, 1);
});
test('after a stall the next try waits twice as long for content', async () => {
  const waited: number[] = [];
  const guard = new ModelGuard(() => false, {
    wait: async () => {},
    stallMs: 100,
  });
  const result = await guard.execute(request(), async (current) => {
    if (waited.length === 2) return answer('done');
    current.progress?.('connected');
    const started = Date.now();
    await new Promise<void>((resolve) =>
      current.signal.addEventListener('abort', () => resolve()),
    );
    waited.push(Date.now() - started);
    throw current.signal.reason;
  });
  assert.equal(result.message.content, 'done');
  assert.ok(waited[0]! >= 90 && waited[0]! < 180, String(waited));
  assert.ok(waited[1]! >= 190, String(waited));
});
test('the wait for the answer to start grows up to the 5 minutes fetch allows, and a fractional CIRCLE_LLM_TIMEOUT is used as whole milliseconds', async (t) => {
  const before = process.env.CIRCLE_LLM_TIMEOUT;
  process.env.CIRCLE_LLM_TIMEOUT = '45.05';
  cleanup(t, () => {
    if (before === undefined) delete process.env.CIRCLE_LLM_TIMEOUT;
    else process.env.CIRCLE_LLM_TIMEOUT = before;
  });
  const instance = model(t, 'http://127.0.0.1:9/v1', async () => {});
  const timeouts: unknown[] = [];
  (instance as any).openai.chat.completions.create = async (
    _body: unknown,
    options: { timeout: unknown },
  ) => {
    timeouts.push(options.timeout);
    throw new Error('stop here');
  };
  for (const timeoutScale of [undefined, 2, 8]) {
    const input = request();
    input.timeoutScale = timeoutScale;
    await assert.rejects(instance.complete(input), /stop here/);
  }
  assert.deepEqual(timeouts, [45050, 90100, 300000]);
});
test('certificate and TLS failures are not retried: they fail the same way every time', () => {
  for (const code of [
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'ERR_SSL_WRONG_VERSION_NUMBER',
  ])
    assert.equal(
      errorKind(
        new OpenAI.APIConnectionError({
          cause: Object.assign(new Error('fetch failed'), {
            cause: Object.assign(new Error('tls'), { code }),
          }),
        }),
      ),
      undefined,
      code,
    );
});

test('patience sets a deadline without adding attempts to the shared API limit', async () => {
  assert.deepEqual(rateLimitBudget({}), BUDGETS.rate_limit);
  assert.deepEqual(
    rateLimitBudget({ CIRCLE_RATE_LIMIT_PATIENCE_MS: 'soon' }),
    BUDGETS.rate_limit,
  );
  assert.deepEqual(
    rateLimitBudget({ CIRCLE_RATE_LIMIT_PATIENCE_MS: '60000' }),
    BUDGETS.rate_limit,
    'no shorter than the usual budget',
  );
  const patient = rateLimitBudget({
    CIRCLE_RATE_LIMIT_PATIENCE_MS: String(6 * 3600_000),
  });
  assert.deepEqual(
    [patient.deadlineMs, patient.capMs, patient.maxRetries],
    [6 * 3600_000, 120000, 10],
  );

  const run = async (budget: typeof patient, liftsAt: number) => {
    let clock = 0;
    let calls = 0;
    const waits: number[] = [];
    const guard = new ModelGuard(() => false, {
      budgets: { ...BUDGETS, rate_limit: budget },
      now: () => clock,
      random: () => 0.5,
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        clock += milliseconds;
      },
    });
    const outcome = await guard
      .execute(request(), async () => {
        calls++;
        if (clock < liftsAt)
          throw error(429, 'the limit of five hours is reached');
        return answer('after the limit');
      })
      .then(
        (response) => String(response.message.content),
        (failure: unknown) =>
          failure instanceof Error ? failure.constructor.name : 'error',
      );
    return { outcome, calls, waited: clock, longest: Math.max(...waits) };
  };
  // Previously the six-hour override could allow 188 retries.
  const recovered = await run(patient, 3 * 60_000);
  assert.equal(recovered.outcome, 'after the limit');
  assert.equal(recovered.longest, 120000);
  const waited = await run(patient, 3 * 3600_000);
  assert.deepEqual(
    [waited.outcome, waited.calls, waited.waited],
    ['RetriesExhausted', 11, 606000],
  );
  const gaveUp = await run(patient, 7 * 3600_000);
  assert.deepEqual(gaveUp, waited);
  const usual = await run(BUDGETS.rate_limit, 3 * 3600_000);
  assert.deepEqual(
    [usual.outcome, usual.calls, usual.waited],
    ['RetriesExhausted', 10, 486000],
  );
});

test('a rate limit that lifts after the last try fails at once with what the endpoint said, and one that lifts in time is still waited for', async () => {
  const run = async (retryAfterSeconds: number, patienceMs?: number) => {
    let clock = 0;
    let calls = 0;
    const waits: number[] = [];
    const guard = new ModelGuard(() => false, {
      budgets: {
        ...BUDGETS,
        rate_limit: rateLimitBudget(
          patienceMs === undefined
            ? {}
            : { CIRCLE_RATE_LIMIT_PATIENCE_MS: String(patienceMs) },
        ),
      },
      now: () => clock,
      random: () => 0.5,
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        clock += milliseconds;
      },
    });
    const outcome = await guard
      .execute(request(), async () => {
        calls++;
        if (clock < retryAfterSeconds * 1000)
          throw error(
            429,
            'the monthly quota is used up; it resets on the 8th',
            {
              headers: new Headers({
                'retry-after': String(retryAfterSeconds),
              }),
            },
          );
        return answer('after the limit');
      })
      .then(
        (response) => String(response.message.content),
        (failure: unknown) =>
          failure instanceof Error ? failure.message : 'error',
      );
    return { outcome, calls, waits };
  };
  const sixteenDays = 16 * 86400;
  const month = await run(sixteenDays);
  assert.deepEqual(
    [month.calls, month.waits.length],
    [1, 0],
    'not sent again: no try of this request can come after the limit lifts',
  );
  assert.match(month.outcome, /monthly quota is used up/);
  const patient = await run(sixteenDays, 6 * 3600_000);
  assert.deepEqual(
    [patient.calls, patient.waits.length],
    [1, 0],
    'nor with hours of patience',
  );
  const minute = await run(60);
  assert.equal(minute.outcome, 'after the limit');
  assert.deepEqual(minute.waits, [60000]);
  const hours = await run(2 * 3600, 6 * 3600_000);
  assert.deepEqual(hours.waits, [2 * 3600_000]);
  assert.equal(
    hours.outcome,
    'after the limit',
    'a limit within the patience is waited out',
  );
});

/** One request to a service that fails until `upAt`. The clock moves only while the guard waits. */
async function outage(
  failure: () => Error,
  upAt: number,
  options: {
    unattended?: boolean;
    patienceMs?: number;
    recovery?: ModelRequest['recovery'];
    /** The service answers another request that is sent after each failure. */
    answersOthers?: boolean;
    /** The answer begins before it fails. */
    begins?: boolean;
  } = {},
) {
  let clock = 0;
  const sends: number[] = [];
  const service = crypto.randomUUID();
  const settings = {
    service,
    now: () => clock,
    random: () => 0.5,
    patienceMs: options.patienceMs,
    wait: async (milliseconds: number) => {
      clock += milliseconds;
    },
  };
  const other = new ModelGuard(() => false, settings);
  const outcome = await new ModelGuard(() => false, settings)
    .execute(
      {
        ...request(),
        unattended: options.unattended ?? true,
        recovery: options.recovery,
      },
      async (sent) => {
        sends.push(clock);
        if (clock >= upAt) return answer('answered');
        if (options.answersOthers) {
          clock++;
          await other.execute(request(), async () => answer('another'));
        }
        if (options.begins) sent.token('The answer be');
        throw failure();
      },
    )
    .then(
      (response) => String(response.message.content),
      (failed: unknown) =>
        failed instanceof RetriesExhausted
          ? 'gave up'
          : failed instanceof Error
            ? failed.message
            : 'error',
    );
  return { outcome, sends: sends.length, last: sends.at(-1)! };
}
const minutes = (count: number) => count * 60_000;
const lostNetwork = () =>
  new OpenAI.APIConnectionError({
    cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
  });

test("a workflow's agent waits out a rate limit, an overload, a failing service and a lost network, where any other request gives up", async () => {
  for (const failure of [
    () => error(429, 'too many requests'),
    () => error(503, 'the service is overloaded'),
    () => error(529, 'overloaded'),
    () => error(500, 'internal error'),
    lostNetwork,
  ]) {
    const label = failure().message;
    const waited = await outage(failure, minutes(90));
    assert.equal(waited.outcome, 'answered', label);
    assert.ok(waited.last < minutes(90) + 130_000, label);
    // It asks no more often than at the longest pause between two tries
    assert.ok(waited.sends < 220, `${label}: ${waited.sends} requests`);
    const usual = await outage(failure, minutes(90), { unattended: false });
    assert.equal(usual.outcome, 'gave up', label);
    assert.ok(usual.last <= minutes(10), label);
  }
});

test('the wait of an unattended request ends with its patience, and does not begin for a used-up quota or a refused key', async () => {
  const over = await outage(lostNetwork, minutes(180));
  assert.equal(over.outcome, 'gave up');
  assert.ok(over.last > minutes(115) && over.last <= minutes(125));
  const short = await outage(lostNetwork, minutes(180), {
    patienceMs: minutes(20),
  });
  assert.ok(short.last > minutes(15) && short.last <= minutes(25));
  assert.deepEqual(
    await outage(lostNetwork, minutes(180), { patienceMs: 0 }),
    await outage(lostNetwork, minutes(180), { unattended: false }),
  );
  for (const failure of [
    () => error(402, 'payment required'),
    () => error(429, 'You exceeded your current quota'),
    () => error(401, 'incorrect API key'),
  ])
    assert.equal((await outage(failure, minutes(180))).sends, 1);

  assert.equal(workflowPatienceMs({}), minutes(120));
  assert.equal(workflowPatienceMs({ CIRCLE_WORKFLOW_PATIENCE_MS: '0' }), 0);
  assert.equal(
    workflowPatienceMs({ CIRCLE_WORKFLOW_PATIENCE_MS: '600000' }),
    minutes(10),
  );
  assert.equal(
    workflowPatienceMs({ CIRCLE_WORKFLOW_PATIENCE_MS: 'soon' }),
    minutes(120),
  );
});

test('a failure of one request alone keeps the usual limits, and an overload or a lost network does not', async () => {
  const alone = await outage(() => error(500, 'internal error'), minutes(90), {
    answersOthers: true,
  });
  assert.equal(alone.outcome, 'gave up');
  assert.ok(alone.last <= minutes(10));
  for (const failure of [
    () => error(503, 'the service is overloaded'),
    () => error(429, 'too many requests'),
    lostNetwork,
  ])
    assert.equal(
      (await outage(failure, minutes(90), { answersOthers: true })).outcome,
      'answered',
      failure().message,
    );
  // The endpoint was reached each time: no outage
  const brokenOff = await outage(lostNetwork, minutes(90), { begins: true });
  assert.deepEqual([brokenOff.outcome, brokenOff.sends], ['gave up', 11]);
});

test('an outage that is waited out takes nothing from what a summary may repeat', async () => {
  const { RecoveryBudget } = await import('../src/request_budget.js');
  const recovery = new RecoveryBudget(2);
  assert.equal(
    (await outage(lostNetwork, minutes(60), { recovery })).outcome,
    'answered',
  );
  assert.equal(recovery.used, 0);
  const watched = await outage(lostNetwork, minutes(60), {
    recovery,
    unattended: false,
  });
  // Where it is not waited out, what a summary may repeat ends it, and the failure is the network's
  assert.deepEqual([watched.outcome, watched.sends], ['gave up', 3]);
  assert.equal(recovery.used, 2);
});

test('the selected endpoint determines the effort sent by normal and title calls', async (t) => {
  const calls: unknown[] = [];
  const base = await gateway(t, (_req, res, body) => {
    calls.push(body.reasoning_effort);
    if (!['low', 'high', 'max'].includes(String(body.reasoning_effort))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              '该模型始终思考，不支持关闭思考；请使用 low、high 或 max。',
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(res, { content: 'answer' }, 'stop');
    res.end('data: [DONE]\n\n');
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth.base_url = base;
  settings.auth.model = 'glm-5.3';
  settings.default_thinking = 'medium';
  const { ModelCatalog, slimCatalog } = await import('../src/model_catalog.js');
  const data = slimCatalog({
    fixture: {
      api: base,
      npm: '@ai-sdk/openai-compatible',
      models: {
        'glm-5.3': {
          limit: { context: 10000 },
          reasoning: true,
          reasoning_options: [
            { type: 'effort', values: ['low', 'high', 'max'] },
          ],
        },
      },
    },
  });
  const catalog = new ModelCatalog(home, { data });
  const client = new GatewayModel(
    settings,
    home,
    undefined,
    {},
    catalog,
    'fixture',
  );
  assert.equal((await client.complete(request())).message.content, 'answer');
  await client.complete({ ...request(), effort: '' });
  assert.deepEqual(calls, ['high', 'low']);
});

test('the Chinese resource package failure stops on the first 429', async (t) => {
  let calls = 0;
  const base = await gateway(t, (_req, res) => {
    calls++;
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { code: '1113', message: '余额不足或无可用资源包,请充值。' },
      }),
    );
  });
  await assert.rejects(
    model(t, base, async () => {}).complete(request()),
    /余额不足/,
  );
  assert.equal(calls, 1);
});

test('an allowance used up for hours or days, worded allocated quota exceeded, stops on the first 429', async (t) => {
  for (const message of [
    'month allocated quota exceeded',
    'Free allocated quota exceeded.',
  ]) {
    let calls = 0;
    const base = await gateway(t, (_req, res) => {
      calls++;
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'insufficient_quota',
            type: 'insufficient_quota',
            message,
          },
        }),
      );
    });
    await assert.rejects(
      model(t, base, async () => {}).complete(request()),
      (failure) => String(failure).includes(message),
    );
    assert.equal(calls, 1, message);
  }
});

test('a request over the tokens Model Studio allocates a minute is sent again like any rate limit', async (t) => {
  let calls = 0;
  const base = await gateway(t, (_req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'insufficient_quota',
            type: 'insufficient_quota',
            message:
              'Allocated quota exceeded, please increase your quota limit. For details, see: https://example.com/error-code',
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(res, { content: 'done' }, 'stop');
    res.end('data: [DONE]\n\n');
  });
  const waits: number[] = [];
  await model(t, base, async (ms) => {
    waits.push(ms);
  }).complete(request());
  assert.equal(calls, 2);
  assert.equal(waits.length, 1);
});

test('the same DeepSeek model sends different documented efforts on the native API and Bailian', async (t) => {
  const home = scratch(t);
  const calls: { url: string; effort: unknown }[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string | URL | Request, init: RequestInit) => {
      calls.push({
        url: String(url),
        effort: JSON.parse(String(init.body)).reasoning_effort,
      });
      const event = JSON.stringify({
        choices: [
          { index: 0, delta: { content: 'answer' }, finish_reason: 'stop' },
        ],
      });
      return new Response('data: ' + event + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  );
  for (const base of [
    'https://api.deepseek.com',
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  ]) {
    const settings = defaultSettings();
    Object.assign(settings.auth, {
      base_url: base,
      model: 'deepseek-v4-pro',
      protocol: 'openai',
    });
    settings.default_thinking = 'xhigh';
    const client = new GatewayModel(
      settings,
      home,
      undefined,
      {},
      undefined,
      'fake',
    );
    assert.equal((await client.complete(request())).message.content, 'answer');
  }
  assert.deepEqual(calls, [
    { url: 'https://api.deepseek.com/chat/completions', effort: 'high' },
    {
      url: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
      effort: 'max',
    },
  ]);
});

test('title requests send the off switch declared for the configured API', async (t) => {
  const home = scratch(t);
  const observed: unknown[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit) => {
      const { reasoning_effort, thinking } = JSON.parse(String(init.body));
      observed.push([reasoning_effort, thinking]);
      const event = JSON.stringify({
        choices: [
          { index: 0, delta: { content: 'title' }, finish_reason: 'stop' },
        ],
      });
      return new Response('data: ' + event + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  );
  for (const [base_url, model] of [
    ['https://api.openai.com/v1', 'gpt-5.4'],
    ['https://api.deepseek.com', 'deepseek-v4-pro'],
    ['https://open.bigmodel.cn/api/coding/paas/v4', 'glm-5.4'],
  ]) {
    const settings = defaultSettings();
    Object.assign(settings.auth, { base_url, model, protocol: 'openai' });
    const client = new GatewayModel(
      settings,
      home,
      undefined,
      {},
      undefined,
      'fixture',
    );
    await client.complete({ ...request(), effort: '' });
  }
  assert.deepEqual(observed, [
    ['none', undefined],
    [undefined, { type: 'disabled' }],
    ['low', undefined],
  ]);
});

async function moonshot(
  t: Parameters<typeof scratch>[0],
  base: string,
  name = 'kimi-k3.1-pro',
  own: Record<string, unknown> = {},
): Promise<GatewayModel> {
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth.base_url = base;
  settings.auth.model = name;
  settings.models[name] = own;
  const { ModelCatalog, slimCatalog } = await import('../src/model_catalog.js');
  const catalog = new ModelCatalog(home, {
    data: slimCatalog({
      moonshotai: {
        api: base,
        npm: '@ai-sdk/openai-compatible',
        models: {
          'kimi-k3.1-pro': { limit: { context: 262144 } },
          'kimi-k3': { limit: { context: 262144 } },
        },
      },
    }),
  });
  return new GatewayModel(settings, home, undefined, {}, catalog, 'fixture');
}
/** A Chat Completions endpoint that thinks, answers, and keeps every request it was sent. */
async function thinker(
  t: Parameters<typeof scratch>[0],
  refusal?: string,
  field = 'reasoning_content',
): Promise<{ base: string; bodies: Record<string, any>[] }> {
  const bodies: Record<string, any>[] = [];
  const base = await gateway(t, (_request, response, body) => {
    bodies.push(body);
    const sentBack = (body.messages as Record<string, unknown>[]).some(
      (message) => 'reasoning_content' in message || 'reasoning' in message,
    );
    if (refusal && sentBack) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { type: 'invalid_request_error', message: refusal },
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    chunk(response, { [field]: 'weigh the options, ' });
    chunk(response, { [field]: 'then pick one' });
    chunk(response, { content: `answer ${bodies.length}` }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  return { base, bodies };
}
const followUp = (first: ModelResponse): ModelRequest => ({
  ...request(),
  messages: [
    { id: 'user', role: 'user', content: 'hello' },
    first.message,
    { id: 'next', role: 'user', content: 'and then?' },
  ],
});
const sentReasoning = (
  body: Record<string, any>,
  field = 'reasoning_content',
): unknown[] =>
  (body.messages as Record<string, unknown>[])
    .filter((message) => message.role === 'assistant')
    .map((message) => message[field]);

test('an endpoint is sent the reasoning its model wrote back with the response, in the field it came in, whether the catalog knows it or not', async (t) => {
  const { base, bodies } = await thinker(t);
  const kimi = await moonshot(t, base);
  const first = await kimi.complete(request());
  assert.equal(first.message.thinking, 'weigh the options, then pick one');
  assert.ok(first.message.thinking_scope);
  await kimi.complete(followUp(first));
  assert.deepEqual(sentReasoning(bodies[1]!), [
    'weigh the options, then pick one',
  ]);
  assert.equal(bodies[1]!.messages[2].content, 'answer 1');

  const plain = model(t, base);
  const plainFirst = await plain.complete(request());
  assert.equal(plainFirst.message.thinking, 'weigh the options, then pick one');
  assert.equal(plainFirst.message.thinking_field, undefined);
  await plain.complete(followUp(plainFirst));
  assert.deepEqual(sentReasoning(bodies[3]!), [
    'weigh the options, then pick one',
  ]);

  // Some call it `reasoning`, and may refuse the other name
  const short = await thinker(t, undefined, 'reasoning');
  const named = model(t, short.base);
  const shortFirst = await named.complete(request());
  assert.equal(shortFirst.message.thinking_field, 'reasoning');
  await named.complete(followUp(shortFirst));
  assert.deepEqual(sentReasoning(short.bodies[1]!, 'reasoning'), [
    'weigh the options, then pick one',
  ]);
  assert.deepEqual(sentReasoning(short.bodies[1]!), [undefined]);
});
test('an answer stored without the name of its field costs the others nothing where the endpoint takes one name only', async (t) => {
  const bodies: Record<string, any>[] = [];
  const base = await gateway(t, (_request, response, body) => {
    bodies.push(body);
    if (JSON.stringify(body.messages).includes('reasoning_content')) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { message: "property 'reasoning_content' is unsupported" },
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // Some name both fields and leave one empty
    chunk(response, { reasoning_content: '', reasoning: 'a thought' });
    chunk(response, { content: 'answer' }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  const named = model(t, base);
  const { message } = await named.complete(request());
  assert.equal(message.thinking, 'a thought');
  assert.equal(message.thinking_field, 'reasoning');
  const old = { ...message, id: 'old', thinking_field: undefined };
  await named.complete({
    ...request(),
    messages: [
      { id: 'user', role: 'user', content: 'hello' },
      old,
      { id: 'more', role: 'user', content: 'and?' },
      message,
      { id: 'next', role: 'user', content: 'and then?' },
    ],
  });
  assert.equal(bodies.length, 3);
  assert.deepEqual(sentReasoning(bodies[2]!), [undefined, undefined]);
  assert.deepEqual(sentReasoning(bodies[2]!, 'reasoning'), [
    undefined,
    'a thought',
  ]);
});
test("the reasoning sent back is the connection's own, and a model's setting turns it off", async (t) => {
  const { base, bodies } = await thinker(t);
  const kimi = await moonshot(t, base);
  const first = await kimi.complete(request());

  // Another model of the same endpoint did not write it
  const other = await moonshot(t, base, 'kimi-k3');
  await other.complete(followUp(first));
  assert.deepEqual(sentReasoning(bodies.at(-1)!), [undefined]);
  // Nor is reasoning with no word of whose it is, as responses stored before this were
  await kimi.complete(
    followUp({
      ...first,
      message: { ...first.message, thinking_scope: undefined },
    }),
  );
  assert.deepEqual(sentReasoning(bodies.at(-1)!), [undefined]);

  const off = await moonshot(t, base, 'kimi-k3.1-pro', {
    replay_reasoning: false,
  });
  await off.complete(followUp(await off.complete(request())));
  assert.deepEqual(sentReasoning(bodies.at(-1)!), [undefined]);
});
test('an endpoint that refuses the reasoning is sent the request again without it, and none after that', async (t) => {
  // The same with the other name for it
  const other = await thinker(
    t,
    "'messages.2' : property 'reasoning' is unsupported",
    'reasoning',
  );
  const named = model(t, other.base);
  const again = await named.complete(followUp(await named.complete(request())));
  assert.equal(again.message.content, 'answer 3');
  assert.deepEqual(sentReasoning(other.bodies[2]!, 'reasoning'), [undefined]);
  await named.complete(followUp(again));
  assert.equal(other.bodies.length, 4);

  const { base, bodies } = await thinker(
    t,
    'messages[1]: unknown field reasoning_content',
  );
  const kimi = await moonshot(t, base);
  const first = await kimi.complete(request());
  const second = await kimi.complete(followUp(first));
  assert.equal(second.message.content, 'answer 3');
  assert.deepEqual(sentReasoning(bodies[1]!), [
    'weigh the options, then pick one',
  ]);
  assert.deepEqual(sentReasoning(bodies[2]!), [undefined]);
  await kimi.complete(followUp(second));
  assert.equal(bodies.length, 4);
  assert.deepEqual(sentReasoning(bodies[3]!), [undefined]);

  // The refusal is of a field of a message: no parameter of the request is dropped for it
  const { rejectedParameters, isReasoningContentError } =
    await import('../src/model_guard.js');
  const refusal = error(400, 'messages[1]: unknown field reasoning_content');
  assert.equal(isReasoningContentError(refusal), true);
  assert.deepEqual(rejectedParameters(refusal), []);
  for (const [status, text] of [
    [500, 'reasoning_content failed'],
    // About the depth, not about a message
    [400, 'reasoning_effort: this model does not support reasoning'],
    [400, 'messages with images are not supported when reasoning is on'],
    // The opposite: it wants the field
    [400, 'messages[3].reasoning_content is missing'],
  ] as const)
    assert.equal(isReasoningContentError(error(status, text)), false, text);
  assert.ok(
    rejectedParameters(
      error(400, 'reasoning_effort is not supported: no reasoning here'),
    ).includes('reasoning_effort'),
    'the depth is still left out where it is refused',
  );
});

test('one request has a single retry limit across changing transient failures', async () => {
  assert.equal(modelRetryLimit({}), 10);
  assert.equal(modelRetryLimit({ CLAUDE_CODE_MAX_RETRIES: '0' }), 0);
  assert.equal(modelRetryLimit({ CLAUDE_CODE_MAX_RETRIES: '27' }), 15);
  assert.equal(
    modelRetryLimit({ CIRCLE_MAX_RETRIES: '4', CLAUDE_CODE_MAX_RETRIES: '11' }),
    4,
  );
  for (const bad of ['-1', '1.5', 'NaN', ''])
    assert.equal(modelRetryLimit({ CIRCLE_MAX_RETRIES: bad }), 10);
  for (const [configured, expected] of [
    [0, 0],
    [2, 2],
    [10, 10],
    [15, 15],
    [24, 15],
  ] as const) {
    let calls = 0;
    const failures = [
      error(429, 'busy'),
      error(503, 'overloaded'),
      Object.assign(new Error('disconnect'), { code: 'ECONNRESET' }),
      error(504, 'upstream timeout'),
    ];
    const notices: ModelNotice[] = [];
    const input = request();
    input.notice = (entry) => notices.push(entry);
    const guard = new ModelGuard(() => false, {
      retryLimit: configured,
      now: () => 0,
      wait: async () => {},
      random: () => 0.5,
    });
    await assert.rejects(
      guard.execute(input, async () => {
        throw failures[calls++ % failures.length];
      }),
      (cause) =>
        expected === 0
          ? cause === failures[0]
          : cause instanceof RetriesExhausted && cause.retries === expected,
    );
    assert.equal(calls, 1 + expected);
    assert.deepEqual(
      notices.map((n) => [n.attempt, n.max]),
      Array.from({ length: expected }, (_, i) => [i + 1, expected]),
    );
  }
});
test('provider repairs and the next transient error draw from the same request count', async () => {
  let sends = 0;
  const guard = new ModelGuard(() => false, {
    retryLimit: 2,
    wait: async () => {},
  });
  await assert.rejects(
    guard.execute(request(), async (_req, retrySend) => {
      sends++;
      retrySend(error(400, 'old signature'));
      sends++;
      throw error(503, 'overload');
    }),
    (e) => e instanceof RetriesExhausted && e.retries === 2,
  );
  assert.equal(sends, 3);
});

test('a cancelled or overdue wait never spends the next send or compaction allowance', async () => {
  const { RecoveryBudget } = await import('../src/request_budget.js');
  for (const why of ['abort', 'late', 'allowed']) {
    const controller = new AbortController();
    const recovery = new RecoveryBudget();
    const states: boolean[] = [];
    let sends = 0;
    let now = 0;
    const guard = new ModelGuard(() => false, {
      now: () => now,
      wait: async () => {
        assert.equal(recovery.used, 0);
        if (why === 'abort') controller.abort(new Error('cancelled'));
        now = why === 'late' ? 600001 : 600000;
      },
    });
    const run = guard.execute(
      {
        ...request(),
        signal: controller.signal,
        recovery,
        retryWait: (waiting) => states.push(waiting),
      },
      async () => {
        if (++sends === 1) throw error(429, 'busy');
        return answer('yes');
      },
    );
    if (why === 'allowed') assert.equal((await run).message.content, 'yes');
    else await assert.rejects(run, why === 'late' ? /busy/ : /cancelled/);
    assert.equal(sends, why === 'allowed' ? 2 : 1);
    assert.equal(recovery.used, sends - 1);
    assert.deepEqual(states, sends === 1 ? [true] : [true, false]);
  }
});
for (const protocol of ['anthropic', 'openai'] as const) {
  test(
    protocol +
      ' uses the same last retry for a provider repair and a transient failure',
    async (t) => {
      let sends = 0;
      const base = await gateway(t, (_req, res) => {
        const first = ++sends === 1;
        res.writeHead(first ? 400 : 503, {
          'content-type': 'application/json',
        });
        res.end(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              message: first
                ? protocol === 'anthropic'
                  ? 'messages.1.content.0: Invalid `signature` in `thinking` block'
                  : 'Function call is missing a thought_signature in functionCall parts.'
                : 'overloaded',
            },
          }),
        );
      });
      const home = scratch(t);
      const settings = defaultSettings();
      settings.auth = {
        ...settings.auth,
        protocol,
        base_url: base,
        model: protocol === 'anthropic' ? 'claude-fixture' : 'gemini-test',
      };
      saveCredentials({ api_key: 'test-only' }, home);
      const client = new GatewayModel(settings, home, undefined, {
        retryLimit: 1,
        wait: async () => {},
      });
      const req = request();
      req.messages.push({
        id: 'old',
        role: 'assistant',
        content: 'answer',
        ...(protocol === 'anthropic'
          ? {
              provider_content: [
                { type: 'thinking', thinking: 'old', signature: 'old' },
                { type: 'text', text: 'answer' },
              ],
            }
          : { tool_calls: [{ id: 'c', name: 'read_file', args: {} }] }),
      });
      if (protocol === 'openai')
        req.messages.push({
          id: 'r',
          role: 'tool',
          tool_call_id: 'c',
          content: 'result',
        });
      else req.messages.push({ id: 'n', role: 'user', content: 'continue' });
      const notices: string[] = [];
      req.notice = (e) => notices.push(e.event);
      await assert.rejects(client.complete(req), /gave up after 1 retry/);
      assert.deepEqual(notices, ['thinking_signature_retry']);
      assert.equal(sends, 2);
    },
  );
}

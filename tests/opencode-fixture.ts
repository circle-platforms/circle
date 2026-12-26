// A local stand-in for OpenCode's inference service, shared by the core and desktop checks: the model
// list, the three APIs and the usage of the plan, in the shapes the service had on 2026-12-26. It
// refuses what the service refuses (a request without a conversation or a name of its own, a model
// asked on another path than its own). Never a real account or endpoint.
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { VERSION } from '../src/version.js';

export type Body = Record<string, any>;
export interface Seen {
  method: string;
  /** Under the root: `/openai/v1/chat/completions`. */
  path: string;
  headers: IncomingMessage['headers'];
  json?: Body;
}
export interface Answer {
  text?: string;
  thinking?: string;
  /** Chat Completions: the field the reasoning comes in. */
  field?: 'reasoning_content' | 'reasoning';
  calls?: { id: string; name: string; args: Body }[];
}
type Api = 'chat-completions' | 'messages' | 'responses' | 'interactions';
const PATHS: Record<Api, string> = {
  'chat-completions': '/openai/v1',
  messages: '/anthropic/v1',
  responses: '/openai/v1',
  interactions: '/google/v1beta',
};
const SERVICE = 'https://opencode.ai/inference/go';
export function openCodeRow(
  id: string,
  api: Api,
  reasoning: Body,
  more: Body = {},
): Body {
  return {
    id,
    object: 'model',
    name: id.toUpperCase(),
    type: 'chat',
    modalities: { input: ['text', 'image/png'], output: ['text'] },
    capabilities: { tools: { supported: true }, reasoning },
    limit: { context: 1_000_000, output: 131_072 },
    cost: { text: { input: { price: 1 }, output: { price: 2 } } },
    api: { [api]: { base_url: SERVICE + PATHS[api] } },
    recommended_api: api,
    go: { training: false, limited_regions: false },
    ...more,
  };
}
const effort = (value: string) => ({ default: { type: 'effort', value } });
export const openCodeRows = (): Body[] => [
  // One that trains on what it is sent stands first, as in no list a person should see
  openCodeRow(
    'beam-contributor',
    'chat-completions',
    { supported: true, effort: ['low', 'high'] },
    {
      cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      go: { training: true, limited_regions: true },
    },
  ),
  openCodeRow('glm-5.4', 'chat-completions', {
    supported: true,
    effort: ['low', 'high', 'max'],
  }),
  openCodeRow('mimo-v2.6-pro', 'chat-completions', { supported: true }),
  openCodeRow('kimi-k3.2-flash', 'chat-completions', {
    supported: true,
    effort: ['low', 'high', 'max'],
    ...effort('high'),
  }),
  openCodeRow('gpt-6-luna', 'responses', {
    supported: true,
    effort: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  }),
  openCodeRow('gemini-4-argon', 'interactions', {
    supported: true,
    effort: ['low', 'medium', 'high'],
  }),
  openCodeRow('minimax-m3', 'messages', { supported: true, toggle: true }),
  openCodeRow('minimax-m4', 'messages', {
    supported: true,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'],
    ...effort('max'),
  }),
  openCodeRow(
    'subq-savant-1.5',
    'responses',
    { supported: true, effort: ['low', 'high', 'max'] },
    { status: 'beta' },
  ),
  openCodeRow(
    'nova-free',
    'chat-completions',
    { supported: true },
    { cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
  ),
  openCodeRow(
    'embed-1',
    'chat-completions',
    { supported: false },
    { type: 'embedding' },
  ),
];
const wireOf = (row: Body): 'openai' | 'anthropic' | 'responses' =>
  row.recommended_api === 'messages'
    ? 'anthropic'
    : row.recommended_api === 'chat-completions'
      ? 'openai'
      : 'responses';
const CHAT_PATHS = {
  openai: '/openai/v1/chat/completions',
  anthropic: '/anthropic/v1/messages',
  responses: '/openai/v1/responses',
};

export async function openCodeService(
  t: { after(fn: () => void | Promise<void>): void },
  options: {
    /** `/inference` is pay as you go: it has no plan and no usage. */
    root?: string;
    respond?: (seen: Seen, res: ServerResponse) => boolean;
  } = {},
) {
  const prefix = options.root ?? '/inference/go';
  const seen: Seen[] = [];
  const reset = (hours: number) =>
    new Date(Date.now() + hours * 3_600_000).toISOString();
  const state = {
    key: 'oc_sk_stand-in',
    rows: openCodeRows(),
    /** The service is away for its list or its usage: this status instead. */
    listStatus: 200,
    usageStatus: 200,
    subscribed: true,
    usage: {
      rolling: { status: 'ok', percent: 11, resetsAt: reset(4) },
      weekly: { status: 'ok', percent: 4, resetsAt: reset(40) },
      monthly: { status: 'ok', percent: 2, resetsAt: reset(700) },
    } as Record<string, Body>,
    /** Chat calls to refuse with a short 429, or all of them while a limit is reached. */
    busy: 0,
    /** What that refusal says of the time to come back; nothing where it is empty. */
    retryAfter: '0',
    limited: false,
    /** How many seconds such a refusal says to wait. */
    limitedFor: '',
    /** Models that this key may not use. */
    forbidden: new Set<string>(),
    answers: [] as Answer[],
    /** What a call is answered with by what it asks; the queue above for the rest. */
    answer: undefined as ((seen: Seen) => Answer | undefined) | undefined,
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const { pathname } = new URL(req.url ?? '/', 'http://local');
    const entry: Seen = {
      method: req.method ?? '',
      path: pathname.startsWith(prefix)
        ? pathname.slice(prefix.length)
        : 'outside ' + pathname,
      headers: req.headers,
      ...(raw ? { json: JSON.parse(raw) as Body } : {}),
    };
    seen.push(entry);
    if (options.respond?.(entry, res)) return;
    const json = (status: number, body: unknown, headers: Body = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const refuse = (status: number, type: string, message: string, more = {}) =>
      json(status, { type: 'error', error: { type, message } }, more);
    // Pay as you go has no usage: that is said whatever the key, so its list alone tells a wrong one
    if (entry.path === '/v1/usage' && !prefix.endsWith('/go'))
      return refuse(404, 'NotFoundError', 'Not found.');
    if (req.headers.authorization !== `Bearer ${state.key}`)
      return refuse(401, 'AuthError', 'Invalid API key.');
    if (entry.path === '/v1/models')
      return state.listStatus === 200
        ? json(200, { object: 'list', data: state.rows })
        : refuse(state.listStatus, 'ServerError', 'not now');
    if (entry.path === '/v1/usage') {
      if (state.usageStatus !== 200)
        return refuse(state.usageStatus, 'ServerError', 'not now');
      if (!state.subscribed)
        return refuse(403, 'EntitlementError', 'No active subscription.');
      return json(200, { usage: state.usage });
    }
    const body = entry.json ?? {};
    const row = state.rows.find((item) => item.id === body.model);
    if (!row) return refuse(404, 'ModelError', `Unknown model ${body.model}`);
    if (entry.path !== CHAT_PATHS[wireOf(row)])
      return refuse(404, 'ModelError', `${row.id} is not on ${entry.path}`);
    if (!req.headers['x-opencode-session'])
      return refuse(400, 'MissingSessionID', 'x-opencode-session is missing.');
    if (req.headers['user-agent'] !== `circle/${VERSION}`)
      return refuse(400, 'UnknownClient', 'Name your client.');
    if (!state.subscribed && prefix.endsWith('/go'))
      return refuse(403, 'EntitlementError', 'No active subscription.');
    if (state.forbidden.has(row.id))
      return refuse(403, 'ForbiddenError', 'Only for OpenCode.');
    if (state.limited)
      return refuse(
        429,
        'UsageLimitError',
        'Usage limit reached.',
        state.limitedFor ? { 'Retry-After': state.limitedFor } : {},
      );
    if (state.busy > 0) {
      state.busy--;
      return refuse(
        429,
        'RateLimitError',
        'Slow down.',
        state.retryAfter ? { 'Retry-After': state.retryAfter } : {},
      );
    }
    const answer = state.answer?.(entry) ??
      state.answers.shift() ?? { text: 'done' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (wireOf(row) === 'openai') chat(res, body, answer);
    else if (wireOf(row) === 'anthropic') messages(res, body, answer);
    else responses(res, body, answer);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    base,
    /** What a person types in place of the published address. */
    root: base + prefix,
    seen,
    state,
    /** The model calls alone, oldest first. */
    calls: () => seen.filter(({ path }) => !path.startsWith('/v1/')),
  };
}

function chat(res: ServerResponse, body: Body, answer: Answer): void {
  const send = (delta: Body, finish: string | null = null, usage?: Body) =>
    res.write(
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: body.model, choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`,
    );
  if (answer.thinking) {
    const field = answer.field ?? 'reasoning_content';
    send({
      role: 'assistant',
      [field]: answer.thinking,
      ...(field === 'reasoning'
        ? {
            reasoning_details: [
              { type: 'reasoning.text', text: answer.thinking },
            ],
          }
        : {}),
    });
  }
  if (answer.text) send({ role: 'assistant', content: answer.text });
  for (const [index, call] of (answer.calls ?? []).entries())
    send({
      tool_calls: [
        {
          index,
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    });
  send({}, answer.calls?.length ? 'tool_calls' : 'stop');
  send({}, null, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  res.write('data: [DONE]\n\n');
}

function messages(res: ServerResponse, body: Body, answer: Answer): void {
  const send = (type: string, data: Body) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', {
    message: {
      id: 'm1',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  });
  let index = 0;
  const block = (start: Body, delta: Body) => {
    send('content_block_start', { index, content_block: start });
    send('content_block_delta', { index, delta });
    send('content_block_stop', { index });
    index++;
  };
  // No signature: such blocks go back as they came
  if (answer.thinking)
    block(
      { type: 'thinking', thinking: '', signature: '' },
      { type: 'thinking_delta', thinking: answer.thinking },
    );
  if (answer.text)
    block(
      { type: 'text', text: '' },
      { type: 'text_delta', text: answer.text },
    );
  for (const call of answer.calls ?? [])
    block(
      { type: 'tool_use', id: call.id, name: call.name, input: {} },
      { type: 'input_json_delta', partial_json: JSON.stringify(call.args) },
    );
  send('message_delta', {
    delta: {
      stop_reason: answer.calls?.length ? 'tool_use' : 'end_turn',
      stop_sequence: null,
    },
    usage: { output_tokens: 5 },
  });
  send('message_stop', {});
}

function responses(res: ServerResponse, body: Body, answer: Answer): void {
  let sequence = 0;
  const send = (type: string, data: Body) =>
    res.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`,
    );
  const output: Body[] = [];
  const response = (status: string) => ({
    id: 'r1',
    object: 'response',
    created_at: 1,
    model: body.model,
    status,
    output,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  });
  send('response.created', { response: response('in_progress') });
  const add = (item: Body, between: (at: number) => void = () => {}) => {
    const at = output.length;
    send('response.output_item.added', { output_index: at, item });
    between(at);
    output.push(item);
    send('response.output_item.done', { output_index: at, item });
  };
  if (answer.thinking)
    add(
      {
        type: 'reasoning',
        id: 'rs1',
        summary: [{ type: 'summary_text', text: answer.thinking }],
        encrypted_content: 'sealed ' + answer.thinking,
      },
      (at) =>
        send('response.reasoning_summary_text.delta', {
          item_id: 'rs1',
          output_index: at,
          summary_index: 0,
          delta: answer.thinking,
        }),
    );
  if (answer.text)
    add(
      {
        type: 'message',
        id: 'msg1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: answer.text, annotations: [] }],
      },
      (at) =>
        send('response.output_text.delta', {
          item_id: 'msg1',
          output_index: at,
          content_index: 0,
          delta: answer.text,
        }),
    );
  for (const call of answer.calls ?? [])
    add({
      type: 'function_call',
      id: 'fc_' + call.id,
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.args),
      status: 'completed',
    });
  send('response.completed', { response: response('completed') });
}

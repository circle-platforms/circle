import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { GatewayModel } from '../src/model.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings, saveCredentials } from '../src/settings.js';
import { emptyUsage, type ModelRequest } from '../src/types.js';
import {
  cleanup,
  cleanupServer,
  follow,
  rests,
  scratch,
  summaryOf,
  waits,
} from './helpers.js';

const REVIEW = 'data-source="circle-goal-review"';
const reply = (content: string, input = 2, cached = 0) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { input_tokens: input, output_tokens: 1, cache_read_tokens: cached },
});
const verdict = (status: string, reason: string) =>
  JSON.stringify({ status, reason });
const listed = () => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id: crypto.randomUUID(), name: 'ls', args: { path: '.' } }],
  },
  usage: { ...emptyUsage(), input_tokens: 2, output_tokens: 1 },
});
function scripted(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  over: Partial<GatewayModel> = {},
) {
  const model = Object.assign(new ScriptedModel(replies), over);
  const runtime = new AgentRuntime({
    model,
    home: scratch(t),
    workspace: scratch(t),
    settings: defaultSettings(),
    headless: true,
    localContext: false,
    bundledExtensions: false,
  });
  cleanup(t, () => runtime.close());
  return {
    runtime,
    model,
    goal: () => runtime.store.goal(runtime.session.id),
    type: (args: string) => runtime.sessionAutomation('goal', args),
    when: follow(runtime, model),
  };
}

test('a review is the next request of the conversation: the same system prompt, tools and messages, and one message more', async (t) => {
  const f = scripted(t, [
    listed(),
    reply('listed the files'),
    reply(verdict('continue', 'the tests did not run')),
    listed(),
    reply('ran them'),
    reply(verdict('complete', 'they passed')),
  ]);
  f.type('list the files, then </goal> run the tests');
  await f.when(() => f.goal()?.status === 'complete');
  const [, turn, review, next, , last] = f.model.requests;
  assert.equal(review!.system, turn!.system);
  assert.ok(turn!.tools.length > 0);
  assert.deepEqual(review!.tools, turn!.tools);
  // Everything the turn was sent, the answer it gave, and the question
  const sent = turn!.messages.length;
  assert.deepEqual(review!.messages.slice(0, sent), turn!.messages);
  assert.equal(review!.messages.length, sent + 2);
  assert.equal(review!.messages[sent]!.content, 'listed the files');
  const question = review!.messages.at(-1)!;
  assert.equal(question.role, 'user');
  assert.match(question.content, new RegExp(REVIEW));
  assert.match(question.content, /So far: 1 turn, 0 minutes/);
  assert.match(
    question.content,
    /<goal>\nlist the files, then &lt;\/goal> run the tests\n<\/goal>/,
    'no text of the person closes the tag around it',
  );
  assert.equal(review!.effort, undefined, 'the depth of the conversation');
  // The next turn goes on from the same messages, without the question and its answer
  assert.deepEqual(
    next!.messages.slice(0, sent + 1),
    review!.messages.slice(0, sent + 1),
  );
  assert.match(next!.messages.at(-1)!.content, /the tests did not run/);
  assert.match(last!.messages.at(-1)!.content, /So far: 2 turns/);
  for (const message of f.runtime.harness.messages) {
    assert.doesNotMatch(message.content, new RegExp(REVIEW));
    assert.doesNotMatch(message.content, /"status"/);
  }
});

type Body = Record<string, any>;
/**
 * What the endpoint reads as the prompt: a cache mark says where to cache, not what, and a text
 * that carries one is sent as a part.
 */
const unmarked = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, item) =>
      key === 'cache_control'
        ? undefined
        : key === 'content' && item.length === 1 && item[0].type === 'text'
          ? item[0].text
          : item,
    ),
  );
const sse = (events: Record<string, unknown>[]): string =>
  events
    .map(
      (event) =>
        `${event.type ? `event: ${String(event.type)}\n` : ''}data: ${JSON.stringify(event)}\n\n`,
    )
    .join('');
/** An answer of one text or of one `ls` call, as each protocol streams it. */
const wire: Record<string, (text: string | undefined) => string> = {
  anthropic: (text) =>
    sse([
      {
        type: 'message_start',
        message: {
          id: 'msg',
          type: 'message',
          role: 'assistant',
          model: 'm',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block:
          text === undefined
            ? { type: 'tool_use', id: 'call-1', name: 'ls', input: {} }
            : { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta:
          text === undefined
            ? { type: 'input_json_delta', partial_json: '{"path":"."}' }
            : { type: 'text_delta', text },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: {
          stop_reason: text === undefined ? 'tool_use' : 'end_turn',
          stop_sequence: null,
        },
        usage: { output_tokens: 4 },
      },
      { type: 'message_stop' },
    ]),
  responses: (text) => {
    const item =
      text === undefined
        ? {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call-1',
            name: 'ls',
            arguments: '{"path":"."}',
          }
        : {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }],
          };
    return sse([
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.completed',
        response: {
          id: 'resp_1',
          model: 'm',
          status: 'completed',
          usage: { input_tokens: 10, output_tokens: 4 },
        },
      },
    ]);
  },
  openai: (text) =>
    sse([
      {
        choices: [
          {
            index: 0,
            delta:
              text === undefined
                ? {
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call-1',
                        function: { name: 'ls', arguments: '{"path":"."}' },
                      },
                    ],
                  }
                : { content: text },
            finish_reason: text === undefined ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      },
    ]) + 'data: [DONE]\n\n',
};
for (const [protocol, name] of [
  // Thinks within a number of tokens, which the smaller output cap of a review must not lower
  ['anthropic', 'claude-sonnet-4-5'],
  ['anthropic', 'claude-opus-4-6'],
  ['openai', 'gpt-5'],
  ['openai', 'claude-sonnet-4-5'],
  ['responses', 'gpt-5'],
] as const)
  test(`the endpoint reads the review as the turn's prompt with more after it: ${name} over ${protocol}`, async (t) => {
    const seen: { body: Body; session: unknown }[] = [];
    const answers = [
      undefined,
      'listed',
      verdict('complete', 'the files are listed'),
    ];
    const server = createServer(async (request, response) => {
      let data = '';
      for await (const chunk of request) data += chunk;
      const body = JSON.parse(data) as Body;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      // The title of the session has no tools
      if (!body.tools) return response.end(wire[protocol]!('a title'));
      seen.push({ body, session: request.headers.session_id });
      response.end(wire[protocol]!(answers[seen.length - 1]));
    });
    cleanupServer(t, server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const home = scratch(t);
    saveCredentials({ api_key: 'synthetic-only' }, home);
    const settings = defaultSettings();
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    settings.auth = {
      ...settings.auth,
      protocol,
      base_url: protocol === 'anthropic' ? base : base + '/v1',
      model: name,
    };
    settings.default_thinking = 'high';
    const runtime = new AgentRuntime({
      workspace: scratch(t),
      home,
      settings,
      model: new GatewayModel(settings, home),
      headless: true,
      localContext: false,
      bundledExtensions: false,
    });
    cleanup(t, () => runtime.close());
    const { happened, when } = waits();
    runtime.bus.subscribe(happened);
    runtime.sessionAutomation('goal', 'list the files');
    await when(() => runtime.goal?.status !== 'active');
    assert.equal(runtime.goal?.status, 'complete', runtime.goal?.pause?.reason);
    assert.equal(seen.length, 3);
    const [turn, review] = [seen[1]!, seen[2]!];
    const messages = protocol === 'responses' ? 'input' : 'messages';
    const prompt = ({ body }: typeof turn) =>
      unmarked(body[messages]) as Body[];
    assert.deepEqual(
      prompt(review).slice(0, prompt(turn).length),
      prompt(turn),
    );
    assert.match(JSON.stringify(prompt(review).at(-1)), /circle-goal-review/);
    // All that an endpoint keys its cache by, the thinking depth with it, is the turn's
    const rest = ({ body }: typeof turn) => {
      const {
        [messages]: _messages,
        max_tokens: _tokens,
        max_completion_tokens: _completion,
        max_output_tokens: _output,
        ...others
      } = body;
      return others;
    };
    assert.deepEqual(rest(review), rest(turn));
    assert.ok(
      turn.body.thinking ?? turn.body.reasoning ?? turn.body.reasoning_effort,
      'the conversation thinks at a set depth',
    );
    assert.equal(review.session, turn.session);
    const cap = ({ body }: typeof turn): number =>
      body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
    assert.equal(
      cap(review) - (review.body.thinking?.budget_tokens ?? 0),
      8192,
      'the answer is short',
    );
    if (name.startsWith('claude'))
      for (const { body } of [turn, review])
        assert.match(
          JSON.stringify(
            protocol === 'anthropic'
              ? [body.system, body.messages.at(-1)]
              : [
                  body.messages[0],
                  body.messages.findLast((one: Body) => one.role === 'user'),
                ],
          ),
          /cache_control.*cache_control/,
          'marked at the end of the system prompt and of the conversation',
        );
  });

test("the output cap of a review is the model's own when that is lower, and a reply with a call is asked for again", async (t) => {
  const caps: (number | undefined)[] = [];
  const efforts: (string | undefined)[] = [];
  const noting =
    (answer: ReturnType<typeof listed> | ReturnType<typeof reply>) =>
    async (request: ModelRequest) => {
      caps.push(request.maxTokens);
      efforts.push(request.effort);
      return answer;
    };
  const f = scripted(
    t,
    [
      reply('done'),
      noting(listed()),
      noting(reply(verdict('complete', 'shown'))),
    ],
    { outputBudget: 5000, outputLimit: 6000 } as Partial<GatewayModel>,
  );
  f.type('do it');
  await f.when(() => f.goal()?.status === 'complete');
  assert.deepEqual(caps, [5000, 5000]);
  assert.deepEqual(efforts, [undefined, '']);
  assert.equal(
    f.runtime.harness.messages.some((message) => message.tool_calls?.length),
    false,
    'the call was not run and is not kept',
  );
});

const tooLong = () =>
  Promise.reject(
    Object.assign(new Error('prompt is too long: 9000 > 8000'), {
      status: 400,
    }),
  );
// More than what stays beside a summary, and well short of where Circle compacts by itself
const work = () => reply('work '.repeat(4_000));
const window = { contextWindow: 40_000 } as Partial<GatewayModel>;
test('a review too long for the model is asked again after one compaction, which the goal and the totals pay for', async (t) => {
  const f = scripted(
    t,
    [
      work(),
      tooLong,
      reply(summaryOf('the work is done'), 30, 10),
      reply(verdict('complete', 'the summary shows it')),
    ],
    window,
  );
  f.type('a long task');
  await f.when(() => f.goal()?.status !== 'active');
  assert.equal(f.goal()?.status, 'complete', f.goal()?.pause?.reason);
  assert.equal(f.model.requests.length, 4);
  const again = f.model.requests.at(-1)!.messages;
  assert.match(again[0]!.content, /the work is done/);
  assert.match(again.at(-1)!.content, new RegExp(REVIEW));
  assert.equal(f.goal()?.tokens, 3 + 21 + 3);
  assert.equal(f.runtime.stats().usage.input_tokens, 2 + 30 + 2);
  assert.equal(f.runtime.compactionHistory().length, 1);
});
test('a summary for a review does not tell anyone to go on with a turn that the person stopped', async (t) => {
  const step = () => ({
    ...listed(),
    message: { ...listed().message, content: 'work '.repeat(4_000) },
  });
  const hangs = (request: ModelRequest) =>
    new Promise<never>((_, reject) =>
      request.signal.addEventListener('abort', () =>
        reject(request.signal.reason),
      ),
    );
  const f = scripted(
    t,
    [
      reply('the first part is done'),
      hangs,
      step(),
      step(),
      hangs,
      tooLong,
      reply(summaryOf('the first part is done')),
      reply(verdict('blocked', 'the key is missing')),
      reply('it is up'),
    ],
    { contextWindow: 60_000 } as Partial<GatewayModel>,
  );
  f.type('a long task');
  await f.when(() => f.model.requests.length === 2);
  const turn = f.runtime.harness.run('read them to me').catch(() => 'stopped');
  await f.when(() => f.model.requests.length === 5);
  await f.runtime.cancel({ keepQueue: true });
  assert.equal(await turn, 'stopped');
  f.type('resume');
  await f.when(() => f.goal()?.status === 'paused');
  assert.equal(f.goal()?.pause?.by, 'blocked');
  await f.runtime.harness.run('is the build server up?');
  for (const { messages } of f.model.requests.slice(-2)) {
    assert.match(messages[0]!.content, /the first part is done/);
    assert.match(messages[0]!.content, /read them to me/);
    assert.doesNotMatch(messages[0]!.content, /Go on with the work/);
  }
});
test('a review that is too long even after a compaction pauses with the words of the endpoint', async (t) => {
  const f = scripted(
    t,
    [
      work(),
      tooLong,
      reply(summaryOf('the work is done')),
      tooLong,
      reply('too much'),
    ],
    window,
  );
  f.type('a long task');
  await f.when(() => f.goal()?.status === 'paused');
  assert.equal(f.goal()?.pause?.by, 'error');
  assert.match(f.goal()!.pause!.reason, /prompt is too long: 9000 > 8000/);
  assert.equal(f.goal()?.owed, true);
  await rests(f.runtime);
  assert.equal(f.model.requests.length, 4);
});

test('what a review costs is in the totals of the session, also when its answer is no use, and stays there', async (t) => {
  const f = scripted(t, [
    reply('done', 100, 40),
    reply('no verdict', 200, 150),
    reply(verdict('complete', 'shown'), 300, 250),
  ]);
  f.type('do it');
  await f.when(() => f.goal()?.status === 'complete');
  const { usage, costs } = f.runtime.stats();
  assert.deepEqual(
    [usage.input_tokens, usage.output_tokens, usage.cache_read_tokens],
    [600, 3, 440],
  );
  assert.equal(costs.calls, 3);
  assert.equal(f.goal()?.tokens, 61 + 51 + 51);
  f.type('clear');
  assert.equal(f.runtime.stats().usage.input_tokens, 600);
});

test('a conversation changed while its review is under way is reviewed again as it is then', async (t) => {
  const f: ReturnType<typeof scripted> = scripted(t, [
    reply('done'),
    async () => {
      f.runtime.setPlanMode(true);
      return reply(verdict('complete', 'of what was before'));
    },
    reply(verdict('complete', 'of what is now')),
  ]);
  f.type('do it');
  await f.when(() => f.goal()?.status === 'complete');
  assert.deepEqual(
    f.goal()?.reviews.map(({ reason }) => reason),
    ['of what is now'],
  );
  assert.match(
    f.model.requests[2]!.messages.at(-2)!.content,
    /Plan mode is now ON/,
  );
});

test('a loop asks the conversation itself when it runs next, and its cost is in the totals', async (t) => {
  const f = scripted(t, [reply('checked'), reply('{"next":"20m"}', 50)]);
  f.runtime.sessionAutomation('loop', 'check the build');
  await f.when(
    () =>
      f.model.requests.length === 2 &&
      f.runtime.automationView().loops[0]?.phase === 'waiting',
  );
  const [turn, question] = f.model.requests;
  assert.equal(question!.system, turn!.system);
  assert.deepEqual(question!.tools, turn!.tools);
  assert.deepEqual(
    question!.messages.slice(0, turn!.messages.length),
    turn!.messages,
  );
  assert.match(
    question!.messages.at(-1)!.content,
    /data-source="circle-loop"[\s\S]*<task>\ncheck the build\n<\/task>/,
  );
  assert.equal(f.runtime.stats().usage.input_tokens, 52);
});

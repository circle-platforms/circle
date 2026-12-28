import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { connectionKey } from '../src/chatgpt_plan.js';
import { availableModels, connectionModels } from '../src/connection_models.js';
import { friendlyModelError } from '../src/model_error.js';
import { classifyRecoverableModelPause } from '../src/model_pause.js';
import { GatewayModel } from '../src/model.js';
import { ModelCatalog, slimCatalog } from '../src/model_catalog.js';
import {
  localMinute,
  openCodeNote,
  parseOpenCodeModels,
  parseOpenCodeUsage,
} from '../src/opencode.js';
import { PlanUsageReader, planUsageLine } from '../src/plan_usage.js';
import { normalizeBaseUrl } from '../src/probe.js';
import { AgentRuntime } from '../src/runtime.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  type CircleSettings,
} from '../src/settings.js';
import type { Message, ModelNotice, ModelRequest } from '../src/types.js';
import { VERSION } from '../src/version.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';
import {
  openCodeRow,
  openCodeRows,
  openCodeService,
  type Seen,
} from './opencode-fixture.js';

const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  system: 'you are circle',
  messages: [{ id: 'u', role: 'user', content: 'hello' } as Message],
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
  ...extra,
});
type Service = Awaited<ReturnType<typeof openCodeService>>;
function settingsFor(root: string, model: string): CircleSettings {
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth = {
    ...settings.auth,
    provider: 'opencode-go',
    protocol: 'opencode',
    base_url: root,
    model,
  };
  return settings;
}
/** A data folder that has signed in: the key and the list are there. */
async function signedIn(t: TestContext, service: Service): Promise<string> {
  const home = scratch(t);
  saveCredentials({ api_key: service.state.key }, home);
  await new ModelCatalog(home).openCode.read(service.root, service.state.key);
  return home;
}
const session = (seen: Seen): string =>
  String(seen.headers['x-opencode-session'] ?? '');
const quickly = { wait: async () => {} };

test("the list says through which API a model is asked, under the person's own address, and which models stand last or are left out", () => {
  const root = 'https://opencode.ai/inference/go';
  const { models, reserved } = parseOpenCodeModels(
    {
      data: [
        ...openCodeRows(),
        openCodeRow(
          'elsewhere',
          'chat-completions',
          { supported: true },
          {
            api: {
              'chat-completions': { base_url: 'https://example.org/openai/v1' },
            },
          },
        ),
        openCodeRow(
          'climbing',
          'messages',
          { supported: true },
          { api: { messages: { base_url: root + '/../../other/v1' } } },
        ),
        { id: 'broken', type: 'chat' },
        { type: 'chat' },
        null,
      ],
    },
    root,
  );
  const of = Object.fromEntries(models.map((model) => [model.id, model]));
  assert.deepEqual(
    models.map(({ id, protocol, path }) => [id, protocol, path]),
    [
      ['glm-5.4', 'openai', '/openai/v1'],
      ['mimo-v2.6-pro', 'openai', '/openai/v1'],
      ['kimi-k3.2-flash', 'openai', '/openai/v1'],
      ['gpt-6-luna', 'responses', '/openai/v1'],
      // Gemini's own API is none of the three: the service translates Responses
      ['gemini-4-argon', 'responses', '/openai/v1'],
      ['minimax-m3', 'anthropic', '/anthropic'],
      ['minimax-m4', 'anthropic', '/anthropic'],
      ['subq-savant-1.5', 'responses', '/openai/v1'],
      // The key is for one address: a list that names another one is not followed there
      ['elsewhere', 'openai', '/openai/v1'],
      ['climbing', 'anthropic', '/anthropic'],
      ['broken', 'responses', '/openai/v1'],
      ['beam-contributor', 'openai', '/openai/v1'],
    ],
  );
  assert.deepEqual(reserved, ['nova-free']);
  assert.equal(of['kimi-k3.2-flash']!.startEffort, 'high');
  assert.deepEqual(of['kimi-k3.2-flash']!.effortLevels, ['low', 'high', 'max']);
  assert.equal(of['glm-5.4']!.image, true);
  assert.equal(
    openCodeNote(of['beam-contributor']!),
    'trains on what it is sent · not in every region',
  );
  assert.equal(openCodeNote(of['subq-savant-1.5']!), 'beta');
  assert.throws(
    () => parseOpenCodeModels({ error: 'no' }, root),
    /did not answer with OpenCode's model list/,
  );
  for (const typed of [root, root + '/', root + '/v1', root + '/openai/v1'])
    assert.equal(normalizeBaseUrl(typed, 'opencode'), root);
});

test('every model is asked on its own API with the conversation and a name of its own, and the key is a bearer token', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  for (const [id, path] of [
    ['glm-5.4', '/openai/v1/chat/completions'],
    ['gpt-6-luna', '/openai/v1/responses'],
    ['gemini-4-argon', '/openai/v1/responses'],
    ['minimax-m4', '/anthropic/v1/messages'],
  ] as const) {
    const model = new GatewayModel(settingsFor(service.root, id), home);
    service.state.answers.push({ text: 'hi', thinking: 'thought' });
    const { message } = await model.complete(request({ cacheKey: 'circle-1' }));
    const call = service.calls().at(-1)!;
    assert.deepEqual(
      [message.content, message.thinking, call.path],
      ['hi', 'thought', path],
    );
    assert.equal(session(call), 'circle-1');
    assert.equal(call.headers['user-agent'], `circle/${VERSION}`);
    assert.equal(call.headers.authorization, `Bearer ${service.state.key}`);
    assert.equal(call.headers['x-api-key'], undefined);
    assert.equal(message.cost?.amount, null, 'a plan has no price per call');
    assert.equal(model.modelFacts.rates, undefined);
    assert.equal(model.contextWindow, 1_000_000);
  }
  // A caller that names no conversation is one conversation; a name that no header carries stands as its digest
  const model = new GatewayModel(settingsFor(service.root, 'glm-5.4'), home);
  await model.complete(request());
  await model.complete(request());
  await model.complete(request({ cacheKey: '会话' }));
  await model.complete(request({ cacheKey: '会话' }));
  const names = service.calls().slice(-4).map(session);
  assert.equal(names[0], names[1]);
  assert.equal(names[2], names[3]);
  assert.notEqual(names[0], names[2]);
  assert.match(names[2]!, /^[0-9a-f]{64}$/);
});

test('a conversation keeps its name through steps, titles, goals, a change of model and a restart, and a subagent has its own', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const workspace = scratch(t);
  const settings = settingsFor(service.root, 'glm-5.4');
  // Small enough that a summary has something to replace
  settings.models = { 'minimax-m4': { context_window: 100_000 } };
  saveSettings(settings, home);
  let delegated = false;
  service.state.answer = ({ json }) => {
    const said = JSON.stringify(json);
    if (/CHILD-WORK/.test(said) && !/ASK-CHILD/.test(said))
      return { text: 'child done' };
    if (/ASK-CHILD/.test(said) && json?.tools?.length && !delegated) {
      delegated = true;
      return {
        calls: [
          {
            id: 'call_1',
            name: 'task',
            args: {
              description: 'CHILD-WORK please',
              subagent_type: 'general-purpose',
            },
          },
        ],
      };
    }
    return undefined;
  };
  const open = (id?: string) => {
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace,
        home,
        userHome: workspace,
        localContext: false,
        headless: true,
        bundledExtensions: false,
        session: id,
        settings: structuredClone(settings),
      }),
    );
    cleanup(t, () => runtime.close());
    runtime.policy.setYolo(runtime.session.id, true);
    return runtime;
  };
  const first = open();
  const id = first.session.id;
  await first.harness.run(
    'ASK-CHILD: a line long enough to be given a title of its own by the model',
  );
  await until(() => service.calls().length >= 4);
  const titles = service
    .calls()
    .filter(({ json }) => !json!.tools?.length && json!.max_tokens);
  assert.ok(titles.length >= 1, 'a title was asked for');
  const child = service
    .calls()
    .filter(({ json }) => {
      const said = JSON.stringify(json);
      return /CHILD-WORK/.test(said) && !/ASK-CHILD/.test(said);
    })
    .map(session);
  assert.ok(child.length >= 1);
  assert.ok(child.every((name) => name && name !== id));
  const own = service
    .calls()
    .filter(({ json }) => /ASK-CHILD/.test(JSON.stringify(json)));
  assert.ok(own.length >= 3, 'two steps and the title');
  assert.ok(own.every((call) => session(call) === id));
  // Another model on another API in the middle of the conversation
  await first.requireListedModel('minimax-m4');
  first.setModel('minimax-m4');
  await first.harness.run('and now');
  assert.equal(service.calls().at(-1)!.path, '/anthropic/v1/messages');
  assert.equal(session(service.calls().at(-1)!), id);
  await assert.rejects(
    first.requireListedModel('no-such'),
    /no-such is not in/,
  );
  // A summary belongs to the conversation too
  const beforeSummary = service.calls().length;
  for (const part of [1, 2, 3]) {
    const lines = Array.from({ length: 6000 }, (_, i) => `line ${part}.${i}`);
    service.state.answers.push({ text: lines.join('\n') });
    await first.harness.run(`write part ${part}`);
  }
  await first.compact();
  const summing = service.calls().slice(beforeSummary);
  assert.ok(summing.length > 3, 'the summary was asked for');
  assert.ok(summing.every((call) => session(call) === id));
  // Long enough to be given a few words of its own, and reviewed as the conversation's next request
  first.sessionAutomation(
    'goal',
    'finish it, and show what the last of the checks printed when all of them had passed',
  );
  const ofGoal = (which: RegExp) => () =>
    service.calls().some(({ json }) => {
      const said = JSON.stringify(json);
      return /finish it/.test(said) && which.test(said);
    });
  await until(ofGoal(/"max_tokens":512\b/));
  await until(ofGoal(/circle-goal-review/));
  first.sessionAutomation('goal', 'clear');
  assert.ok(
    service
      .calls()
      .filter(({ json }) => /finish it/.test(JSON.stringify(json)))
      .every((call) => session(call) === id),
  );
  await until(() => !first.busy);
  await first.close();
  const again = open(id);
  await again.harness.run('once more');
  assert.equal(session(service.calls().at(-1)!), id);
});

test('a model that lists a switch and no levels is asked to reason without a limit, and no other is', async (t) => {
  const service = await openCodeService(t);
  service.state.rows.push(
    openCodeRow('qwen3.7-plus', 'messages', {
      supported: true,
      toggle: true,
      budget: { max: 262_144 },
    }),
  );
  const home = await signedIn(t, service);
  const sent = async (id: string, effort?: string, extra = {}) => {
    const model = new GatewayModel(settingsFor(service.root, id), home);
    if (effort !== undefined) model.effort = effort;
    await model.complete(request({ enforceBudget: true, ...extra }));
    const { thinking, output_config, max_tokens } = service
      .calls()
      .at(-1)!.json!;
    return { thinking, output_config, max_tokens };
  };
  // What it thinks counts toward the limit: it gets all that its list allows
  const on = {
    thinking: { type: 'adaptive' },
    output_config: undefined,
    max_tokens: 131_072,
  };
  assert.deepEqual(await sent('minimax-m3'), on);
  // Its list has a budget beside the switch: a depth saved for other models is no limit either
  assert.deepEqual(await sent('qwen3.7-plus'), on);
  for (const depth of ['low', 'max'])
    assert.deepEqual(await sent('qwen3.7-plus', depth), on);
  assert.deepEqual(await sent('minimax-m3', undefined, { effort: 'high' }), on);
  assert.deepEqual(
    (await sent('minimax-m3', undefined, { effort: '' })).thinking,
    {
      type: 'disabled',
    },
  );
  // Levels are enough where there are levels, and the list says where they start
  assert.deepEqual(await sent('minimax-m4'), {
    thinking: undefined,
    output_config: { effort: 'max' },
    max_tokens: 131_072,
  });
  // There is no depth to choose, and none is shown
  const m3 = new GatewayModel(settingsFor(service.root, 'minimax-m3'), home);
  assert.deepEqual(m3.modelFacts.effortLevels, []);
  assert.equal(m3.effectiveEffort, '');
});

test("another Messages connection goes by its catalog's switch, a refusal of the field sends the request without it, and Claude is asked as before", async (t) => {
  const bodies: Record<string, any>[] = [];
  let refuse = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    const body = JSON.parse(raw);
    bodies.push({ ...body, agent: req.headers['user-agent'] });
    if (refuse && body.thinking) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'thinking: Extra inputs are not permitted',
          },
        }),
      );
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const event of [
      {
        type: 'message_start',
        message: {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: 'ok' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ])
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  cleanupServer(t, server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/anthropic`;
  const reasoning = (options: unknown[]) => ({
    reasoning: true,
    reasoning_options: options,
    modalities: { input: ['text'], output: ['text'] },
    limit: { context: 1_000_000, output: 131_072 },
  });
  const catalog = new ModelCatalog(scratch(t), {
    data: slimCatalog({
      minimax: {
        api: base,
        npm: '@ai-sdk/anthropic',
        models: {
          'MiniMax-M3': reasoning([{ type: 'toggle' }]),
          'MiniMax-M4': reasoning([
            { type: 'toggle' },
            { type: 'effort', values: ['low', 'high'] },
          ]),
          'claude-relayed': reasoning([{ type: 'toggle' }]),
        },
      },
    }),
  });
  const home = scratch(t);
  saveCredentials({ api_key: 'key' }, home);
  const ask = async (model: string, protocol = 'anthropic') => {
    const settings = defaultSettings();
    settings.auth = { ...settings.auth, protocol, base_url: base, model };
    const gateway = new GatewayModel(
      settings,
      home,
      undefined,
      quickly,
      catalog,
    );
    await gateway.complete(request());
    return gateway;
  };
  await ask('MiniMax-M3');
  assert.deepEqual(bodies.at(-1)!.thinking, { type: 'adaptive' });
  assert.equal(bodies.at(-1)!.output_config, undefined);
  assert.equal(bodies.at(-1)!.agent, `circle/${VERSION}`);
  await ask('MiniMax-M4');
  assert.equal(bodies.at(-1)!.thinking, undefined);
  assert.deepEqual(bodies.at(-1)!.output_config, { effort: 'high' });
  await ask('claude-relayed');
  assert.equal(bodies.at(-1)!.thinking, undefined);
  refuse = true;
  const before = bodies.length;
  const refused = await ask('MiniMax-M3');
  assert.deepEqual(
    bodies.slice(before).map((body) => Boolean(body.thinking)),
    [true, false],
  );
  assert.ok(refused.downgrades.thinking);
});

test('a refusal is told in one sentence, and is not sent again', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const ask = async (id = 'glm-5.4') => {
    const before = service.calls().length;
    const model = new GatewayModel(
      settingsFor(service.root, id),
      home,
      undefined,
      quickly,
    );
    const error = await model.complete(request()).then(
      () => undefined,
      (error: Error) => error,
    );
    return [error?.message, service.calls().length - before];
  };
  service.state.subscribed = false;
  assert.deepEqual(await ask(), [
    'This key has no OpenCode Go plan: subscribe at https://opencode.ai/console, or connect with OpenCode pay as you go.',
    1,
  ]);
  service.state.subscribed = true;
  service.state.forbidden.add('glm-5.4');
  assert.deepEqual(await ask(), [
    'OpenCode does not let this key use glm-5.4: Only for OpenCode.',
    1,
  ]);
  service.state.forbidden.clear();
  service.state.key = 'another';
  assert.deepEqual(await ask(), [
    'OpenCode did not accept this key: make one at https://opencode.ai/console, under API keys.',
    1,
  ]);
  service.state.key = 'oc_sk_stand-in';
  // A model that only the service's own client may use, and one that no list has: no call is made
  assert.deepEqual(await ask('nova-free'), [
    "Only OpenCode's own client may use nova-free · /models lists the others",
    0,
  ]);
  assert.deepEqual(await ask('gone-9'), [
    "gone-9 is not in OpenCode Go's model list · /models lists what it offers",
    0,
  ]);
});

test('a limit that is reached names itself and its end and is not asked again; a short 429 is waited out', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const model = () =>
    new GatewayModel(
      settingsFor(service.root, 'glm-5.4'),
      home,
      undefined,
      quickly,
    );
  service.state.busy = 2;
  assert.equal((await model().complete(request())).message.content, 'done');
  assert.equal(service.calls().length, 3);
  const resetsAt = '2099-12-28T00:00:00.000Z';
  service.state.limited = true;
  service.state.usage.rolling = {
    status: 'rate-limited',
    percent: 100,
    resetsAt: '2099-12-27T00:00:00.000Z',
  };
  service.state.usage.weekly = {
    status: 'rate-limited',
    percent: 100,
    resetsAt,
  };
  const before = service.calls().length;
  // Refusals close together are held against one reading of the plan
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11_000 });
  const asked = service.seen.filter(({ path }) => path === '/v1/usage').length;
  const shared = model();
  const failures = await Promise.all(
    [1, 2, 3].map(() =>
      shared
        .complete(request({ unattended: true }))
        .catch((error: Error) => error.message),
    ),
  );
  assert.deepEqual(
    new Set(failures),
    new Set([
      `Usage limit reached · the weekly limit of your OpenCode Go plan · resets ${localMinute(resetsAt)}`,
    ]),
  );
  assert.equal(service.calls().length - before, 3, 'each sent once');
  assert.equal(
    service.seen.filter(({ path }) => path === '/v1/usage').length - asked,
    1,
  );
});

test('past a limit the service goes on: a refusal for a moment is waited out, and only one that is about the limit names it', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const resetsAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  service.state.usage.rolling = {
    status: 'rate-limited',
    percent: 100,
    resetsAt,
  };
  const ask = async (id: string, busy: number, retryAfter: string) => {
    Object.assign(service.state, { busy, retryAfter });
    const before = service.calls().length;
    const said = await new GatewayModel(
      settingsFor(service.root, id),
      home,
      undefined,
      { ...quickly, retryLimit: 2 },
    )
      .complete(request())
      .then(
        ({ message }) => message.content,
        (error: Error) => error.message,
      );
    return [said, service.calls().length - before];
  };
  const reached = `Usage limit reached · the 5-hour limit of your OpenCode Go plan · resets ${localMinute(resetsAt)}`;
  assert.deepEqual(await ask('glm-5.4', 2, '1'), ['done', 3]);
  // It names no time: the first one may be for a moment
  assert.deepEqual(await ask('glm-5.4', 1, ''), ['done', 2]);
  assert.deepEqual(await ask('glm-5.4', 9, ''), [reached, 2]);
  assert.deepEqual(await ask('glm-5.4', 9, '1'), [reached, 3]);
  assert.deepEqual(await ask('glm-5.4', 9, String(3 * 3600)), [reached, 1]);
  // Nobody watches: ten refusals with a time of their own are the limit, not two hours of asking
  Object.assign(service.state, { busy: 99, retryAfter: '5' });
  service.state.usage.rolling!.resetsAt = new Date(
    Date.now() + 50 * 3_600_000,
  ).toISOString();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11_000 });
  const asked = service.calls().length;
  await assert.rejects(
    new GatewayModel(
      settingsFor(service.root, 'glm-5.4'),
      home,
      undefined,
      quickly,
    ).complete(request({ unattended: true })),
    /^PlanLimitReached: Usage limit reached/,
  );
  assert.equal(service.calls().length - asked, 11);
  t.mock.timers.reset();
  service.state.usage.rolling!.resetsAt = resetsAt;
  // What costs nothing draws on no limit
  assert.deepEqual(await ask('beam-contributor', 1, ''), ['done', 2]);
  assert.match(
    String((await ask('beam-contributor', 9, ''))[0]),
    /gave up after 2 retries/,
  );
});

test('a request that nobody watches waits for the reset where it is near, and whoever watches is told at once', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  let now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const waits: number[] = [];
  const ask = (extra: Partial<ModelRequest>) =>
    new GatewayModel(settingsFor(service.root, 'glm-5.4'), home, undefined, {
      wait: async (milliseconds) => {
        waits.push(milliseconds);
        now += milliseconds;
        t.mock.timers.setTime(now);
        service.state.limited = false;
      },
    })
      .complete(request(extra))
      .then(
        ({ message }) => message.content,
        (error: Error) => error.message,
      );
  const limit = (minutes: number): void => {
    service.state.limited = true;
    service.state.usage.rolling = {
      status: 'rate-limited',
      percent: 100,
      resetsAt: new Date(now + minutes * 60_000).toISOString(),
    };
    // A reading of the plan is taken for ten seconds
    now += 11_000;
    t.mock.timers.setTime(now);
  };
  limit(20);
  assert.equal(await ask({ unattended: true }), 'done');
  assert.deepEqual(waits.splice(0), [20 * 60_000 - 11_000 + 1000]);
  limit(5);
  assert.match(await ask({}), /^Usage limit reached · the 5-hour limit/);
  limit(180);
  assert.match(await ask({ unattended: true }), /^Usage limit reached/);
  assert.deepEqual(waits, []);
  // The service names no reset, and the refusal says when to come back
  limit(20);
  delete service.state.usage.rolling!.resetsAt;
  service.state.limitedFor = '1200';
  assert.equal(await ask({ unattended: true }), 'done');
  assert.deepEqual(waits.splice(0), [1_201_000]);
  service.state.limitedFor = '';
  process.env.CIRCLE_RATE_LIMIT_PATIENCE_MS = String(4 * 3_600_000);
  t.after(() => delete process.env.CIRCLE_RATE_LIMIT_PATIENCE_MS);
  limit(180);
  assert.equal(await ask({}), 'done');
  assert.deepEqual(waits, [180 * 60_000 - 11_000 + 1000]);
});

test('a refusal keeps the words of the service, and one about a balance does not blame the key', async (t) => {
  let answer = [
    401,
    'CreditsError',
    'Insufficient balance.',
  ] as const as readonly [number, string, string];
  const service = await openCodeService(t, {
    respond: ({ path }, res) => {
      if (path.startsWith('/v1/')) return false;
      const [status, type, message] = answer;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type, message } }));
      return true;
    },
  });
  const home = await signedIn(t, service);
  const said = (id: string) =>
    new GatewayModel(settingsFor(service.root, id), home, undefined, quickly)
      .complete(request())
      .then(
        () => '',
        (error: Error) => error.message,
      );
  for (const id of ['glm-5.4', 'minimax-m4', 'gpt-6-luna']) {
    answer = [401, 'CreditsError', 'Insufficient balance.'];
    const balance = await said(id);
    assert.match(balance, /Insufficient balance/);
    assert.equal(balance, 'OpenCode refused this: Insufficient balance.');
    assert.equal(friendlyModelError(balance, 401), balance);
    // As pay as you go answers without a balance
    answer = [
      402,
      'invalid_request_error',
      'This model is billed from the balance of workspace wrk_synthetic, which is empty. An administrator can add to it.',
    ];
    const before = service.calls().length;
    const empty = await said(id);
    assert.equal(service.calls().length - before, 1, 'not sent again');
    assert.equal(empty, `OpenCode refused this: ${answer[2]}`);
    assert.equal(friendlyModelError(empty, 402), empty);
    assert.equal(classifyRecoverableModelPause(empty, 402)?.reason, 'quota');
    answer = [401, 'AuthError', 'Invalid API key.'];
    assert.match(await said(id), /^OpenCode did not accept this key: /);
    answer = [
      403,
      'EntitlementError',
      'Service accounts are not covered by Go Teams.',
    ];
    const service_account = await said(id);
    assert.equal(
      service_account,
      'OpenCode Go does not take this key: Service accounts are not covered by Go Teams. · subscribe at https://opencode.ai/console, or connect with OpenCode pay as you go.',
    );
    assert.equal(friendlyModelError(service_account, 403), service_account);
  }
  // Before anything is saved too
  const signing = await openCodeService(t, {
    respond: (_seen, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(
        '{"type":"error","error":{"type":"MonthlyLimitError","message":"The workspace has reached its monthly limit."}}',
      );
      return true;
    },
  });
  await assert.rejects(
    connectionModels(signing.root, 'oc_sk_1', 'opencode-go', undefined, home),
    {
      message:
        'OpenCode refused this: The workspace has reached its monthly limit.',
    },
  );
});

test('what a person keeps in the environment for another service stays away from OpenCode, and so does its key from others', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const variables = {
    ANTHROPIC_CUSTOM_HEADERS:
      'Authorization: Bearer corp-gateway-token\nx-team: payments',
    OPENAI_CUSTOM_HEADERS:
      'Authorization: Bearer corp-gateway-token\nx-team: payments',
    OPENAI_ORG_ID: 'org-of-another',
    OPENAI_PROJECT_ID: 'project-of-another',
  };
  for (const [name, value] of Object.entries(variables)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  for (const id of ['glm-5.4', 'minimax-m4', 'gpt-6-luna']) {
    const model = new GatewayModel(settingsFor(service.root, id), home);
    assert.equal((await model.complete(request())).message.content, 'done');
    const { headers } = service.calls().at(-1)!;
    assert.equal(headers.authorization, `Bearer ${service.state.key}`);
    for (const name of ['x-team', 'openai-organization', 'openai-project'])
      assert.equal(headers[name], undefined, name);
    assert.equal(model.webSearchConnection(), undefined);
  }
  for (const [name, value] of Object.entries(variables))
    assert.equal(process.env[name], value);
  // A redirect is not followed with the key
  const other: string[] = [];
  const elsewhere = createServer((req, res) => {
    other.push(req.url ?? '');
    res.end('{}');
  });
  cleanupServer(t, elsewhere);
  await new Promise<void>((done) => elsewhere.listen(0, '127.0.0.1', done));
  const { port } = elsewhere.address() as { port: number };
  const moved = await openCodeService(t, {
    respond: ({ path }, res) => {
      if (path.startsWith('/v1/')) return false;
      res.writeHead(307, { Location: `http://127.0.0.1:${port}${path}` });
      res.end();
      return true;
    },
  });
  const there = await signedIn(t, moved);
  for (const id of ['glm-5.4', 'minimax-m4', 'gpt-6-luna'])
    await assert.rejects(
      new GatewayModel(settingsFor(moved.root, id), there, undefined, {
        ...quickly,
        retryLimit: 0,
      }).complete(request()),
    );
  assert.deepEqual(other, []);
});

test('every other connection is told the name of Circle and nothing of OpenCode', async (t) => {
  const seen: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"no"}}');
  });
  cleanupServer(t, server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number };
  const home = scratch(t);
  saveCredentials({ api_key: 'key' }, home);
  for (const protocol of ['openai', 'responses', 'anthropic']) {
    const settings = settingsFor(`http://127.0.0.1:${port}/v1`, 'some-model');
    settings.auth = { ...settings.auth, protocol, provider: 'custom' };
    await assert.rejects(
      new GatewayModel(settings, home, undefined, quickly).complete(
        request({ conversation: 'c1' }),
      ),
    );
    const headers = seen.at(-1)!;
    assert.equal(headers['user-agent'], `circle/${VERSION}`, protocol);
    assert.equal(headers['x-opencode-session'], undefined, protocol);
  }
});

test('a connection that another Circle has saved since gets no key sent to the address before it', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const settings = settingsFor(service.root, 'glm-5.4');
  saveSettings(settings, home);
  const reader = new PlanUsageReader(home);
  assert.equal((await reader.read(settings)).state, 'read');
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace: scratch(t),
      settings: structuredClone(settings),
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  const next = settingsFor('https://api.example.com', 'other');
  next.auth = { ...next.auth, protocol: 'anthropic', provider: 'custom' };
  saveSettings(next, home);
  saveCredentials({ api_key: 'key-of-another-provider' }, home);
  const before = service.seen.length;
  const view = await reader.read(settings);
  assert.ok(view.state === 'unavailable');
  assert.match(view.problem, /saved connection changed/);
  await assert.rejects(
    connectionKey(settings, home),
    /saved connection changed/,
  );
  await assert.rejects(
    runtime.requireListedModel('not-in-the-list'),
    /saved connection changed/,
  );
  assert.equal(service.seen.length, before);
});

test('a key is read from a folder that nobody writes to, without the line break of an editor, and none is said to be missing', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const settings = settingsFor(service.root, 'glm-5.4');
  saveSettings(settings, home);
  saveCredentials({ api_key: service.state.key + '\n' }, home);
  assert.equal((await new PlanUsageReader(home).read(settings)).state, 'read');
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(home, 0o500);
    try {
      const began = Date.now();
      assert.equal(
        (await connectionKey(settings, home)).trim(),
        service.state.key,
      );
      assert.ok(Date.now() - began < 1000);
    } finally {
      chmodSync(home, 0o700);
    }
  }
  await assert.rejects(new ModelCatalog(home).openCode.read(service.root, ''), {
    message: 'missing API key',
  });
});

test('a clock that is set back makes nothing young that was read before, and a reading ends with Circle', async (t) => {
  let hold = false;
  const service = await openCodeService(t, {
    respond: ({ path }) => hold && path === '/v1/usage',
  });
  const home = await signedIn(t, service);
  const settings = settingsFor(service.root, 'glm-5.4');
  let now = Date.now();
  const reader = new PlanUsageReader(home, () => now);
  await reader.read(settings, 60_000);
  now -= 3_600_000;
  service.state.usage.rolling!.percent = 97;
  assert.match(
    planUsageLine(await reader.read(settings, 60_000)),
    /5 hours 97%/,
  );
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 40 * 86_400_000 });
  const { openCode } = new ModelCatalog(home);
  const lists = () =>
    service.seen.filter(({ path }) => path === '/v1/models').length;
  const before = lists();
  openCode.refreshIfStale(service.root, service.state.key);
  await until(() => lists() > before);
  t.mock.timers.reset();
  await openCode.read(service.root, service.state.key);
  hold = true;
  const reading = reader.read(settings);
  const began = Date.now();
  setTimeout(() => reader.stop(), 20);
  await reading;
  assert.ok(Date.now() - began < 3000);
});

test('a list read later moves no conversation under way, and one whose reasoning is lost by it is told so once', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const catalog = new ModelCatalog(home);
  const settings = settingsFor(service.root, 'minimax-m4');
  const notices: ModelNotice[] = [];
  const told = { notice: (event: ModelNotice) => void notices.push(event) };
  const running = new GatewayModel(settings, home, undefined, {}, catalog);
  service.state.answers.push({ thinking: 'hm', text: 'yes' });
  // As the harness keeps an answer: with the model that was asked
  const kept = ({ message }: { message: Message }): Message => ({
    ...message,
    request_model: settings.auth.model,
  });
  const message = kept(await running.complete(request(told)));
  const earlier = {
    ...told,
    messages: [...request().messages, message, ...request().messages],
  };
  const scope = running.budgetIdentity;
  service.state.rows = service.state.rows
    .filter(({ id }) => id !== 'glm-5.4')
    .map((row) =>
      row.id === 'minimax-m4'
        ? openCodeRow('minimax-m4', 'chat-completions', {
            supported: true,
            effort: ['low'],
          })
        : row,
    );
  await catalog.openCode.read(service.root, service.state.key);
  // The stand-in refuses the old path now: only where the request went is looked at
  await assert.rejects(running.complete(request(told)));
  assert.equal(service.calls().at(-1)!.path, '/anthropic/v1/messages');
  assert.equal(running.budgetIdentity, scope);
  assert.equal(running.modelFacts.effortLevels!.length, 5);
  assert.deepEqual(notices, []);
  const next = new GatewayModel(settings, home, undefined, {}, catalog);
  // A title has nobody to tell
  await next.complete(request());
  // A conversation without an answer from before loses nothing, nor does one whose answer had no reasoning
  await next.complete(request({ ...told, conversation: 'new' }));
  const { thinking: _none, ...plain } = message;
  await next.complete(
    request({
      ...told,
      conversation: 'plain',
      messages: [...request().messages, plain, ...request().messages],
    }),
  );
  // One that has gone on over the new API was told then
  const later = kept(await next.complete(request()));
  await next.complete(
    request({
      ...told,
      conversation: 'gone on',
      messages: [...earlier.messages, later, ...request().messages],
    }),
  );
  assert.deepEqual(notices, []);
  await next.complete(request({ ...earlier, conversation: 'old' }));
  await next.complete(request({ ...earlier, conversation: 'old' }));
  assert.equal(service.calls().at(-1)!.path, '/openai/v1/chat/completions');
  assert.deepEqual(notices, [
    {
      event: 'model_api_changed',
      model: 'minimax-m4',
      api: 'Chat Completions',
      was: 'Messages',
    },
  ]);
  await assert.rejects(
    new GatewayModel(settingsFor(service.root, 'glm-5.4'), home).complete(
      request(),
    ),
    /glm-5\.4 is no longer in OpenCode Go's model list/,
  );
});

test('an id that the kept list lacks is looked for in the list of the moment', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  service.state.rows.push(
    openCodeRow('new-1', 'messages', { supported: true, effort: ['low'] }),
  );
  const model = new GatewayModel(settingsFor(service.root, 'new-1'), home);
  assert.equal((await model.complete(request())).message.content, 'done');
  assert.equal(service.calls().at(-1)!.path, '/anthropic/v1/messages');
  // Signed in elsewhere, without a list: the first request reads it
  const other = scratch(t);
  saveCredentials({ api_key: service.state.key }, other);
  await new GatewayModel(
    settingsFor(service.root, 'gpt-6-luna'),
    other,
  ).complete(request());
  assert.equal(service.calls().at(-1)!.path, '/openai/v1/responses');
});

test('the depth starts where the list says, and one that was chosen stays through a change of model', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const settings = settingsFor(service.root, 'kimi-k3.2-flash');
  saveSettings(settings, home);
  const workspace = scratch(t);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      userHome: workspace,
      localContext: false,
      headless: true,
      bundledExtensions: false,
      settings,
    }),
  );
  cleanup(t, () => runtime.close());
  assert.equal(runtime.thinkingLevel, 'high');
  assert.deepEqual(runtime.thinkingLevels, ['low', 'high', 'max']);
  runtime.setModel('minimax-m4');
  assert.equal(runtime.thinkingLevel, 'max');
  runtime.applyThinkingChoice('low');
  runtime.setModel('kimi-k3.2-flash');
  assert.equal(runtime.thinkingLevel, 'low');
  runtime.applyThinkingChoice('default');
  assert.equal(runtime.thinkingLevel, 'high');
});

test('an answer goes back with its reasoning in the field it came in, whichever model wrote it on which API', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const talk = async (
    id: string,
    fields: ('reasoning' | 'reasoning_content')[],
  ) => {
    const model = new GatewayModel(settingsFor(service.root, id), home);
    const messages: Message[] = [{ id: 'u', role: 'user', content: 'go' }];
    for (const [index, field] of fields.entries()) {
      service.state.answers.push({
        text: 'a' + index,
        thinking: 't' + index,
        field,
      });
      messages.push((await model.complete(request({ messages }))).message, {
        id: 'u' + index,
        role: 'user',
        content: 'on',
      });
    }
    await new GatewayModel(settingsFor(service.root, id), home).complete(
      request({ messages }),
    );
    return service.calls().at(-1)!.json!;
  };
  // The field differs between two answers of one model
  const chat = await talk('mimo-v2.6-pro', ['reasoning_content', 'reasoning']);
  const [one, two] = chat.messages.filter((m: any) => m.role === 'assistant');
  assert.deepEqual(
    [
      one.reasoning_content,
      one.reasoning,
      two.reasoning_content,
      two.reasoning,
    ],
    ['t0', undefined, undefined, 't1'],
  );
  // A thinking block without a signature goes back all the same
  const messages = await talk('minimax-m4', ['reasoning', 'reasoning']);
  assert.deepEqual(
    messages.messages
      .filter((m: any) => m.role === 'assistant')
      .map((m: any) => m.content[0].thinking),
    ['t0', 't1'],
  );
  const responses = await talk('gemini-4-argon', ['reasoning', 'reasoning']);
  assert.deepEqual(
    responses.input
      .filter((item: any) => item.type === 'reasoning')
      .map((item: any) => item.encrypted_content),
    ['sealed t0', 'sealed t1'],
  );
});

test('a key is checked by the usage of its plan before the list is asked, and pay as you go by the list', async (t) => {
  const plan = await openCodeService(t);
  const home = scratch(t);
  const connect = (
    service: Service,
    provider: string,
    key = service.state.key,
  ) => connectionModels(service.root, key, provider, undefined, home);
  await assert.rejects(connect(plan, 'opencode-go', 'wrong'), {
    message:
      'OpenCode did not accept this key: make one at https://opencode.ai/console, under API keys.',
  });
  plan.state.subscribed = false;
  await assert.rejects(
    connect(plan, 'opencode-go'),
    /^OpenCodeError: This key has no OpenCode Go plan: /,
  );
  plan.state.subscribed = true;
  assert.ok(!existsSync(join(home, 'cache', 'opencode-models.json')));
  assert.deepEqual(plan.calls(), [], 'no model is called to check a key');
  const found = await connect(plan, 'opencode-go');
  assert.equal(found.protocol, 'opencode');
  assert.equal(found.base_url, plan.root);
  assert.equal(found.models[0], 'glm-5.4');
  assert.equal(found.models.at(-1), 'beam-contributor');
  assert.deepEqual(found.named!['glm-5.4'], { name: 'GLM-5.4', note: '' });
  const file = join(home, 'cache', 'opencode-models.json');
  if (process.platform !== 'win32')
    assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, 'utf8').includes(plan.state.key));
  // While the service is away the list from before is used, and said to be that
  plan.state.listStatus = 503;
  const auth = settingsFor(plan.root, 'glm-5.4').auth;
  const kept = await availableModels(auth, plan.state.key, undefined, home);
  assert.deepEqual(kept.models, found.models);
  assert.match(
    kept.kept!,
    /^the list of \d{4}-\d\d-\d\d \d\d:\d\d · OpenCode did not list its models \(http 503\)\.$/,
  );
  new ModelCatalog(home).openCode.forget();
  assert.ok(!existsSync(file));
  assert.equal(
    (await availableModels(auth, plan.state.key, undefined, home)).status,
    'failed',
  );
  const payg = await openCodeService(t, { root: '/inference' });
  assert.ok((await connect(payg, 'opencode')).models.includes('minimax-m3'));
  // The list kept from before says nothing of a key
  await assert.rejects(connect(payg, 'opencode', 'wrong'), /did not accept/);
  payg.state.listStatus = 503;
  await assert.rejects(connect(payg, 'opencode'), {
    message: 'OpenCode did not list its models (http 503).',
  });
  const asked = payg.seen.length;
  for (const key of ['oc_sk_ab…yz', 'oc_sk_a\u200bb', 'oc_sk_a b'])
    await assert.rejects(
      connect(payg, 'opencode', key),
      /has a character that no key has/,
    );
  assert.equal(payg.seen.length, asked);
});

test('the usage of a plan is read once a minute, keeps its last numbers while the service is away, and is no matter of other connections', async (t) => {
  const service = await openCodeService(t);
  const home = scratch(t);
  saveCredentials({ api_key: service.state.key }, home);
  let now = Date.parse('2026-12-26T12:00:00Z');
  const reader = new PlanUsageReader(home, () => now);
  const settings = settingsFor(service.root, 'glm-5.4');
  const reads = () =>
    service.seen.filter(({ path }) => path === '/v1/usage').length;
  assert.equal(reader.view(settings), undefined);
  service.state.usageStatus = 500;
  const never = await reader.read(settings, 60_000);
  assert.equal(never.state, 'unavailable');
  assert.equal(planUsageLine(never), '');
  service.state.usageStatus = 200;
  assert.equal((await reader.read(settings, 60_000)).state, 'unavailable');
  assert.equal(reads(), 1, 'a failure is not asked again within the minute');
  now += 60_000;
  const [first] = await Promise.all([
    reader.read(settings, 60_000),
    reader.read(settings, 60_000),
  ]);
  assert.equal(reads(), 2);
  assert.ok(first.state === 'read');
  assert.equal(first.plan, 'OpenCode Go');
  assert.deepEqual(
    first.limits.map(({ kind, percent, reached }) => [kind, percent, reached]),
    [
      ['rolling', 11, false],
      ['weekly', 4, false],
      ['monthly', 2, false],
    ],
  );
  assert.equal(planUsageLine(first), '5 hours 11% · week 4% · month 2%');
  service.state.usageStatus = 500;
  now += 60_000;
  const stale = await reader.read(settings, 60_000);
  assert.ok(stale.state === 'read' && stale.problem);
  assert.equal(stale.readAt, first.readAt);
  // Another key is another connection: nothing of the one before is shown for it
  saveCredentials({ api_key: 'another' }, home);
  assert.equal(reader.view(settings), undefined);
  assert.deepEqual(await reader.read(defaultSettings()), { state: 'none' });
  const chatgpt = settingsFor('https://api.openai.com/v1', 'x');
  chatgpt.auth.protocol = 'chatgpt';
  assert.equal((await reader.read(chatgpt)).state, 'elsewhere');
  const payg = await openCodeService(t, { root: '/inference' });
  saveCredentials({ api_key: payg.state.key }, home);
  assert.deepEqual(await reader.read(settingsFor(payg.root, 'glm-5.4')), {
    state: 'none',
  });
  assert.equal(parseOpenCodeUsage({ usage: { rolling: null } }), undefined);
});

test("MiniMax's own addresses, each of two providers in the catalog, ask M3 to think too", async (t) => {
  // The catalog that ships with Circle
  const catalog = new ModelCatalog(scratch(t));
  const settings = defaultSettings();
  for (const base_url of [
    'https://api.minimax.cn/anthropic',
    'https://api.minimax.io/anthropic',
  ]) {
    settings.auth = { ...settings.auth, protocol: 'anthropic', base_url };
    const facts = (model: string) => catalog.facts(model, settings);
    assert.equal(facts('MiniMax-M3').thinkingSwitch, true, base_url);
    assert.deepEqual(facts('MiniMax-M3').effortLevels, []);
    assert.equal(facts('no-such-model').thinkingSwitch, undefined);
  }
  settings.auth.protocol = 'openai';
  settings.auth.base_url = 'https://api.minimax.cn/v1';
  assert.equal(
    catalog.facts('MiniMax-M3', settings).thinkingSwitch,
    undefined,
    'Chat Completions has no such field',
  );
  // Model Studio's Messages takes another value: its models are asked as before
  settings.auth.protocol = 'anthropic';
  settings.auth.base_url = 'https://dashscope.aliyuncs.com/apps/anthropic';
  const studio = catalog.facts('qwen3.7-plus', settings);
  assert.equal(studio.canDisableThinking, true);
  assert.equal(studio.thinkingSwitch, undefined);
  assert.equal(studio.effortLevels, undefined);
});

test("a request keeps within the limits of the service's list", async (t) => {
  const service = await openCodeService(t);
  service.state.rows = service.state.rows.map((row) =>
    row.id === 'minimax-m3'
      ? {
          ...row,
          limit: { context: 1_000_000, input: 900_000, output: 16_384 },
        }
      : row,
  );
  const home = await signedIn(t, service);
  const model = new GatewayModel(settingsFor(service.root, 'minimax-m3'), home);
  assert.equal(model.inputLimit, 900_000);
  await model.complete(request({ enforceBudget: true }));
  const { thinking, max_tokens } = service.calls().at(-1)!.json!;
  assert.deepEqual([thinking, max_tokens], [{ type: 'adaptive' }, 16_384]);
});

test('a conversation is measured after its model is known, and a service away for a moment is asked again', async (t) => {
  let away = 1;
  const service = await openCodeService(t, {
    respond: ({ path }, res) => {
      if (path !== '/v1/models' || away-- <= 0) return false;
      res.writeHead(503).end('{}');
      return true;
    },
  });
  // Signed in elsewhere: a key and no list
  const home = scratch(t);
  saveCredentials({ api_key: service.state.key }, home);
  const settings = settingsFor(service.root, 'glm-5.4');
  saveSettings(settings, home);
  const workspace = scratch(t);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      userHome: workspace,
      localContext: false,
      headless: true,
      bundledExtensions: false,
      settings,
    }),
  );
  cleanup(t, () => runtime.close());
  const long = Array.from({ length: 60_000 }, (_, i) => `word ${i}`).join(' ');
  const { answer } = await runtime.harness.run(long);
  assert.equal(answer, 'done');
  assert.equal(runtime.harness.model.contextWindow, 1_000_000);
  // Against the window of an unknown model the prompt was summarized away before it was sent
  const steps = service.calls().filter(({ json }) => json!.tools?.length);
  assert.equal(steps.length, 1);
  assert.ok(JSON.stringify(steps[0]!.json).includes('word 59999'));
});

test('a stopped request, a logout and the end of Circle wait for no read of the service', async (t) => {
  const held = new Set<string>();
  const service = await openCodeService(t, {
    // Asked, and never answered
    respond: ({ path }) => held.has(path),
  });
  const home = await signedIn(t, service);
  const file = join(home, 'cache', 'opencode-models.json');
  const quick = async (work: Promise<unknown>) => {
    const from = performance.now();
    await assert.rejects(work);
    assert.ok(performance.now() - from < 2000);
  };
  held.add('/v1/usage').add('/v1/models');
  service.state.limited = true;
  const stop = new AbortController();
  const refused = new GatewayModel(settingsFor(service.root, 'glm-5.4'), home);
  const asking = refused.complete(request({ signal: stop.signal }));
  await until(() => service.seen.some(({ path }) => path === '/v1/usage'));
  setTimeout(() => stop.abort(), 20);
  await quick(asking);
  const unknown = new GatewayModel(settingsFor(service.root, 'new-2'), home);
  const lists = () =>
    service.seen.filter(({ path }) => path === '/v1/models').length;
  const before = lists();
  const again = new AbortController();
  const reading = unknown.complete(request({ signal: again.signal }));
  await until(() => lists() > before);
  setTimeout(() => again.abort(), 20);
  await quick(reading);
  for (const { catalog } of [refused, unknown]) await catalog.close();
  // A read under way brings no list back after a logout
  const { openCode } = new ModelCatalog(home);
  const late = openCode.read(service.root, service.state.key);
  await until(() => lists() > before + 1);
  setTimeout(() => openCode.forget(), 20);
  await quick(late);
  assert.ok(!existsSync(file));
  held.clear();
  await openCode.read(service.root, service.state.key);
  assert.ok(existsSync(file), 'signed in again');
  const closing = new ModelCatalog(home);
  held.add('/v1/models');
  const open = closing.openCode.read(service.root, service.state.key);
  setTimeout(() => void closing.close(), 20);
  await quick(open);
});

test('two keys at one address share neither a refusal nor a limit', async (t) => {
  const service = await openCodeService(t);
  const home = await signedIn(t, service);
  const { openCode } = new ModelCatalog(home);
  const [good, bad] = await Promise.allSettled([
    openCode.read(service.root, service.state.key),
    openCode.read(service.root, 'revoked'),
  ]);
  assert.deepEqual([good.status, bad.status], ['fulfilled', 'rejected']);
  service.state.usage.rolling!.percent = 100;
  assert.match(
    (await openCode.limitInTheWay(service.root, service.state.key))!.said,
    /5-hour limit/,
  );
  service.state.key = 'second';
  service.state.usage.rolling = { status: 'unlimited', percent: 3 };
  assert.equal(await openCode.limitInTheWay(service.root, 'second'), undefined);
});

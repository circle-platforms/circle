import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.js';
import type {
  RuntimeCommandName,
  RuntimeUpdate,
} from '../src/runtime-protocol.js';
import { ModelCatalog } from '../../../src/model_catalog.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.js';
import {
  openCodeRow,
  openCodeService,
} from '../../../tests/opencode-fixture.js';
import { cleanup, scratch, until } from '../../../tests/helpers.js';

type Service = Awaited<ReturnType<typeof openCodeService>>;
const MINUTE = 60_000;

/** The desktop's runtime with nothing connected, and the calls its window makes. */
function desktop(t: TestContext, service: Service) {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const updates: RuntimeUpdate[] = [];
  const replies: unknown[] = [];
  const logged: string[] = [];
  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    catalog: (path) =>
      new ModelCatalog(path, { env: { CIRCLE_NO_MODELS_REFRESH: '1' } }),
    emit: (update) => updates.push(update),
    log: (text) => logged.push(text),
  });
  cleanup(t, () => controller.close());
  const call = async (
    name: RuntimeCommandName,
    payload: Record<string, unknown> = {},
  ) => {
    const reply = await controller.dispatch({
      id: randomUUID(),
      name,
      payload,
      sessionId: controller.snapshot().activeSessionId,
    });
    replies.push(reply);
    return reply;
  };
  const session = () => {
    const snapshot = controller.snapshot();
    return snapshot.sessions.find(({ id }) => id === snapshot.activeSessionId)!;
  };
  return {
    home,
    controller,
    call,
    session,
    logged,
    kept: join(home, 'cache', 'opencode-models.json'),
    connect: async (model = 'glm-5.4') => {
      const reply = await call('configure', {
        endpoint: service.root,
        protocol: 'opencode',
        provider: 'opencode-go',
        model,
        apiKey: service.state.key,
      });
      assert.equal(reply.ok, true, reply.error);
    },
    /** One message, until the conversation is at rest again; its newest failure line. */
    say: async (text: string) => {
      const before = service.calls().length;
      const reply = await call('prompt', { text });
      assert.equal(reply.ok, true, reply.error);
      await until(
        () =>
          service.calls().length > before &&
          session().state === 'idle' &&
          controller.snapshot().sessions.every(({ state }) => state === 'idle'),
        { label: `the turn of “${text}” ends` },
      );
      return session().messages.findLast(({ id }) => id.startsWith('failure-'));
    },
    /** The steps of turns that were sent; a title is asked for without tools. */
    steps: () => service.calls().filter(({ json }) => json?.tools?.length),
    /** What reached the window: the key must be in none of it. */
    shown: () => JSON.stringify([replies, updates, controller.snapshot()]),
  };
}

test('the connection form checks the key first, lists the models by name and saves only a listed one', async (t) => {
  const service = await openCodeService(t);
  const f = desktop(t, service);
  const probe = (apiKey = service.state.key) =>
    f.call('probe-connection', {
      endpoint: service.root,
      provider: 'opencode-go',
      apiKey,
    });
  const nothingSaved = () => {
    assert.equal(loadSettings(f.home).initialized, false);
    assert.equal(existsSync(join(f.home, 'credentials.json')), false);
  };

  const wrong = await probe('oc_sk_another');
  assert.equal(wrong.ok, false);
  assert.equal(
    wrong.error,
    'OpenCode did not accept this key: make one at https://opencode.ai/console, under API keys.',
  );
  service.state.subscribed = false;
  const planless = await probe();
  assert.equal(
    planless.error,
    'This key has no OpenCode Go plan: subscribe at https://opencode.ai/console, or connect with OpenCode pay as you go.',
  );
  service.state.subscribed = true;
  service.state.listStatus = 503;
  assert.equal(
    (await probe()).error,
    'OpenCode did not list its models (http 503).',
  );
  service.state.listStatus = 200;
  nothingSaved();

  const found = await probe();
  assert.equal(found.ok, true, found.error);
  const { models, named, status, protocol, baseUrl } = found.data as {
    models: string[];
    named: Record<string, { name: string; note: string }>;
    status: string;
    protocol: string;
    baseUrl: string;
  };
  assert.deepEqual(
    [status, protocol, baseUrl],
    ['discovered', 'opencode', service.root],
  );
  assert.equal(models[0], 'glm-5.4');
  assert.equal(models.at(-1), 'beam-contributor');
  assert.ok(!models.includes('nova-free') && !models.includes('embed-1'));
  assert.deepEqual(named['glm-5.4'], { name: 'GLM-5.4', note: '' });
  assert.match(named['beam-contributor']!.note, /trains on what it is sent/);
  assert.deepEqual(service.calls(), [], 'no model is called for a check');

  const configure = (payload: Record<string, unknown>) =>
    f.call('configure', {
      endpoint: service.root + '/openai/v1',
      protocol: 'opencode',
      provider: 'opencode-go',
      model: 'glm-5.4',
      apiKey: service.state.key,
      ...payload,
    });
  assert.equal(
    (await configure({ provider: undefined })).error,
    'invalid protocol',
  );
  assert.equal(
    (await configure({ provider: 'custom' })).error,
    'invalid protocol',
  );
  assert.equal(
    (await configure({ provider: 'openai' })).error,
    'provider protocol mismatch',
  );
  assert.equal(
    (await configure({ model: 'typed-model' })).error,
    "typed-model is not in OpenCode Go's model list · /models lists what it offers",
  );
  nothingSaved();
  const saved = await configure({});
  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual(loadSettings(f.home).auth, {
    provider: 'opencode-go',
    protocol: 'opencode',
    base_url: service.root,
    model: 'glm-5.4',
    api_key_ref: 'api_key',
  });
  if (process.platform !== 'win32')
    assert.equal(
      statSync(join(f.home, 'credentials.json')).mode & 0o777,
      0o600,
    );
  const { settings, models: picker, modelsListed } = f.controller.snapshot();
  assert.deepEqual(
    [settings.protocol, settings.provider, modelsListed],
    ['opencode', 'opencode-go', true],
  );
  assert.deepEqual(
    picker.map(({ id }) => id),
    models,
  );
  assert.equal(picker[0]!.name, 'GLM-5.4');
  assert.equal(picker[0]!.note, undefined);
  assert.equal(picker[0]!.inputPrice, null);
  assert.match(picker.at(-1)!.note!, /^trains on what it is sent · /);
  // The window leaves such a model out of its cycling by this, not by the words of the note
  assert.deepEqual(
    picker.filter(({ training }) => training).map(({ id }) => id),
    ['beam-contributor'],
  );
  assert.ok(!f.shown().includes(service.state.key));
});

test('a model chosen for the conversation is asked through its own API, and an unlisted one is refused', async (t) => {
  const service = await openCodeService(t);
  const f = desktop(t, service);
  await f.connect();
  await f.say('first');
  const lists = () => service.seen.filter(({ path }) => path === '/v1/models');
  const read = lists().length;
  assert.equal((await f.call('set-model', { modelId: 'minimax-m4' })).ok, true);
  assert.equal(lists().length, read, 'a listed model needs no new list');
  await f.say('second');
  assert.deepEqual(
    f.steps().map(({ path }) => path),
    ['/openai/v1/chat/completions', '/anthropic/v1/messages'],
  );

  // A typed id that the kept list does not have is looked up in the list of now
  const typed = await f.call('set-model', {
    modelId: 'glm-6',
    listed: false,
  });
  assert.equal(
    typed.error,
    "glm-6 is not in OpenCode Go's model list · /models lists what it offers",
  );
  assert.equal(lists().length, read + 1);
  assert.equal(f.session().model, 'minimax-m4');
  service.state.rows.push(
    openCodeRow('glm-6', 'chat-completions', { supported: true }),
  );
  const listed = await f.call('set-model', { modelId: 'glm-6', listed: false });
  assert.equal(listed.ok, true, listed.error);
  assert.equal(f.session().model, 'glm-6');

  // A plan has no price per call: no answer and no meter carries one
  const { messages, meters } = f.session();
  assert.ok(messages.some(({ usage }) => usage));
  for (const { usage } of messages) assert.equal(usage?.cost, undefined);
  assert.equal(meters?.cost, '');
});

test('a typed model is looked up while other commands go on, and gives way to what was changed meanwhile', async (t) => {
  // While it is held, the service says nothing to who asks for its list
  const held: (() => void)[] = [];
  let hold = false;
  const service = await openCodeService(t, {
    respond: ({ path }, res) => {
      if (!hold || path !== '/v1/models') return false;
      held.push(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: service.state.rows }));
      });
      return true;
    },
  });
  const f = desktop(t, service);
  await f.connect();
  /** Type an id that only the list of now has; the answer comes with `release`. */
  const type = async (id: string) => {
    hold = true;
    service.state.rows.push(
      openCodeRow(id, 'chat-completions', { supported: true }),
    );
    const reply = f.call('set-model', { modelId: id, listed: false });
    await until(() => held.length === 1, { label: 'the list is asked for' });
    return async () => {
      hold = false;
      held.pop()!();
      return reply;
    };
  };
  const dropped = (id: string) =>
    `${id} is not used: the model or the connection was changed while OpenCode was asked for it`;

  const first = await type('glm-6');
  await f.say('sent while the service is silent');
  assert.equal(f.steps().at(-1)!.json!.model, 'glm-5.4');
  const found = await first();
  assert.equal(found.ok, true, found.error);
  assert.equal(f.session().model, 'glm-6');

  const second = await type('glm-7');
  assert.equal((await f.call('set-model', { modelId: 'minimax-m4' })).ok, true);
  assert.equal((await second()).error, dropped('glm-7'));
  assert.equal(f.session().model, 'minimax-m4');

  const third = await type('glm-8');
  await f.connect('kimi-k3.2-flash');
  assert.equal((await third()).error, dropped('glm-8'));
  assert.equal(f.session().model, 'kimi-k3.2-flash');

  const fourth = await type('glm-9');
  const { id } = f.session();
  assert.equal((await f.call('new-session')).ok, true);
  assert.notEqual(f.session().id, id);
  assert.equal(
    (await fourth()).error,
    'session changed; retry from the current session',
  );
  assert.deepEqual(
    f.controller.snapshot().sessions.map(({ model }) => model),
    ['kimi-k3.2-flash', 'kimi-k3.2-flash'],
  );
});

test("OpenCode's own address typed as a custom endpoint goes on as the provider it belongs to", async (t) => {
  const service = await openCodeService(t);
  // The published address, answered by the stand-in
  const { fetch } = globalThis;
  t.mock.method(globalThis, 'fetch', (url: unknown, init?: RequestInit) =>
    fetch(String(url).replace('https://opencode.ai', service.base), init),
  );
  const plan = 'https://opencode.ai/inference/go';
  for (const provider of ['custom', undefined]) {
    const f = desktop(t, service);
    const connection = {
      endpoint: plan + '/openai/v1/',
      apiKey: service.state.key,
      ...(provider ? { provider } : {}),
    };
    const probe = await f.call('probe-connection', connection);
    assert.equal(probe.ok, true, probe.error);
    const found = probe.data as Record<string, unknown> & { models: string[] };
    assert.deepEqual(
      [found.provider, found.protocol, found.baseUrl, found.models[0]],
      ['opencode-go', 'opencode', plan, 'glm-5.4'],
    );
    const saved = await f.call('configure', {
      ...connection,
      protocol: 'openai',
      model: 'glm-5.4',
    });
    assert.equal(saved.ok, true, saved.error);
    const { auth } = loadSettings(f.home);
    assert.deepEqual(
      [auth.provider, auth.protocol, auth.base_url],
      ['opencode-go', 'opencode', plan],
    );
  }
  // A relay of the service is known by the connection in use
  const f = desktop(t, service);
  await f.connect();
  const relay = await f.call('probe-connection', {
    endpoint: service.root,
    provider: 'custom',
    apiKey: '',
  });
  assert.equal(
    (relay.data as { provider?: string }).provider,
    'opencode-go',
    relay.error,
  );
});

test('a list that gives a model another API is told where the conversation goes on with it', async (t) => {
  const service = await openCodeService(t);
  const f = desktop(t, service);
  await f.connect();
  service.state.answers.push({ thinking: 'hm', text: 'yes' });
  await f.say('first');
  service.state.rows = service.state.rows.map((row) =>
    row.id === 'glm-5.4' ? openCodeRow('glm-5.4', 'messages', {}) : row,
  );
  assert.equal((await f.call('discover-models')).ok, true);
  const told = () =>
    f.session().messages.filter(({ id }) => id.startsWith('model-api-'));
  assert.deepEqual(told(), [], 'a new list moves no conversation');
  assert.equal((await f.call('set-model', { modelId: 'glm-5.4' })).ok, true);
  await f.say('second');
  await f.say('third');
  assert.deepEqual(
    told().map(({ role, text }) => [role, text]),
    [
      [
        'notice',
        'OpenCode now serves glm-5.4 over Messages (Chat Completions before) · reasoning of earlier answers is not sent back',
      ],
    ],
  );
});

test('a refused turn says in its own words what is wrong, and a reached limit which one and until when', async (t) => {
  const service = await openCodeService(t);
  const f = desktop(t, service);
  await f.connect();
  service.state.limited = true;
  service.state.usage.weekly = {
    status: 'rate-limited',
    percent: 100,
    resetsAt: new Date(2099, 11, 28, 9, 0).toISOString(),
  };
  const limit = await f.say('over the limit');
  assert.equal(f.steps().length, 1, 'not sent again before the reset');
  assert.equal(limit?.failureCause, 'rate_limit');
  assert.equal(
    limit?.text.split('\n')[0],
    '✖ Usage limit reached · the weekly limit of your OpenCode Go plan · resets 2099-12-28 09:00',
  );
  assert.equal(f.session().stopped?.resumable, true);
  service.state.limited = false;

  service.state.forbidden.add('glm-5.4');
  const forbidden = await f.say('a model for others');
  assert.equal(forbidden?.failureCause, 'refused');
  assert.equal(
    forbidden?.text.split('\n')[0],
    '✖ OpenCode does not let this key use glm-5.4: Only for OpenCode.',
  );
  service.state.forbidden.clear();
  service.state.subscribed = false;
  const planless = await f.say('without a plan');
  assert.equal(planless?.failureCause, 'refused');
  assert.match(planless!.text, /^✖ This key has no OpenCode Go plan: /);
  service.state.subscribed = true;
  const { key } = service.state;
  service.state.key = 'oc_sk_replaced';
  const refused = await f.say('with an old key');
  assert.equal(refused?.failureCause, 'refused');
  assert.match(refused!.text, /^✖ OpenCode did not accept this key: /);
  assert.equal(f.session().stopped?.resumable, false);
  assert.ok(!f.shown().includes(key));
});

test('a title that is refused has the whole reason in the log', async (t) => {
  const reason =
    'This model is offered to a few workspaces for now. Ask the owner of yours to turn it on under Settings, Models, Early access, and then try again.';
  const service = await openCodeService(t, {
    respond: ({ path, json }, res) => {
      // A title is asked for without tools
      if (path.startsWith('/v1/') || json?.tools?.length) return false;
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'ForbiddenError', message: reason },
        }),
      );
      return true;
    },
  });
  const f = desktop(t, service);
  await f.connect();
  await f.say('explain how the parser of this project reads a file');
  await until(() => f.logged.length > 0, { label: 'the refusal is logged' });
  assert.deepEqual(f.logged, [
    `title failed · ${f.session().id} · OpenCode does not let this key use glm-5.4: ${reason}`,
  ]);
});

test('a start that failed is still said after the window has asked for the usage', async (t) => {
  const service = await openCodeService(t);
  const f = desktop(t, service);
  writeFileSync(join(f.home, 'extensions'), 'not a folder');
  await f.controller.initialize();
  const said = () => f.controller.snapshot().runtime?.error;
  const problem = said();
  assert.match(problem ?? '', /ENOTDIR|not a directory/);
  await f.call('plan-usage');
  assert.equal(said(), problem);
  // A person's own command goes on from it
  await f.call('set-effort', { effort: 'high' });
  assert.equal(said(), undefined);
});

test('a key saved while the usage is read has its own usage in the same answer', async (t) => {
  // The first key's reading is held until the second key is saved
  let hold = false;
  let release: (() => void) | undefined;
  const service = await openCodeService(t, {
    respond: ({ path }, res) => {
      if (!hold || path !== '/v1/usage') return false;
      hold = false;
      release = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ usage: { rolling: { percent: 99 } } }));
      };
      return true;
    },
  });
  const f = desktop(t, service);
  await f.connect();
  hold = true;
  const asked = f.call('plan-usage');
  await until(() => !!release, { label: 'the usage is asked for' });
  service.state.key = 'oc_sk_second';
  await f.connect();
  assert.equal(f.controller.snapshot().planUsage, undefined);
  release!();
  const { data } = await asked;
  const usage = data as ReturnType<RuntimeController['snapshot']>['planUsage'];
  assert.ok(usage?.state === 'read');
  assert.equal(usage.limits[0]!.percent, 11);
  assert.deepEqual(f.controller.snapshot().planUsage, usage);
});

test('the usage of the plan is read once a minute, and the last one stays while the service is away', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const service = await openCodeService(t);
  const f = desktop(t, service);
  const reads = () =>
    service.seen.filter(({ path }) => path === '/v1/usage').length;
  const usage = async () => {
    const reply = await f.call('plan-usage');
    assert.equal(reply.ok, true, reply.error);
    assert.deepEqual(f.controller.snapshot().planUsage, reply.data);
    return reply.data as NonNullable<
      ReturnType<RuntimeController['snapshot']>['planUsage']
    >;
  };
  assert.deepEqual(await usage(), { state: 'none' });
  assert.equal(reads(), 0, 'nothing is asked without a connection');

  // Never read: the plan is known, and nothing of its limits
  service.state.usageStatus = 503;
  await f.connect();
  assert.equal(f.controller.snapshot().planUsage, undefined);
  const never = await usage();
  assert.equal(never.state, 'unavailable');
  service.state.usageStatus = 200;
  t.mock.timers.tick(MINUTE);
  const first = await usage();
  assert.ok(first.state === 'read');
  assert.equal(first.plan, 'OpenCode Go');
  assert.deepEqual(
    first.limits.map(({ kind, percent }) => [kind, percent]),
    [
      ['rolling', 11],
      ['weekly', 4],
      ['monthly', 2],
    ],
  );
  const asked = reads();
  service.state.usage.rolling!.percent = 23;
  t.mock.timers.tick(MINUTE - 1);
  assert.deepEqual(await usage(), first);
  assert.equal(reads(), asked, 'not asked again within the minute');
  t.mock.timers.tick(1);
  const second = await usage();
  assert.equal(second.state === 'read' && second.limits[0]!.percent, 23);
  assert.equal(reads(), asked + 1);

  service.state.usageStatus = 503;
  t.mock.timers.tick(MINUTE);
  const stale = await usage();
  assert.ok(stale.state === 'read' && second.state === 'read');
  assert.deepEqual(
    [stale.limits, stale.readAt],
    [second.limits, second.readAt],
  );
  assert.match(stale.problem!, /http 503/);
  assert.ok(!f.shown().includes(service.state.key));
});

test('the list from before fills the picker while the service is away, and signing out takes it', async (t) => {
  const service = await openCodeService(t);
  const f = desktop(t, service);
  await f.connect();
  const before = f.controller.snapshot().models.map(({ id }) => id);
  service.state.listStatus = 503;
  const found = await f.call('discover-models');
  assert.equal(found.ok, true, found.error);
  const { models, detail, kept } = found.data as {
    models: string[];
    detail: string;
    kept?: boolean;
  };
  assert.deepEqual([models, kept], [before, true]);
  assert.match(
    detail,
    /^the list of \d{4}-\d\d-\d\d \d\d:\d\d · OpenCode did not list its models \(http 503\)\.$/,
  );
  // The connection form is told the same of the list it shows
  const probe = async () =>
    (
      await f.call('probe-connection', {
        endpoint: service.root,
        provider: 'opencode-go',
        apiKey: '',
      })
    ).data as { models: string[]; kept?: string; provider?: string };
  const form = await probe();
  assert.deepEqual([form.models, form.kept], [before, detail]);
  assert.equal(form.provider, undefined, 'the form asked with the right one');
  service.state.listStatus = 200;
  assert.equal((await probe()).kept, undefined);
  assert.equal(
    ((await f.call('discover-models')).data as { detail: string }).detail,
    '',
  );
  assert.match(readFileSync(f.kept, 'utf8'), /glm-5\.4/);
  await f.call('plan-usage');
  assert.equal(f.controller.snapshot().planUsage?.state, 'read');
  const out = await f.call('logout');
  assert.equal(out.ok, true, out.error);
  assert.equal(existsSync(f.kept), false);
  assert.deepEqual(f.controller.snapshot().planUsage, { state: 'none' });
  assert.ok(!f.shown().includes(service.state.key));
});

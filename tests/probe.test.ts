import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type IncomingMessage } from 'node:http';
import { resolveEndpoint } from '../src/probe.js';
import { availableModels, connectionModels } from '../src/connection_models.js';
import { ModelCatalog, slimCatalog } from '../src/model_catalog.js';
import { PROVIDER_PRESETS, providerPreset } from '../src/providers.js';
import { SetupFlow } from '../src/tui/setup_flow.js';
import { runLineInit, type LinePrompter } from '../src/line_setup.js';
import {
  loadSettings,
  loadCredentials,
  loadSettingsFromDict,
  type ModelAuth,
} from '../src/settings.js';
import { scratch } from './helpers.js';

async function gateway(
  t: Parameters<typeof scratch>[0],
  reply: (req: IncomingMessage) => unknown,
) {
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    seen.push(req);
    const body = reply(req);
    if (body === undefined) res.writeHead(404).end();
    else
      res
        .setHeader('Content-Type', 'application/json')
        .end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((done) => server.close(() => done()));
  });
  return {
    base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    seen,
  };
}
test('OpenAI discovery preserves SDK paths, supports Together arrays, and only adds v1 to unversioned roots', async (t) => {
  for (const [path, answer, saved] of [
    ['', '/models', ''],
    ['/gateway', '/gateway/v1/models', '/gateway/v1'],
    ['/v2', '/v2/models', '/v2'],
    ['/v1beta/openai', '/v1beta/openai/models', '/v1beta/openai'],
    ['/openai/v1', '/openai/v1/models', '/openai/v1'],
  ]) {
    const { base, seen } = await gateway(t, (req) =>
      req.url === answer
        ? [{ id: 'one' }, { id: 'two' }, { id: 'one' }]
        : undefined,
    );
    const found = await resolveEndpoint(base + path, 'test-key', {
      protocol: 'openai',
    });
    assert.equal(found.status, 'discovered');
    assert.equal(found.base_url, base + saved);
    assert.deepEqual(found.models, ['one', 'two']);
    assert.ok(
      seen.every(
        (req) =>
          req.headers.authorization === 'Bearer test-key' &&
          !req.headers['x-api-key'],
      ),
    );
    if (path === '/v2')
      assert.deepEqual(
        seen.map((req) => req.url),
        ['/v2/models'],
      );
  }
});
test('Anthropic follows has_more beyond 20 models, encodes cursors and keeps its prefix and authentication on every page', async (t) => {
  const first = Array.from({ length: 20 }, (_, i) => ({ id: `model-${i}` }));
  const { base, seen } = await gateway(t, (req) => {
    const url = new URL(req.url!, 'http://test');
    assert.equal(url.pathname, '/anthropic/v1/models');
    return !url.search
      ? { data: first, has_more: true, last_id: 'cursor /&?' }
      : {
          data: [{ id: 'model-20' }, first[0]],
          has_more: false,
          last_id: 'model-20',
        };
  });
  const found = await resolveEndpoint(base + '/anthropic/v1/', 'key', {
    protocol: 'anthropic',
  });
  assert.equal(found.base_url, base + '/anthropic');
  assert.equal(found.models.length, 21);
  assert.equal(found.models.at(-1), 'model-20');
  assert.equal(
    new URL(seen[1]!.url!, base).searchParams.get('after_id'),
    'cursor /&?',
  );
  assert.ok(
    seen.every(
      (req) =>
        req.headers['x-api-key'] === 'key' &&
        req.headers['anthropic-version'] === '2023-06-01' &&
        !req.headers.authorization,
    ),
  );
});
test('a failed or cyclic later Anthropic page never returns a truncated successful list', async (t) => {
  for (const mode of ['http', 'invalid', 'cycle', 'empty', 'missing']) {
    const { base, seen } = await gateway(t, (req) => {
      if (!req.url!.includes('?'))
        return {
          data: [{ id: 'first' }],
          has_more: true,
          last_id: mode === 'missing' ? undefined : 'first',
        };
      if (mode === 'http') return undefined;
      if (mode === 'invalid') return { data: [{ id: 3 }] };
      return {
        data: mode === 'empty' ? [] : [{ id: 'first' }],
        has_more: true,
        last_id: 'first',
      };
    });
    const found = await resolveEndpoint(base, 'key', { protocol: 'anthropic' });
    assert.equal(found.status, 'failed', mode);
    assert.deepEqual(found.models, []);
    assert.ok(seen.length <= 2);
  }
});
test('provider presets are explicit, skip discovery and remain editable without being saved as an online list', async (t) => {
  const home = scratch(t);
  let calls = 0;
  const flow = new SetupFlow(home, async () => {
    calls++;
    throw Error('must not discover presets');
  });
  assert.equal(flow.step, 'provider');
  flow.chooseProvider('bailian-anthropic');
  flow.submitUrl('http://127.0.0.1:12345/custom/anthropic/v1');
  flow.submitKey('synthetic');
  await flow.runProbe();
  assert.equal(calls, 0);
  assert.equal(flow.step, 'model');
  assert.match(flow.status, /presets.*unverified/);
  assert.ok(flow.models.includes('qwen3.8-max'));
  flow.use('my-own-id');
  assert.equal(flow.auth().model, 'my-own-id');
  assert.equal(flow.auth().base_url, 'http://127.0.0.1:12345/custom/anthropic');
  assert.equal(flow.auth().protocol, 'anthropic');
  assert.equal(flow.auth().provider, 'bailian-anthropic');
  assert.equal(loadSettings(home).initialized, false);
  const providerIndex =
    PROVIDER_PRESETS.findIndex((p) => p.id === 'bailian-anthropic') + 1;
  const answers = [
    String(providerIndex),
    'http://127.0.0.1:12345/custom/anthropic/v1',
    'synthetic',
    'my-own-id',
  ];
  const said: string[] = [];
  const io: LinePrompter = {
    ask: async () => answers.shift(),
    say: (line) => said.push(line),
    close() {},
  };
  await runLineInit(home, io);
  assert.equal(loadSettings(home).auth.model, 'my-own-id');
  assert.equal(loadSettings(home).auth.protocol, 'anthropic');
  assert.equal(loadSettings(home).auth.provider, 'bailian-anthropic');
  assert.equal(loadCredentials(home).api_key, 'synthetic');
  assert.match(
    said.join('\n'),
    /provider presets; model and key are unverified/,
  );
});

test('runtime model lists preserve the selected source for every provider', async (t) => {
  const catalog = new ModelCatalog(scratch(t), {
    data: slimCatalog(
      Object.fromEntries(
        PROVIDER_PRESETS.filter((p) => p.catalogId).map((p) => [
          p.catalogId!,
          {
            api: p.baseUrl,
            npm: '@ai-sdk/openai-compatible',
            models: {
              'catalog-model': {
                modalities: { input: ['text'], output: ['text'] },
                limit: { context: 1000 },
              },
              'image-only': {
                type: 'image',
                modalities: { input: ['text'], output: ['image'] },
              },
              'embedding-only': {
                type: 'embedding',
                modalities: { input: ['text'], output: ['text'] },
              },
            },
          },
        ]),
      ),
    ),
  });
  for (const provider of PROVIDER_PRESETS) {
    const protocol = provider.protocol ?? 'openai';
    // Its list also says how a model is asked, and is read by opencode.ts (opencode.test.ts)
    if (protocol === 'opencode') continue;
    const auth: ModelAuth = {
      provider: provider.id,
      protocol,
      base_url:
        provider.baseUrl ||
        (provider.id === 'azure'
          ? 'https://account.example/openai/v1'
          : provider.id === 'foundry-anthropic'
            ? 'https://account.example/anthropic'
            : 'http://127.0.0.1:18999/custom'),
      model: 'current',
      api_key_ref: 'api_key',
    };
    const calls: { url: string; protocol?: string }[] = [];
    const found = await availableModels(
      auth,
      'key',
      async (url, key, options) => {
        calls.push({ url, protocol: options?.protocol });
        return {
          protocol: options?.protocol ?? 'openai',
          models: ['online-model'],
          inferred: false,
          base_url: url,
          status: 'discovered',
          detail: '',
        };
      },
      catalog,
    );
    if (provider.source === 'preset') {
      assert.equal(calls.length, 0, provider.id);
      assert.equal(found.status, 'preset', provider.id);
      assert.deepEqual(
        found.models,
        provider.catalogId && provider.protocol === 'openai'
          ? ['catalog-model']
          : [...provider.models],
        provider.id,
      );
    } else {
      assert.equal(calls.length, 1, provider.id);
      assert.equal(calls[0]!.protocol, protocol, provider.id);
      assert.equal(found.status, 'discovered', provider.id);
      assert.deepEqual(found.models, ['online-model'], provider.id);
    }
  }
});

test('legacy preset routes are inferred without overriding explicit custom or unknown providers', async () => {
  const online = async (url: string) => ({
    protocol: 'openai',
    models: ['online-model'],
    inferred: false,
    base_url: url,
    status: 'discovered' as const,
    detail: '',
  });
  for (const [baseUrl, protocol, expected] of [
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'openai', 'bailian'],
    [
      'https://dashscope.aliyuncs.com/apps/anthropic',
      'anthropic',
      'bailian-anthropic',
    ],
    [
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      'openai',
      'bailian',
    ],
    [
      'https://workspace.cn-beijing.maas.aliyuncs.com/apps/anthropic',
      'anthropic',
      'bailian-anthropic',
    ],
  ] as const) {
    const found = await availableModels(
      { protocol, base_url: baseUrl, model: 'current', api_key_ref: 'api_key' },
      'key',
      async () => {
        throw Error('legacy preset must not discover');
      },
    );
    assert.equal(found.status, 'preset');
    assert.equal(found.protocol, protocol);
    assert.ok(found.models.includes('qwen3.8-max'), expected);
  }
  for (const provider of ['custom', 'future-provider']) {
    let calls = 0;
    const found = await availableModels(
      {
        provider,
        protocol: 'openai',
        base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'current',
        api_key_ref: 'api_key',
      },
      'key',
      async (url) => {
        calls++;
        return online(url);
      },
    );
    assert.equal(calls, 1, provider);
    assert.equal(found.status, 'discovered', provider);
  }
  const settings = loadSettingsFromDict({
    auth: { provider: ' future-provider ', protocol: 'openai' },
  });
  assert.equal(settings.auth.provider, 'future-provider');
});

test('current and legacy Zhipu connections only offer glm-5.4 on the published plan routes', async (t) => {
  const home = scratch(t);
  for (const [provider, protocol, baseUrl] of [
    ['zhipu', 'openai', 'https://open.bigmodel.cn/api/paas/v4'],
    ['zhipu-anthropic', 'anthropic', 'https://open.bigmodel.cn/api/anthropic'],
    [
      'zhipu-coding-plan',
      'openai',
      'https://open.bigmodel.cn/api/coding/paas/v4',
    ],
  ] as const) {
    const plan = provider !== 'zhipu';
    assert.equal(providerPreset(provider).models.includes('glm-5.4'), plan);
    // The saved provider names the list; an older connection has only its URL and protocol.
    for (const saved of [
      provider,
      undefined,
      ...(protocol === 'openai' ? ['zhipu'] : []),
    ]) {
      const found = await availableModels(
        {
          ...(saved ? { provider: saved } : {}),
          protocol,
          base_url: baseUrl,
          model: 'glm-5.4',
          api_key_ref: 'api_key',
        },
        'key',
        async () => {
          throw Error('a preset must not discover');
        },
        home,
      );
      assert.equal(found.status, 'preset', `${provider} ${saved}`);
      assert.equal(found.protocol, protocol, `${provider} ${saved}`);
      assert.equal(found.models.includes('glm-5.4'), plan);
      assert.ok(found.models.includes('glm-5.3'));
    }
  }
});

test('an online provider failure remains a failure and never falls back to presets or another protocol', async (t) => {
  const { base, seen } = await gateway(t, () => undefined);
  const found = await connectionModels(base + '/v2', 'key', 'qianfan');
  assert.equal(found.status, 'failed');
  assert.equal(found.protocol, 'openai');
  assert.equal(found.inferred, false);
  assert.deepEqual(found.models, []);
  assert.deepEqual(
    seen.map((req) => req.url),
    ['/v2/models'],
  );
  await assert.rejects(
    connectionModels(base, 'key', 'unknown'),
    /unknown provider/,
  );
});
test('a model list that takes longer than 2.5 s is still found, and a timeout ends discovery', async (t) => {
  // api.kimi.com answered after the old 2.5 s limit on a user's network
  const slow = createServer((req, res) => {
    const timer = setTimeout(
      () =>
        res
          .setHeader('Content-Type', 'application/json')
          .end(JSON.stringify({ data: [{ id: 'kimi-for-coding' }] })),
      3000,
    );
    res.on('close', () => clearTimeout(timer));
  });
  const seen: string[] = [];
  const silent = createServer((req) => void seen.push(req.url ?? ''));
  for (const server of [slow, silent]) {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(() => {
      server.closeAllConnections();
      return new Promise<void>((done) => server.close(() => done()));
    });
  }
  const at = (server: typeof slow) =>
    `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const found = await resolveEndpoint(at(slow) + '/coding/v1', 'key');
  assert.equal(found.status, 'discovered');
  assert.deepEqual(found.models, ['kimi-for-coding']);
  // Without a version or a protocol there are four URLs to try; after a timeout, none
  const failed = await resolveEndpoint(at(silent), 'key', { timeout: 200 });
  assert.equal(failed.status, 'failed');
  assert.match(failed.detail, /^timeout failure on 127\.0\.0\.1:\d+:/);
  assert.deepEqual(seen, ['/models']);
});

test('an edited preset URL uses the known destination model source', async (t) => {
  const calls: string[] = [];
  const probe = async (url: string) => {
    calls.push(url);
    return {
      protocol: 'openai',
      base_url: url,
      models: ['key-model'],
      status: 'discovered' as const,
      inferred: false,
      detail: '',
    };
  };
  const base = 'https://api.deepseek.com';
  const saved = {
    provider: 'zhipu',
    protocol: 'openai',
    base_url: base,
    model: 'key-model',
    api_key_ref: 'api_key',
  };
  assert.deepEqual(
    (await connectionModels(base, 'fixture', 'zhipu', probe, scratch(t)))
      .models,
    ['key-model'],
  );
  assert.deepEqual(
    (await availableModels(saved, 'fixture', probe, scratch(t))).models,
    ['key-model'],
  );
  assert.deepEqual(calls, [base, base]);
});

test('a late setup probe cannot restore the model list of a previous endpoint', async (t) => {
  type Reply = Awaited<ReturnType<typeof resolveEndpoint>>;
  const pendingProbes = new Map<string, (reply: Reply) => void>();
  const flow = new SetupFlow(
    scratch(t),
    (url) => new Promise<Reply>((resolve) => pendingProbes.set(url, resolve)),
  );
  const run = (path: string) => {
    flow.chooseProvider('custom');
    flow.submitUrl('http://127.0.0.1/' + path);
    flow.submitKey('fixture');
    return flow.runProbe();
  };
  const pending = run('old');
  const latest = run('new');
  pendingProbes.get('http://127.0.0.1/old')!({
    protocol: 'openai',
    base_url: 'http://127.0.0.1/old',
    models: ['old-model'],
    status: 'discovered',
    inferred: false,
    detail: '',
  });
  await pending;
  assert.equal(flow.step, 'probing');
  assert.deepEqual(flow.models, []);
  pendingProbes.get('http://127.0.0.1/new')!({
    protocol: 'openai',
    base_url: 'http://127.0.0.1/new',
    models: ['new-model'],
    status: 'discovered',
    inferred: false,
    detail: '',
  });
  await latest;
  assert.deepEqual(flow.models, ['new-model']);
  assert.equal(flow.baseUrl, 'http://127.0.0.1/new');
});

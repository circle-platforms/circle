import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { GatewayModel } from '../src/model.js';
import {
  canAutoResumePausedTurn,
  classifyRecoverableModelPause,
} from '../src/model_pause.js';
import { PROVIDER_PRESETS } from '../src/providers.js';
import { runRpc } from '../src/rpc.js';
import { AgentRuntime } from '../src/runtime.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

interface GatewayHit {
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

function sseChunks(
  chunks: Array<{ delta: Record<string, unknown>; finish?: string | null }>,
): string {
  return (
    chunks
      .map(
        ({ delta, finish = null }) =>
          'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? { usage: { prompt_tokens: 4, completion_tokens: 3 } }
              : {}),
          }) +
          '\n\n',
      )
      .join('') + 'data: [DONE]\n\n'
  );
}

async function startGateway(
  t: TestContext,
  handler: (
    hit: GatewayHit,
    response: import('node:http').ServerResponse,
  ) => void,
) {
  const hits: GatewayHit[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const hit: GatewayHit = {
      url: request.url ?? '/',
      headers: request.headers,
      body,
    };
    if (request.method === 'POST' && hit.url.endsWith('/chat/completions'))
      hits.push(hit);
    handler(hit, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${address.port}/v1`, hits };
}

async function openApp(
  t: TestContext,
  home: string,
  workspace: string,
  settings: ReturnType<typeof defaultSettings>,
  model?: ScriptedModel,
) {
  const app = new SessionApp(workspace, home, settings);
  const ui = app as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: ReturnType<typeof setTimeout>;
    renderTimer?: ReturnType<typeof setTimeout>;
    animation?: ReturnType<typeof setTimeout>;
    input: { close: () => void };
    views: Map<string, { interactions: { close: () => void } }>;
    sessions?: { close: () => Promise<void> };
    browsers: Map<string, { close: () => Promise<void> }>;
    handle: (event: {
      type: 'key' | 'paste';
      key?: string;
      char?: string;
      text?: string;
    }) => void;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    ...(model ? { model } : { model: new GatewayModel(settings, home) }),
    headless: true,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    for (const timer of [ui.flashTimer, ui.renderTimer, ui.animation])
      if (timer) clearTimeout(timer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? app.runtime?.close());
    await Promise.all(
      [...ui.browsers.values()].map((browser) => browser.close()),
    );
  });
  return { app, ui };
}

test('classifyRecoverableModelPause identifies quota, auth, and rate-limit pauses while ignoring drift and non-pause tips', (t) => {
  assert.deepEqual(
    classifyRecoverableModelPause('HTTP 402 payment required', 402),
    { reason: 'quota', status: 402 },
  );
  assert.deepEqual(classifyRecoverableModelPause('payment required'), {
    reason: 'quota',
  });
  assert.deepEqual(
    classifyRecoverableModelPause(
      'Your credit balance is too low to access the API.',
      400,
    ),
    { reason: 'quota', status: 400 },
  );
  assert.deepEqual(
    classifyRecoverableModelPause('Incorrect API key provided', 401),
    { reason: 'auth', status: 401 },
  );
  assert.deepEqual(classifyRecoverableModelPause('Too many requests', 429), {
    reason: 'rate_limit',
    status: 429,
  });
  assert.equal(
    classifyRecoverableModelPause(
      'saved connection changed in another Circle runtime; reconnect before continuing',
    ),
    undefined,
  );
  assert.equal(classifyRecoverableModelPause('fetch failed'), undefined);
  // A spent budget under a status that says something else
  for (const [status, message] of [
    [403, 'Key limit exceeded (total limit)'],
    [403, 'Budget limit exceeded (weekly limit). Contact your org admin.'],
    [400, 'You have reached your specified API usage limits. You will'],
    [400, 'You have reached your specified workspace API usage limits.'],
    [429, 'You have reached your API usage limits: your organization has'],
  ] as const)
    assert.deepEqual(classifyRecoverableModelPause(message, status), {
      reason: 'quota',
      status,
    });
  // Model Studio's tokens a minute are a rate limit though they are worded like a used-up quota; the same words on a
  // 403, and the allowances that say "allocated quota exceeded" after another word, are used up
  assert.deepEqual(
    classifyRecoverableModelPause(
      '429 Allocated quota exceeded, please increase your quota limit.',
      429,
    ),
    { reason: 'rate_limit', status: 429 },
  );
  for (const [status, message] of [
    [429, '429 month allocated quota exceeded'],
    [429, '429 Free allocated quota exceeded.'],
    [403, '403 Allocated quota exceeded, please increase your quota limit.'],
  ] as const)
    assert.deepEqual(classifyRecoverableModelPause(message, status), {
      reason: 'quota',
      status,
    });
  // A plan that the endpoint reports used up by its code, in words that do not say so, is a quota, whether the codes
  // come from the failed turn's event or from the error; Model Studio's tokens a minute carry the same code and are not
  const plan = '429 Your token-plan quota has been exhausted.';
  const minute =
    '429 Allocated quota exceeded, please increase your quota limit.';
  assert.deepEqual(
    classifyRecoverableModelPause(plan, 429, undefined, ['insufficient_quota']),
    { reason: 'quota', status: 429 },
  );
  assert.deepEqual(
    classifyRecoverableModelPause(
      plan,
      undefined,
      Object.assign(new Error(plan), {
        status: 429,
        error: { code: 'insufficient_quota' },
      }),
    ),
    { reason: 'quota', status: 429 },
  );
  assert.deepEqual(
    classifyRecoverableModelPause(minute, 429, undefined, [
      'insufficient_quota',
    ]),
    { reason: 'rate_limit', status: 429 },
  );
  for (const message of [
    'not signed in to ChatGPT · /login or `circle --init` signs in again',
    'ChatGPT sign-in has ended (invalid_grant) · /login signs in again',
  ])
    assert.deepEqual(classifyRecoverableModelPause(message), {
      reason: 'auth',
    });
  // A refused request may quote what the person wrote
  for (const quoted of [
    'why does it say usage limit reached?',
    'fix the "key limit exceeded" message',
    'it says not signed in to ChatGPT',
  ])
    assert.equal(
      classifyRecoverableModelPause(
        `400 [{'type': 'string_type', 'msg': 'Input should be a valid string', 'input': '${quoted}'}]`,
        400,
      ),
      undefined,
      quoted,
    );
  assert.deepEqual(
    classifyRecoverableModelPause(
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2027-01-01."}}',
      400,
    ),
    { reason: 'quota', status: 400 },
  );
  // A used-up plan said inside an accepted stream comes without a status
  assert.deepEqual(
    classifyRecoverableModelPause(
      "Usage limit reached · your ChatGPT plan, or Circle's limit within it · Manage usage: https://chatgpt.com/settings/usage",
    ),
    { reason: 'rate_limit', status: 429 },
  );

  const home = scratch(t);
  const store = new CheckpointStore(home);
  cleanup(t, () => store.close());
  const session = store.create('/synthetic', 'm1', '', 'pause-tip');
  store.append(session.id, [{ id: 'u1', role: 'user', content: 'hi' }]);
  const head = store.get(session.id)!.head;
  const pause = {
    sessionId: session.id,
    head,
    reason: 'quota' as const,
    message: '402 quota',
    status: 402,
    model: 'm1',
    pausedAt: Date.now(),
  };
  assert.equal(canAutoResumePausedTurn(store, pause, session.id), true);
  assert.equal(
    canAutoResumePausedTurn(store, pause, session.id, { viewOnly: true }),
    false,
  );
  assert.equal(
    canAutoResumePausedTurn(store, pause, session.id, { busy: true }),
    false,
  );
  store.append(session.id, [{ id: 'a1', role: 'assistant', content: 'done' }]);
  assert.equal(canAutoResumePausedTurn(store, pause, session.id), false);
});

test('12-5 quota pause preserves completed tool results and /models auto-resumes from breakpoint without re-running tools', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  writeFileSync(join(workspace, 'note.txt'), 'preserved tool artifact\n');
  let toolExecutions = 0;

  const { base, hits } = await startGateway(t, (hit, response) => {
    if (hit.url.endsWith('/models')) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          data: [{ id: 'quota-model' }, { id: 'backup-model' }],
        }),
      );
      return;
    }
    if (!hit.url.endsWith('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    if (hit.body.model === 'quota-model') {
      const messages = (hit.body.messages as Array<{ role: string }>) ?? [];
      if (!messages.some((m) => m.role === 'tool')) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
          sseChunks([
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_read_1',
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: JSON.stringify({ path: 'note.txt' }),
                    },
                  },
                ],
              },
              finish: 'tool_calls',
            },
          ]),
        );
        return;
      }
      response.writeHead(402, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: { message: 'insufficient_quota', type: 'quota_exceeded' },
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      sseChunks([
        {
          delta: { content: 'resumed on backup-model cleanly' },
          finish: 'stop',
        },
      ]),
    );
  });

  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'quota-model';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'tok-quota' }, home);

  const { app } = await openApp(t, home, workspace, settings);
  const runtime = app.runtime!;
  runtime.bus.subscribe((event) => {
    if (event.kind === 'tool_start' && !event.tags.subagent) toolExecutions++;
  });

  await app.submit('inspect note.txt');
  assert.equal(toolExecutions, 1);
  assert.equal(runtime.pausedTurn?.reason, 'quota');
  assert.equal(runtime.pausedTurn?.status, 402);

  await app.submit('/models backup-model');
  await until(
    () =>
      !runtime.busy &&
      runtime.store
        .messages(runtime.session.id)
        .some(
          (message) =>
            message.role === 'assistant' &&
            message.content === 'resumed on backup-model cleanly',
        ),
    { label: 'resumed turn completion after /models switch' },
  );

  assert.equal(
    toolExecutions,
    1,
    'completed tool call must not re-run on resume',
  );
  assert.equal(runtime.pausedTurn, undefined);
  assert.equal(hits.at(-1)?.body.model, 'backup-model');
  const resumedMessages = hits.at(-1)?.body.messages as Array<{
    role: string;
    content?: string;
  }>;
  assert.equal(
    resumedMessages.filter((message) => message.role === 'user').length,
    1,
    'resumed request keeps single original prompt without duplicating',
  );
  assert.ok(
    resumedMessages.some(
      (message) =>
        message.role === 'tool' &&
        String(message.content ?? '').includes('preserved tool artifact'),
    ),
    'resumed request sends persisted tool result',
  );

  // Clean session must not misfire on subsequent /models switch.
  const countBefore = hits.length;
  await app.submit('/models quota-model');
  await delay(50);
  assert.equal(hits.length, countBefore);
});

test('12-5 auth pause auto-resumes once /login updates the key, and /reload resumes after external credential recovery', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  let requireReloadKey = false;

  const { base, hits } = await startGateway(t, (hit, response) => {
    if (hit.url.endsWith('/models')) {
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: 'qwen3.8-max' }] }));
      return;
    }
    if (!hit.url.endsWith('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    const auth = hit.headers.authorization;
    if (requireReloadKey) {
      if (auth !== 'Bearer reloaded-key') {
        response
          .writeHead(402, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'payment required' } }));
        return;
      }
      response
        .writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end(
          sseChunks([
            { delta: { content: 'reloaded recovery ok' }, finish: 'stop' },
          ]),
        );
      return;
    }
    if (auth !== 'Bearer fresh-login-key') {
      response
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end(
          JSON.stringify({ error: { message: 'Incorrect API key provided' } }),
        );
      return;
    }
    response
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(
        sseChunks([
          { delta: { content: 'login recovery ok' }, finish: 'stop' },
        ]),
      );
  });

  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'qwen3.8-max';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'expired-key' }, home);

  const { app, ui } = await openApp(t, home, workspace, settings);
  const runtime = app.runtime!;

  await app.submit('finish the report');
  assert.equal(runtime.pausedTurn?.reason, 'auth');

  // Complete /login flow to enter fresh-login-key.
  const key = async (name: string) => {
    ui.handle({ type: 'key', key: name, char: '' });
    await delay(1);
  };
  await app.submit('/login');
  const bailianIndex = PROVIDER_PRESETS.findIndex(
    (item) => item.id === 'bailian',
  );
  assert(bailianIndex >= 0);
  for (let i = 0; i < bailianIndex; i++) await key('down');
  await key('enter');
  await key('ctrl+u');
  ui.handle({ type: 'paste', text: base });
  await key('enter');
  ui.handle({ type: 'paste', text: 'fresh-login-key' });
  await key('enter');
  await until(() =>
    Boolean(app.state.picker?.items.some((item) => item.key === 'qwen3.8-max')),
  );
  await key('enter');

  await until(
    () =>
      !runtime.busy &&
      runtime.store
        .messages(runtime.session.id)
        .some(
          (message) =>
            message.role === 'assistant' &&
            message.content === 'login recovery ok',
        ),
    { label: 'auto-resume after /login' },
  );
  assert.equal(hits.at(-1)?.headers.authorization, 'Bearer fresh-login-key');
  assert.equal(runtime.pausedTurn, undefined);

  // Now hit 402, update credentials on disk externally, and recover via /reload.
  requireReloadKey = true;
  await app.submit('second task');
  assert.equal((runtime as AgentRuntime).pausedTurn?.reason, 'quota');

  saveCredentials({ api_key: 'reloaded-key' }, home);
  await app.submit('/reload');
  await until(
    () =>
      !runtime.busy &&
      runtime.store
        .messages(runtime.session.id)
        .some(
          (message) =>
            message.role === 'assistant' &&
            message.content === 'reloaded recovery ok',
        ),
    { label: 'auto-resume after /reload' },
  );
  assert.equal(hits.at(-1)?.headers.authorization, 'Bearer reloaded-key');
});

test('12-5 non-recoverable errors and manual interrupts never record pausedTurn or auto-run', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const { base, hits } = await startGateway(t, (hit, response) => {
    if (!hit.url.endsWith('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    response.destroy();
  });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'm1';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'tok' }, home);

  const scripted = new ScriptedModel([
    async (request) => {
      await new Promise((_resolve, reject) =>
        request.signal.addEventListener('abort', () =>
          reject(request.signal.reason),
        ),
      );
      return {
        message: { id: 'unused', role: 'assistant', content: '' },
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
      };
    },
  ]);
  const { app } = await openApp(t, home, workspace, settings, scripted);
  const runtime = app.runtime!;

  const running = app.submit('aborted prompt');
  await until(() => scripted.requests.length === 1);
  await runtime.cancel();
  await running;
  assert.equal(runtime.pausedTurn, undefined);
  await app.submit('/models m2');
  await delay(50);
  assert.equal(hits.length, 0);
});

test('12-5 RPC set_model auto-resumes a recoverable rate-limit pause', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const { base, hits } = await startGateway(t, (hit, response) => {
    if (!hit.url.endsWith('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    if (hit.body.model === 'limited-model') {
      response
        .writeHead(429, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
      return;
    }
    response
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(
        sseChunks([{ delta: { content: 'rpc resumed ok' }, finish: 'stop' }]),
      );
  });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'limited-model';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'tok' }, home);

  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      headless: true,
      model: new GatewayModel(settings, home, undefined, {
        wait: async () => {},
      }),
    }),
  );
  cleanup(t, () => runtime.close());
  const input = new PassThrough();
  cleanup(t, () => {
    input.destroy();
  });
  const output: Record<string, unknown>[] = [];
  const runner = runRpc(runtime, {
    input,
    write: (line) => output.push(JSON.parse(line)),
  });
  input.write(
    JSON.stringify({ id: 'p1', type: 'prompt', message: 'go' }) + '\n',
  );
  await until(
    () => output.filter((row) => row.type === 'agent_settled').length === 1,
  );
  assert.equal(runtime.pausedTurn?.reason, 'rate_limit');

  input.write(
    JSON.stringify({ id: 'm1', type: 'set_model', modelId: 'ready-model' }) +
      '\n',
  );
  await until(
    () => output.filter((row) => row.type === 'agent_settled').length === 2,
  );
  assert.equal(hits.at(-1)?.body.model, 'ready-model');
  assert.equal(
    runtime.store.messages(runtime.session.id).at(-1)?.content,
    'rpc resumed ok',
  );
  input.end();
  await runner;
});

test('12-5 quota pause persists across close() and auto-resumes once on reopen (-c), while cancel() clears it', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  writeFileSync(join(workspace, 'note.txt'), 'persisted across restart\n');
  let allowSuccess = false;
  let toolExecutions = 0;

  const { base, hits } = await startGateway(t, (hit, response) => {
    if (!hit.url.endsWith('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    const messages = (hit.body.messages as Array<{ role: string }>) ?? [];
    if (!messages.some((m) => m.role === 'tool')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
        sseChunks([
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_persist_1',
                  type: 'function',
                  function: {
                    name: 'read_file',
                    arguments: JSON.stringify({ path: 'note.txt' }),
                  },
                },
              ],
            },
            finish: 'tool_calls',
          },
        ]),
      );
      return;
    }
    if (!allowSuccess) {
      response
        .writeHead(402, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'insufficient_quota' } }));
      return;
    }
    response
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(
        sseChunks([
          { delta: { content: 'reopened quota resumed' }, finish: 'stop' },
        ]),
      );
  });

  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'm1';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'tok' }, home);

  const first = await openApp(
    t,
    home,
    workspace,
    settings,
    new GatewayModel(settings, home, undefined, {
      wait: async () => {},
    }) as unknown as ScriptedModel,
  );
  first.app.runtime!.bus.subscribe((event) => {
    if (event.kind === 'tool_start' && !event.tags.subagent) toolExecutions++;
  });
  const sessionId = first.app.runtime!.session.id;
  await first.app.submit('read note.txt');
  assert.equal(toolExecutions, 1);
  assert.equal(first.app.runtime!.pausedTurn?.reason, 'quota');
  await (first.ui.sessions?.close() ?? first.app.runtime!.close());

  allowSuccess = true;
  const second = new SessionApp(workspace, home, settings);
  const ui2 = second as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: ReturnType<typeof setTimeout>;
    renderTimer?: ReturnType<typeof setTimeout>;
    animation?: ReturnType<typeof setTimeout>;
    input: { close: () => void };
    views: Map<string, { interactions: { close: () => void } }>;
    sessions?: { close: () => Promise<void> };
    browsers: Map<string, { close: () => Promise<void> }>;
  };
  ui2.screen.render = () => {};
  await second.attach({
    workspace,
    home,
    settings,
    model: new GatewayModel(settings, home, undefined, {
      wait: async () => {},
    }),
    headless: true,
    continue: true,
  });
  cleanup(t, async () => {
    ui2.off?.();
    ui2.offSignals?.();
    for (const timer of [ui2.flashTimer, ui2.renderTimer, ui2.animation])
      if (timer) clearTimeout(timer);
    ui2.input.close();
    for (const view of ui2.views.values()) view.interactions.close();
    await (ui2.sessions?.close() ?? second.runtime?.close());
    await Promise.all([...ui2.browsers.values()].map((b) => b.close()));
  });

  await until(
    () =>
      !second.runtime!.busy &&
      second
        .runtime!.store.messages(sessionId)
        .some((m) => m.content === 'reopened quota resumed'),
    { label: 'persisted quota pause auto-resumes on reopen' },
  );
  assert.equal(second.runtime!.session.id, sessionId);
  assert.equal(toolExecutions, 1);
  assert.equal(hits.length, 3);
  assert.equal(second.runtime!.store.pausedTurn(sessionId), undefined);

  // Explicit cancel clears persisted pause.
  allowSuccess = false;
  await second.submit('second pause');
  assert.equal(second.runtime!.pausedTurn?.reason, 'quota');
  await second.runtime!.cancel();
  assert.equal(second.runtime!.store.pausedTurn(sessionId), undefined);
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  CheckpointStore,
  INTERRUPTED_TOOL_RESULT,
} from '../src/checkpoint_store.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../src/types.js';
import { cleanup, scratch, until } from './helpers.js';

const runExec = promisify(execFile);

async function attachApp(
  t: TestContext,
  options: {
    home: string;
    workspace: string;
    settings: ReturnType<typeof defaultSettings>;
    model: ScriptedModel;
    continue?: boolean;
    session?: string;
    suppressInterruptedContinue?: boolean;
  },
) {
  const app = new SessionApp(options.workspace, options.home, options.settings);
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
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace: options.workspace,
    home: options.home,
    settings: options.settings,
    model: options.model,
    headless: true,
    ...(options.continue !== undefined ? { continue: options.continue } : {}),
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.suppressInterruptedContinue !== undefined
      ? { suppressInterruptedContinue: options.suppressInterruptedContinue }
      : {}),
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

test('CheckpointStore interrupted continuation gate handles crashes, tool crashes, second crashes, clean errors, and idempotency', (t) => {
  const home = scratch(t);
  const store = new CheckpointStore(home);
  cleanup(t, () => store.close());

  // 1. Open-turn crash after tool result -> repairInterrupted -> auto-continuable once.
  const crashed = store.create('/synthetic', 'm1', 'crashed');
  store.append(crashed.id, [
    { id: 'u1', role: 'user', content: 'compile step' },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc1', name: 'read_file', args: { path: 'a.txt' } }],
    },
    {
      id: 't1',
      role: 'tool',
      tool_call_id: 'tc1',
      name: 'read_file',
      status: 'success',
      content: 'ok',
    },
  ]);
  store.noteTurn(crashed.id);
  store.repairInterrupted(crashed.id);
  assert.equal(store.canContinueInterrupted(crashed.id), true);
  assert.equal(store.claimInterruptedContinue(crashed.id), true);
  assert.equal(
    store.canContinueInterrupted(crashed.id),
    false,
    'reopening after failed auto-continue must not loop forever',
  );
  assert.equal(store.claimInterruptedContinue(crashed.id), false);

  // 2. Subsequent reply + second crash on the same session repairs cleanly again.
  store.append(crashed.id, [
    { id: 'a2', role: 'assistant', content: 'done 1' },
    { id: 'u2', role: 'user', content: 'compile step 2' },
  ]);
  store.noteTurn(crashed.id);
  store.repairInterrupted(crashed.id);
  assert.equal(store.canContinueInterrupted(crashed.id), true);

  // 3. Pending tool crash -> synthetic error tool result -> continuable.
  const midTool = store.create('/synthetic', 'm1', 'mid-tool');
  store.append(midTool.id, [
    { id: 'u3', role: 'user', content: 'run tool' },
    {
      id: 'a3',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc2', name: 'read_file', args: { path: 'b.txt' } }],
    },
  ]);
  store.noteTurn(midTool.id);
  store.repairInterrupted(midTool.id);
  assert.equal(
    store.messages(midTool.id).at(-1)?.content,
    INTERRUPTED_TOOL_RESULT,
  );
  assert.equal(store.canContinueInterrupted(midTool.id), true);

  // 4. Clean network failure (no crash marker), shell line, partial Esc reply, and finished reply stay false.
  const netErr = store.create('/synthetic', 'm1', 'net-err');
  store.append(netErr.id, [
    { id: 'u4', role: 'user', content: 'try it' },
    {
      id: 'a4',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc3', name: 'read_file', args: { path: 'c.txt' } }],
    },
    {
      id: 't4',
      role: 'tool',
      tool_call_id: 'tc3',
      name: 'read_file',
      status: 'success',
      content: 'real result',
    },
  ]);
  assert.equal(store.canContinueInterrupted(netErr.id), false);

  const stopped = store.create('/synthetic', 'm1', 'stopped');
  store.append(stopped.id, [
    { id: 'u5', role: 'user', content: 'write' },
    { id: 'a5', role: 'assistant', content: 'partial', interrupted: true },
  ]);
  assert.equal(store.canContinueInterrupted(stopped.id), false);
});

test('12-6 reopening via -c continues an interrupted turn from its saved tool context without duplicating prompts or re-running tools', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  writeFileSync(join(workspace, 'data.txt'), 'kept tool data\n');

  const store = new CheckpointStore(home);
  const session = store.create(workspace, 'scripted', 'crashed work');
  store.append(session.id, [
    { id: 'u1', role: 'user', content: 'finish compiling' },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_keep', name: 'read_file', args: { path: 'data.txt' } },
      ],
    },
    {
      id: 't1',
      role: 'tool',
      tool_call_id: 'call_keep',
      name: 'read_file',
      status: 'success',
      content: 'kept tool data\n',
    },
  ]);
  store.noteTurn(session.id);
  store.close();

  let toolsExecuted = 0;
  const model = new ScriptedModel([
    async (request: ModelRequest): Promise<ModelResponse> => ({
      message: {
        id: 'a2',
        role: 'assistant',
        content:
          'resumed from checkpoint after tool: ' +
          request.messages.filter((m) => m.role === 'tool').length,
      },
      usage: emptyUsage(),
    }),
  ]);
  const settings = trustFolder(defaultSettings(), workspace);
  const { app } = await attachApp(t, {
    home,
    workspace,
    settings,
    model,
    continue: true,
  });
  app.runtime!.bus.subscribe((event) => {
    if (event.kind === 'tool_start') toolsExecuted++;
  });

  await until(
    () =>
      !app.runtime!.busy &&
      app
        .runtime!.store.messages(session.id)
        .some(
          (m) =>
            m.role === 'assistant' &&
            m.content === 'resumed from checkpoint after tool: 1',
        ),
    { label: 'auto-continue completion on attach(-c)' },
  );

  assert.equal(toolsExecuted, 0, 'already-saved tool result must not re-run');
  assert.equal(model.requests.length, 1);
  assert.equal(
    model.requests[0]!.messages.filter((m) => m.role === 'user' && !m.internal)
      .length,
    1,
    'original user prompt must not be duplicated',
  );
  assert.equal(
    app.runtime!.store.canContinueInterrupted(session.id),
    false,
    'completed turn is no longer pending auto-continue',
  );
});

test('12-6 /continue and /resume auto-continue interrupted sessions while leaving clean error sessions idle', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const store = new CheckpointStore(home);

  // Clean network failure (must stay idle on /continue, matching S12-16 invariant).
  const cleanFailed = store.create(workspace, 'scripted', 'clean failed');
  store.append(cleanFailed.id, [
    { id: 'uc', role: 'user', content: 'start' },
    {
      id: 'ac',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc_c', name: 'ls', args: { path: '.' } }],
    },
    {
      id: 'tc',
      role: 'tool',
      tool_call_id: 'tc_c',
      name: 'ls',
      status: 'success',
      content: 'ok',
    },
  ]);

  // Mid-tool interrupted session (must auto-continue on /resume).
  const interruptedTool = store.create(
    workspace,
    'scripted',
    'interrupted tool',
  );
  store.append(interruptedTool.id, [
    { id: 'ui', role: 'user', content: 'run step' },
    {
      id: 'ai',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc_i', name: 'ls', args: { path: '.' } }],
    },
  ]);
  store.noteTurn(interruptedTool.id);
  store.close();

  const model = new ScriptedModel([
    async (): Promise<ModelResponse> => ({
      message: {
        id: 'resumed-ok',
        role: 'assistant',
        content: 'handled interrupted tool',
      },
      usage: emptyUsage(),
    }),
  ]);
  const settings = trustFolder(defaultSettings(), workspace);
  const { app } = await attachApp(t, { home, workspace, settings, model });

  // Open cleanFailed via /resume: must NOT call model.
  await app.submit(`/resume ${cleanFailed.id}`);
  assert.equal(app.runtime!.session.id, cleanFailed.id);
  assert.equal(model.requests.length, 0);

  // Switch to interruptedTool via /resume: MUST auto-continue once!
  await app.submit(`/resume ${interruptedTool.id}`);
  await until(
    () =>
      app.runtime!.session.id === interruptedTool.id &&
      !app.runtime!.busy &&
      app
        .runtime!.store.messages(interruptedTool.id)
        .some((m) => m.content === 'handled interrupted tool'),
    { label: '/resume auto-continue for mid-tool crash' },
  );
  assert.equal(model.requests.length, 1);
  assert.equal(
    model.requests[0]!.messages.at(-1)?.content,
    INTERRUPTED_TOOL_RESULT,
  );

  // /continue back to cleanFailed stays idle.
  await app.submit('/continue');
  assert.equal(app.runtime!.session.id, cleanFailed.id);
  assert.equal(model.requests.length, 1);
});

test('12-6 --print and -c with an explicit prompt never auto-continue an older interrupted turn behind the scenes', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const hits: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (body.max_tokens !== 80) hits.push(body);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
      'data: ' +
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: 'print answer' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'm1';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'tok' }, home);

  const store = new CheckpointStore(home);
  const crashed = store.create(workspace, 'm1', 'crashed');
  store.append(crashed.id, [
    { id: 'u1', role: 'user', content: 'old crashed task' },
  ]);
  store.noteTurn(crashed.id);
  store.close();

  const { stdout } = await runExec(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli.ts',
      '-p',
      '-c',
      'explicit print prompt',
      workspace,
    ],
    {
      env: { ...process.env, CIRCLE_HOME: home },
    },
  );
  assert.match(stdout, /print answer/);
  assert.equal(hits.length, 1, 'headless -p runs only the explicit prompt');

  // Verify TUI attach with suppressInterruptedContinue keeps it idle too.
  const model = new ScriptedModel([]);
  const { app } = await attachApp(t, {
    home,
    workspace,
    settings,
    model,
    continue: true,
    suppressInterruptedContinue: true,
  });
  assert.equal(app.runtime!.session.id, crashed.id);
  assert.equal(model.requests.length, 0);
});

test('12-6 normal close during active request and network failure auto-continue once on reopen (-c) while keeping /continue idle after network error', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  writeFileSync(join(workspace, 'kept.txt'), 'ok-kept\n');
  const settings = trustFolder(defaultSettings(), workspace);

  // 1. Mid-request runtime close preserves open turn and auto-continues once on -c reopen.
  const midCloseModel = new ScriptedModel([
    {
      message: {
        id: 'a-tool',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc-1', name: 'read_file', args: { path: 'kept.txt' } },
        ],
      },
      usage: emptyUsage(),
    },
    async (request: ModelRequest): Promise<ModelResponse> =>
      await new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () =>
          reject(request.signal.reason ?? new Error('closed')),
        );
      }),
  ]);
  const first = await attachApp(t, {
    home,
    workspace,
    settings,
    model: midCloseModel,
  });
  const closedSessionId = first.app.runtime!.session.id;
  const inFlight = first.app.submit('mid-close job');
  await until(() => midCloseModel.requests.length === 2);
  await (first.ui.sessions?.close() ?? first.app.runtime!.close());
  await inFlight;

  const afterCloseModel = new ScriptedModel([
    async (request: ModelRequest): Promise<ModelResponse> => ({
      message: {
        id: 'after-close',
        role: 'assistant',
        content:
          'resumed after close with tools=' +
          request.messages.filter((m) => m.role === 'tool').length,
      },
      usage: emptyUsage(),
    }),
  ]);
  const reopenedClose = await attachApp(t, {
    home,
    workspace,
    settings,
    model: afterCloseModel,
    continue: true,
  });
  await until(
    () =>
      !reopenedClose.app.runtime!.busy &&
      reopenedClose.app
        .runtime!.store.messages(closedSessionId)
        .some((m) => m.content === 'resumed after close with tools=1'),
    { label: 'auto-continue after mid-request close' },
  );
  assert.equal(afterCloseModel.requests.length, 1);
  await (reopenedClose.ui.sessions?.close() ??
    reopenedClose.app.runtime!.close());

  // 2. Network error + close stays idle on /continue and auto-continues once on -c reopen.
  const netHome = scratch(t);
  const netModel = new ScriptedModel([
    {
      message: {
        id: 'n-tool',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'tc-net', name: 'read_file', args: { path: 'kept.txt' } },
        ],
      },
      usage: emptyUsage(),
    },
    async () => {
      throw new TypeError('fetch failed');
    },
  ]);
  const netFirst = await attachApp(t, {
    home: netHome,
    workspace,
    settings,
    model: netModel,
  });
  const netSessionId = netFirst.app.runtime!.session.id;
  await netFirst.app.submit('network cut job');
  assert.equal(
    netFirst.app.runtime!.store.canContinueNetworkInterrupted(netSessionId),
    true,
  );
  await (netFirst.ui.sessions?.close() ?? netFirst.app.runtime!.close());

  const slashCheckModel = new ScriptedModel([]);
  const slashApp = await attachApp(t, {
    home: netHome,
    workspace,
    settings,
    model: slashCheckModel,
  });
  await slashApp.app.submit('/continue');
  assert.equal(slashApp.app.runtime!.session.id, netSessionId);
  assert.equal(slashCheckModel.requests.length, 0);
  await (slashApp.ui.sessions?.close() ?? slashApp.app.runtime!.close());

  const netResumeModel = new ScriptedModel([
    async (request: ModelRequest): Promise<ModelResponse> => ({
      message: {
        id: 'after-net',
        role: 'assistant',
        content:
          'resumed after network with tools=' +
          request.messages.filter((m) => m.role === 'tool').length,
      },
      usage: emptyUsage(),
    }),
  ]);
  const reopenedNet = await attachApp(t, {
    home: netHome,
    workspace,
    settings,
    model: netResumeModel,
    continue: true,
  });
  await until(
    () =>
      !reopenedNet.app.runtime!.busy &&
      reopenedNet.app
        .runtime!.store.messages(netSessionId)
        .some((m) => m.content === 'resumed after network with tools=1'),
    { label: 'auto-continue after network error on -c reopen' },
  );
  assert.equal(netResumeModel.requests.length, 1);
  assert.equal(
    reopenedNet.app.runtime!.store.canContinueNetworkInterrupted(netSessionId),
    false,
  );
});

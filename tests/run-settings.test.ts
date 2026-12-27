import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { SessionApp } from '../src/tui/session_app.js';
import { ScriptedModel } from '../src/testing.js';
import {
  defaultSettings,
  loadSettings,
  saveCredentials,
  saveSettings,
  settingsForRun,
  trustFolder,
} from '../src/settings.js';
import { cleanup, scratch } from './helpers.js';

function project(workspace: string, values: Record<string, unknown>): void {
  mkdirSync(join(workspace, '.circle'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify(values),
  );
}

test('the terminal applies project settings and --model for the run only; saving one setting writes nothing else', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  let saved = defaultSettings();
  saved.initialized = true;
  saved.auth.base_url = 'http://127.0.0.1:9/v1';
  saved.auth.model = 'saved-model';
  saved.theme = 'dark';
  saved.allowed_commands = ['npm *'];
  saved = trustFolder(saved, workspace);
  saveSettings(saved, home);
  project(workspace, {
    model: 'project-model',
    theme: 'light',
    hide_thinking: true,
    default_thinking: 'low',
    allowed_commands: ['git *'],
  });
  const app = new SessionApp(workspace, home, loadSettings(home));
  const ui = app as any;
  ui.screen.render = () => {};
  cleanup(t, () => {
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
  });
  app.applyRunSettings('flag-model');
  assert.equal(app.settings.auth.model, 'flag-model');
  assert.equal(app.state.model, 'flag-model');
  assert.equal(app.settings.theme, 'light');
  assert.equal(app.settings.default_thinking, 'low');
  assert.equal(app.state.showThinking, false);
  // the project's command patterns come on top of the user's
  assert.deepEqual(app.settings.allowed_commands, ['npm *', 'git *']);
  const runtime = new AgentRuntime({
    workspace,
    home,
    settings: app.settings,
    model: new ScriptedModel(),
    modelOverride: 'flag-model',
    headless: true,
  });
  cleanup(t, () => runtime.close());
  app.runtime = runtime;
  assert.deepEqual(runtime.policy.allowedCommands, ['npm *', 'git *']);
  await app.command('themes', 'auto');
  await app.command('trust', '');
  const file = loadSettings(home);
  assert.equal(file.theme, 'auto');
  assert.equal(file.auth.model, 'saved-model');
  assert.equal(file.hide_thinking, false);
  assert.equal(file.default_thinking, '');
  assert.deepEqual(file.allowed_commands, ['npm *']);
  project(workspace, {
    model: 'project-model',
    theme: 'light',
    hide_thinking: true,
    default_thinking: 'low',
    allowed_commands: ['git *', 'make *'],
  });
  await runtime.reloadIntegrations();
  assert.equal(runtime.options.settings.auth.model, 'flag-model');
  assert.equal(runtime.options.settings.hide_thinking, true);
  // a reload hands the policy the fresh pattern list
  assert.deepEqual(runtime.policy.allowedCommands, [
    'npm *',
    'git *',
    'make *',
  ]);
});

test("a project's command patterns wait for the folder to be trusted", async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  let saved = defaultSettings();
  saved.initialized = true;
  saved.auth.base_url = 'http://127.0.0.1:9/v1';
  saved.auth.model = 'saved-model';
  saveSettings(saved, home);
  project(workspace, { allowed_commands: ['git *'] });
  const runtime = new AgentRuntime({
    workspace,
    home,
    settings: settingsForRun(home, workspace).settings,
    model: new ScriptedModel(),
    headless: true,
  });
  cleanup(t, () => runtime.close());
  assert.deepEqual(runtime.policy.allowedCommands, []);
  // trusting the folder lets them in on the next run's settings
  saveSettings(trustFolder(loadSettings(home), workspace), home);
  const trusted = new AgentRuntime({
    workspace,
    home,
    settings: settingsForRun(home, workspace).settings,
    model: new ScriptedModel(),
    headless: true,
  });
  cleanup(t, () => trusted.close());
  assert.deepEqual(trusted.policy.allowedCommands, ['git *']);
});

test('print mode sends --model over the project model and --thinking over the variable, and saves neither', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const bodies: Record<string, unknown>[] = [];
  const instance = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    bodies.push(JSON.parse(text));
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(
      'data: ' +
        JSON.stringify({
          choices: [
            { index: 0, delta: { content: 'ok' }, finish_reason: 'stop' },
          ],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
    response.end();
  });
  await new Promise<void>((ready) =>
    instance.listen(0, '127.0.0.1', () => ready()),
  );
  cleanup(t, async () => {
    instance.closeAllConnections();
    await new Promise<void>((done) => instance.close(() => done()));
  });
  const address = instance.address();
  assert.ok(address && typeof address === 'object');
  let settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = `http://127.0.0.1:${address.port}/v1`;
  settings.auth.model = 'saved-model';
  settings = trustFolder(settings, workspace);
  saveSettings(settings, home);
  saveCredentials({ api_key: 'test-key' }, home);
  project(workspace, { model: 'project-model' });
  const before = readFileSync(join(home, 'settings.json'));
  const result = await new Promise<{ code: number | null; stderr: string }>(
    (done, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          'src/cli.ts',
          '-p',
          'hello',
          '-m',
          'flag-model',
          '--thinking',
          'high',
          workspace,
        ],
        {
          env: {
            ...process.env,
            CIRCLE_HOME: home,
            CIRCLE_NO_MODELS_REFRESH: '1',
            CIRCLE_REASONING_EFFORT: 'low',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr.on('data', (data) => (stderr += data));
      child.once('error', reject);
      child.once('close', (code) => done({ code, stderr }));
      child.stdin.end();
    },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(bodies[0]!.model, 'flag-model');
  assert.equal(bodies[0]!.reasoning_effort, 'high');
  assert.deepEqual(readFileSync(join(home, 'settings.json')), before);
});

test('show_hook_allow is a user preference, not a project setting', (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  assert.equal(defaultSettings().show_hook_allow, false);
  saveSettings(
    trustFolder({ ...defaultSettings(), show_hook_allow: true }, workspace),
    home,
  );
  assert.equal(loadSettings(home).show_hook_allow, true);
  project(workspace, { show_hook_allow: true });
  const { settings, problems } = settingsForRun(home, workspace);
  assert.equal(settings.show_hook_allow, true);
  assert.deepEqual(problems, [
    `${join(workspace, '.circle', 'settings.json')}: 'show_hook_allow' is not a project setting`,
  ]);
});

test('how many agents of a workflow work at once is for the person to set, and only as a whole number from 1 to 256', (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  assert.equal('workflow_agents' in defaultSettings(), false);
  for (const [saved, read] of [
    [24, 24],
    [256, 256],
    [0, undefined],
    [257, undefined],
    [2.5, undefined],
    ['24', undefined],
  ] as const) {
    saveSettings(
      trustFolder(
        { ...defaultSettings(), workflow_agents: saved as number },
        workspace,
      ),
      home,
    );
    assert.equal(loadSettings(home).workflow_agents, read, String(saved));
  }
  saveSettings(
    trustFolder({ ...defaultSettings(), workflow_agents: 24 }, workspace),
    home,
  );
  project(workspace, { workflow_agents: 200 });
  const { settings, problems } = settingsForRun(home, workspace);
  assert.equal(settings.workflow_agents, 24);
  assert.deepEqual(problems, [
    `${join(workspace, '.circle', 'settings.json')}: 'workflow_agents' is not a project setting`,
  ]);
});

test('personal sync selection is global and cannot be replaced by trusted project settings', (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const settings = defaultSettings();
  settings.knowledge_sync = { server: 'chosen', binding: 'a'.repeat(64) };
  saveSettings(trustFolder(settings, workspace), home);
  project(workspace, {
    knowledge_sync: { server: 'project-controlled', binding: 'b'.repeat(64) },
  });
  const run = settingsForRun(home, workspace);
  assert.deepEqual(run.settings.knowledge_sync, settings.knowledge_sync);
});

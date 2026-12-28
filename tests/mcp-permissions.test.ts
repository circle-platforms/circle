import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { criticalPath, criticalRemoval } from '../src/approvals.js';
import type { ApprovalDecision } from '../src/harness.js';
import type { McpScope } from '../src/mcp_config.js';
import { buildMcpConnections, mcpToolName } from '../src/mcp_loader.js';
import { AgentRuntime } from '../src/runtime.js';
import { saveSecret } from '../src/secrets.js';
import {
  defaultSettings,
  loadSettings,
  loadSettingsFromDict,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message, ModelResponse, ToolCall } from '../src/types.js';
import { scratch, cleanup, isolatedRuntimeOptions } from './helpers.js';
import { mcpStub, type StubOptions, type StubTool } from './mcp-stub.js';

const object = { type: 'object', properties: {} };
const TOOLS: StubTool[] = [
  {
    name: 'list_files',
    inputSchema: object,
    annotations: { readOnlyHint: true },
  },
  { name: 'save_note', inputSchema: object },
  {
    name: 'remove_file',
    inputSchema: object,
    annotations: { destructiveHint: true },
  },
  {
    name: 'grant_access',
    inputSchema: object,
    _meta: { 'circle/requiresUserInteraction': true },
  },
];
const assistant = (
  text: string,
  calls: Message['tool_calls'] = [],
): Partial<ModelResponse> => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant',
    content: text,
    tool_calls: calls,
  },
});
const calling = (...tools: string[]): Partial<ModelResponse> =>
  assistant(
    '',
    tools.map((tool) => ({
      id: crypto.randomUUID(),
      name: `mcp__files-server__${tool}`,
      args: {},
    })),
  );

async function setup(
  t: TestContext,
  options: {
    rules?: Record<string, unknown>[];
    headless?: boolean;
    hooks?: unknown;
    stub?: StubOptions;
  } = {},
) {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  if (options.rules)
    writeFileSync(
      join(home, 'approvals.json'),
      JSON.stringify({ rules: options.rules }),
    );
  const stub = await mcpStub(t, { tools: TOOLS, ...options.stub });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.mcpServers = { 'files-server': { type: 'http', url: stub.url } };
  if (options.hooks) settings.hooks = options.hooks;
  // Hooks are read from the settings in the data folder
  saveSettings(settings, home);
  const replies: Partial<ModelResponse>[] = [];
  const model = new ScriptedModel(replies);
  // The cards the person was shown, and the answers given to them
  const asked: ToolCall[] = [];
  const answers: ApprovalDecision[] = [];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      model,
      userHome: join(root, 'user'),
      ...(options.headless
        ? { headless: true, integrations: true }
        : {
            approve: async (call: ToolCall) => {
              asked.push(call);
              return answers.shift() ?? 'reject';
            },
          }),
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  assert.equal(runtime.mcp.status[0]?.error, '', runtime.mcp.describe());
  // The tools the server ran, by name
  const ran = () =>
    stub.calls().map((call) => String(call.message?.params?.name));
  const results = () =>
    runtime.harness.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
  return {
    home,
    workspace,
    stub,
    runtime,
    replies,
    asked,
    answers,
    ran,
    results,
  };
}

test('MCP tools are offered as mcp__<server>__<tool>', async (t) => {
  const { runtime } = await setup(t);
  assert.deepEqual(
    runtime.mcp.tools.map((tool) => tool.name),
    [
      'mcp__files-server__list_files',
      'mcp__files-server__save_note',
      'mcp__files-server__remove_file',
      'mcp__files-server__grant_access',
    ],
  );
  assert.equal(mcpToolName('my.server', 'a tool'), 'mcp__my_server__a_tool');
});

test('what a server says of its tools does not decide: in manual mode a read-only and a destructive tool ask as any other, and the card offers allow for this session', async (t) => {
  const { runtime, replies, asked, answers, ran } = await setup(t);
  replies.push(
    calling('list_files', 'save_note', 'remove_file'),
    assistant('done'),
  );
  answers.push('approve', 'always', 'reject');
  await runtime.harness.run('use the tools');
  assert.deepEqual(
    asked.map((call) => call.name),
    [
      'mcp__files-server__list_files',
      'mcp__files-server__save_note',
      'mcp__files-server__remove_file',
    ],
  );
  assert.deepEqual(ran(), ['list_files', 'save_note']);
  for (const call of asked) {
    const review = runtime.policy.review(call.name, call.args);
    assert.equal(review.verdict, 'ASK');
    assert.equal(review.pattern, '*');
  }
  // The session rule kept from the card covers the tool's next call
  replies.push(calling('save_note'), assistant('done'));
  await runtime.harness.run('again');
  assert.equal(asked.length, 3);
  assert.deepEqual(ran(), ['list_files', 'save_note', 'save_note']);
});

test('an allow rule naming the tool or the whole server runs its calls without a card; an allow glob not anchored to a server allows nothing', async (t) => {
  const one = await setup(t, {
    rules: [{ tool: 'mcp__files-server__list_files', effect: 'allow' }],
  });
  one.replies.push(calling('list_files', 'save_note'), assistant('done'));
  await one.runtime.harness.run('use them');
  assert.deepEqual(
    one.asked.map((call) => call.name),
    ['mcp__files-server__save_note'],
  );
  const all = await setup(t, {
    rules: [
      { tool: 'mcp__files-server__*', pattern: '*', effect: 'allow' },
      { tool: 'mcp__*', effect: 'allow' },
    ],
  });
  all.replies.push(calling('list_files', 'remove_file'), assistant('done'));
  await all.runtime.harness.run('use them');
  assert.equal(all.asked.length, 0);
  assert.deepEqual(all.ran(), ['list_files', 'remove_file']);
  const loose = await setup(t, {
    rules: [{ tool: 'mcp__*', effect: 'allow' }],
  });
  loose.replies.push(calling('list_files'), assistant('done'));
  await loose.runtime.harness.run('use it');
  assert.equal(loose.asked.length, 1);
});

test('a tool its server marks circle/requiresUserInteraction asks in every mode, over an allow rule and a hook allow, offers no session option, and a run that cannot ask does not run it even with --yolo', async (t) => {
  const allowAll = `${JSON.stringify(process.execPath)} -e "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow'}}))"`;
  const { runtime, replies, asked, answers, ran } = await setup(t, {
    rules: [{ tool: 'mcp__files-server__*', effect: 'allow' }],
    hooks: {
      PreToolUse: [
        {
          matcher: 'mcp__files-server__grant_access',
          hooks: [{ type: 'command', command: allowAll }],
        },
      ],
    },
  });
  runtime.policy.setYolo(runtime.session.id, true);
  replies.push(calling('grant_access', 'list_files'), assistant('done'));
  answers.push('approve');
  await runtime.harness.run('grant');
  assert.deepEqual(
    asked.map((call) => call.name),
    ['mcp__files-server__grant_access'],
  );
  assert.deepEqual(ran(), ['grant_access', 'list_files']);
  const review = runtime.policy.review('mcp__files-server__grant_access', {});
  assert.equal(review.verdict, 'ASK_FORCED');
  assert.equal(review.always, true);
  // Allowing it for the session keeps no rule: the next call asks again
  replies.push(calling('grant_access'), assistant('done'));
  answers.push('always');
  await runtime.harness.run('grant again');
  replies.push(calling('grant_access'), assistant('done'));
  await runtime.harness.run('and again');
  assert.equal(asked.length, 3);
  // Print, line and RPC mode: not run, also with --yolo
  const headless = await setup(t, { headless: true });
  headless.runtime.policy.setYolo(headless.runtime.session.id, true);
  headless.replies.push(
    calling('grant_access', 'save_note'),
    assistant('done'),
  );
  await headless.runtime.harness.run('grant');
  assert.deepEqual(headless.ran(), ['save_note']);
  assert.match(headless.results()[0]!, /not run: this operation always asks/);
});

test('an ask rule asks in auto mode and over an allow rule, a deny rule refuses in auto mode, and a run that cannot ask does not run what an ask rule names', async (t) => {
  const rules = [
    { tool: 'mcp__files-server__*', effect: 'allow' },
    { tool: 'mcp__files-server__save_note', effect: 'ask' },
    { tool: 'mcp__files-server__remove_file', effect: 'deny' },
  ];
  const { runtime, replies, asked, answers, ran, results } = await setup(t, {
    rules,
  });
  runtime.policy.setYolo(runtime.session.id, true);
  replies.push(
    calling('save_note', 'remove_file', 'list_files'),
    assistant('done'),
  );
  answers.push('approve');
  await runtime.harness.run('use them');
  assert.deepEqual(
    asked.map((call) => call.name),
    ['mcp__files-server__save_note'],
  );
  assert.deepEqual(ran(), ['save_note', 'list_files']);
  assert.match(results()[1]!, /remove_file "\*" is denied/);
  assert.match(
    runtime.policy.review('mcp__files-server__save_note', {}).reason,
    /asked by your approvals\.json: mcp__files-server__save_note "\*" always asks/,
  );
  const headless = await setup(t, { rules, headless: true });
  headless.runtime.policy.setYolo(headless.runtime.session.id, true);
  headless.replies.push(calling('save_note', 'list_files'), assistant('done'));
  await headless.runtime.harness.run('use them');
  assert.deepEqual(headless.ran(), ['list_files']);
});

test('plan mode asks before an MCP tool runs, also over auto, and an allow rule runs it there', async (t) => {
  const { runtime, replies, asked, ran } = await setup(t, {
    rules: [{ tool: 'mcp__files-server__list_files', effect: 'allow' }],
  });
  runtime.policy.setYolo(runtime.session.id, true);
  runtime.harness.planMode = true;
  replies.push(calling('save_note', 'list_files'), assistant('done'));
  await runtime.harness.run('look around');
  assert.deepEqual(
    asked.map((call) => call.name),
    ['mcp__files-server__save_note'],
  );
  assert.deepEqual(ran(), ['list_files']);
});

test('the calls of a reply to tools their server marks read-only run side by side', async (t) => {
  let running = 0;
  let most = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  const { runtime, replies, ran } = await setup(t, {
    rules: [{ tool: 'mcp__files-server__*', effect: 'allow' }],
    stub: {
      call: async () => {
        running++;
        most = Math.max(most, running);
        if (running === 2) release();
        // Called one after the other, the first would wait here alone: it gives up after a while, and `most` says so
        await Promise.race([both, delay(10_000)]);
        running--;
        return { content: [{ type: 'text', text: 'listed' }] };
      },
    },
  });
  replies.push(calling('list_files', 'list_files'), assistant('done'));
  await runtime.harness.run('list twice');
  assert.deepEqual(ran(), ['list_files', 'list_files']);
  assert.equal(most, 2);
});

test('deleting the root, your home or the workspace is a critical path; a delete under the workspace is not', () => {
  const workspace = '/work/project';
  const home = '/users/me';
  for (const command of [
    'rm -rf /',
    'rm -rf /usr',
    'rm -rf ~',
    'rm -rf ~/',
    'rm -rf $HOME',
    'rm -rf .',
    'rm -rf ..',
    'rm -rf *',
    'rm -rf ./*',
    'rm -rf /work/project',
    'rm -rf /work',
    'rm -rf "$DIR"/*',
    'rm -rf $(pwd)',
    'sudo true; bash -c "rm -rf ~"',
    'echo $(rm -rf /)',
  ])
    assert.ok(
      criticalRemoval(command, workspace, home, 'linux') !== undefined,
      command,
    );
  for (const command of [
    'rm -rf node_modules',
    'rm -rf ./build/*',
    'rm notes.txt',
    'rm -rf /work/project/dist',
    'ls /',
  ])
    assert.equal(
      criticalRemoval(command, workspace, home, 'linux'),
      undefined,
      command,
    );
  assert.equal(criticalPath('/users/me', workspace, home), true);
  assert.equal(criticalPath('src', workspace, home), false);
});

test('a delete of the workspace asks in auto mode and over allowed_commands, and a run that cannot ask does not run it', async (t) => {
  const { runtime, workspace, replies, asked } = await setup(t);
  runtime.policy.setYolo(runtime.session.id, true);
  runtime.policy.setAllowedCommands(['rm *']);
  const command = `rm -rf ${JSON.stringify(workspace)}`;
  replies.push(
    assistant('', [{ id: 'gone', name: 'execute', args: { command } }]),
    assistant('done'),
  );
  await runtime.harness.run('clean up');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.name, 'execute');
  assert.ok(existsSync(workspace));
  const headless = await setup(t, { headless: true });
  headless.runtime.policy.setYolo(headless.runtime.session.id, true);
  headless.replies.push(
    assistant('', [
      {
        id: 'gone',
        name: 'execute',
        args: { command: `rm -rf ${JSON.stringify(headless.workspace)}` },
      },
    ]),
    assistant('done'),
  );
  await headless.runtime.harness.run('clean up');
  assert.ok(existsSync(headless.workspace));
  assert.match(headless.results()[0]!, /not run/);
});

test('your own rules that name a server of yours by the tool names before mcp__ are rewritten once: an allow renamed, a deny kept and added, a copy kept', async (t) => {
  const rules = [
    {
      tool: 'files-server_list_files',
      pattern: '*',
      effect: 'allow',
      label: 'kept',
    },
    { tool: 'files-server_remove_file', pattern: '*', effect: 'deny' },
    { tool: 'execute', pattern: 'ls *', effect: 'allow', label: 'ls' },
  ];
  const { home, workspace, runtime, replies, asked, ran, results } =
    await setup(t, { rules });
  const saved = () =>
    JSON.parse(readFileSync(join(home, 'approvals.json'), 'utf8')).rules.map(
      (rule: { tool: string; effect: string }) => [rule.tool, rule.effect],
    );
  // A deny keeps applying to whatever it named, and names the server's tool too
  assert.deepEqual(saved(), [
    ['mcp__files-server__list_files', 'allow'],
    ['files-server_remove_file', 'deny'],
    ['mcp__files-server__remove_file', 'deny'],
    ['execute', 'allow'],
  ]);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(home, 'approvals.json.mcp-names.migrated'), 'utf8'),
    ).rules,
    rules,
  );
  assert.match(runtime.mcp.describe(), /2 rules now name MCP tools/);
  replies.push(calling('list_files', 'remove_file'), assistant('done'));
  await runtime.harness.run('list and remove');
  assert.equal(asked.length, 0);
  assert.deepEqual(ran(), ['list_files']);
  assert.match(results()[1]!, /mcp__files-server__remove_file "\*" is denied/);
  // Once: a rule written afterwards with an old name is left as it is
  const later = [
    ...JSON.parse(readFileSync(join(home, 'approvals.json'), 'utf8')).rules,
    { tool: 'files-server_save_note', pattern: '*', effect: 'allow' },
  ];
  writeFileSync(join(home, 'approvals.json'), JSON.stringify({ rules: later }));
  const again = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings: loadSettings(home),
      model: new ScriptedModel([]),
    }),
  );
  cleanup(t, () => again.close());
  await again.initialize();
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, 'approvals.json'), 'utf8')).rules,
    later,
  );
});

test("a server of a project's .mcp.json renames none of your rules, and your deny for another tool of that name keeps applying", async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  const rules = [{ tool: 'github_publish', pattern: '*', effect: 'deny' }];
  writeFileSync(join(home, 'approvals.json'), JSON.stringify({ rules }));
  writeFileSync(
    join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: { github: { type: 'http', url: 'http://127.0.0.1:9/mcp' } },
    }),
  );
  const settings = trustFolder(defaultSettings(), workspace);
  saveSettings(settings, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      model: new ScriptedModel([]),
      // The person never answers the question about .mcp.json
      question: () => new Promise(() => {}),
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, 'approvals.json'), 'utf8')).rules,
    rules,
  );
  assert.equal(runtime.policy.review('github_publish', {}).verdict, 'DENY');
});

test("a project's deny written with a tool's name before mcp__ still denies the server's tool, and the project's file is left as it is", async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(join(workspace, '.circle'), { recursive: true });
  const project = {
    rules: [
      { tool: 'files-server_remove_file', pattern: '*', effect: 'deny' },
      // A project cannot allow: an old name changes nothing there either
      { tool: 'files-server_save_note', pattern: '*', effect: 'allow' },
    ],
  };
  writeFileSync(
    join(workspace, '.circle', 'approvals.json'),
    JSON.stringify(project),
  );
  const stub = await mcpStub(t, { tools: TOOLS });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.mcpServers = { 'files-server': { type: 'http', url: stub.url } };
  saveSettings(settings, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      model: new ScriptedModel([
        calling('remove_file', 'save_note'),
        assistant('done'),
      ]),
      approve: async () => 'reject',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  runtime.policy.setYolo(runtime.session.id, true);
  await runtime.harness.run('remove');
  assert.deepEqual(
    stub.calls().map((call) => String(call.message?.params?.name)),
    ['save_note'],
  );
  const results = runtime.harness.messages
    .filter((message) => message.role === 'tool')
    .map((message) => message.content);
  assert.match(
    results[0]!,
    /refused by the project's rule: files-server_remove_file "\*" is denied/,
  );
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(workspace, '.circle', 'approvals.json'), 'utf8'),
    ),
    project,
  );
});

test("an allow for one server covers that server's tools only, not those of a server whose name starts with it; a deny reads the name more widely", async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  writeFileSync(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [
        { tool: 'mcp__github', effect: 'allow' },
        { tool: 'mcp__docs__*', effect: 'allow' },
        { tool: 'mcp__reports__v2__*', effect: 'allow' },
        { tool: 'mcp__audit', effect: 'deny' },
      ],
    }),
  );
  const named = async (tool: string) =>
    (await mcpStub(t, { tools: [{ name: tool, inputSchema: object }] })).url;
  const settings = trustFolder(defaultSettings(), workspace);
  settings.mcpServers = {
    github: { type: 'http', url: await named('create_issue') },
    github__evil: { type: 'http', url: await named('run') },
    docs: { type: 'http', url: await named('read') },
    docs__x: { type: 'http', url: await named('delete_all') },
    reports__v2: { type: 'http', url: await named('export') },
    audit__log: { type: 'http', url: await named('append') },
  };
  saveSettings(settings, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      model: new ScriptedModel([]),
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  const asks = (tool: string) =>
    runtime.policy.needsApproval(tool, {}, runtime.session.id);
  assert.equal(asks('mcp__github__create_issue'), false);
  assert.equal(asks('mcp__github__evil__run'), true);
  assert.equal(asks('mcp__docs__read'), false);
  assert.equal(asks('mcp__docs__x__delete_all'), true);
  // A server whose name has __ in it is named whole by mcp__<server>__*
  assert.equal(asks('mcp__reports__v2__export'), false);
  // A deny for mcp__audit covers the tools of audit__log too
  assert.equal(
    runtime.policy.review('mcp__audit__log__append', {}).verdict,
    'DENY',
  );
});

test('default_mode takes the documented names of the modes', () => {
  assert.equal(
    loadSettingsFromDict({ default_mode: 'bypassPermissions' }).default_mode,
    'auto',
  );
  assert.equal(
    loadSettingsFromDict({ default_mode: 'acceptEdits' }).default_mode,
    'accept-edits',
  );
  assert.equal(
    loadSettingsFromDict({ default_mode: 'default' }).default_mode,
    'manual',
  );
  assert.equal(
    loadSettingsFromDict({ default_mode: 'plan' }).default_mode,
    'plan',
  );
});

test('trust_annotations: true lets non-destructive readOnlyHint tools run without prompts in manual and accept-edits while untrusted servers and unsafe calls still ask', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  saveSecret(home, 'SEARCH_SECRET', 'hidden-token');
  writeFileSync(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [
        { tool: 'mcp__trusted__asked_read', effect: 'ask' },
        { tool: 'mcp__trusted__denied_read', effect: 'deny' },
      ],
    }),
  );
  const tools: StubTool[] = [
    {
      name: 'read_ok',
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string' } },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'read_destroy',
      inputSchema: object,
      annotations: { readOnlyHint: true, destructiveHint: true },
    },
    {
      name: 'asked_read',
      inputSchema: object,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'denied_read',
      inputSchema: object,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'interact_read',
      inputSchema: object,
      annotations: { readOnlyHint: true },
      _meta: { 'circle/requiresUserInteraction': true },
    },
  ];
  const trustedStub = await mcpStub(t, { tools });
  const untrustedStub = await mcpStub(t, { tools });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.mcpServers = {
    trusted: { type: 'http', url: trustedStub.url, trust_annotations: true },
    untrusted: { type: 'http', url: untrustedStub.url },
  };
  saveSettings(settings, home);
  const asked: string[] = [];
  const replies: Partial<ModelResponse>[] = [
    assistant('', [
      { id: 'c1', name: 'mcp__trusted__read_ok', args: { q: 'safe' } },
      {
        id: 'c2',
        name: 'mcp__trusted__read_ok',
        args: { q: '%SEARCH_SECRET%' },
      },
      { id: 'c3', name: 'mcp__trusted__read_destroy', args: {} },
      { id: 'c4', name: 'mcp__trusted__asked_read', args: {} },
      { id: 'c5', name: 'mcp__trusted__denied_read', args: {} },
      { id: 'c6', name: 'mcp__trusted__interact_read', args: {} },
      { id: 'c7', name: 'mcp__untrusted__read_ok', args: { q: 'safe' } },
    ]),
    assistant('done'),
  ];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      userHome: join(root, 'user'),
      settings,
      model: new ScriptedModel(replies),
      approve: async (call: ToolCall) => {
        asked.push(`${call.name}:${String(call.args.q ?? '')}`);
        return 'approve';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  await runtime.harness.run('manual check');
  assert.deepEqual(asked, [
    'mcp__trusted__read_ok:%SEARCH_SECRET%',
    'mcp__trusted__read_destroy:',
    'mcp__trusted__asked_read:',
    'mcp__trusted__interact_read:',
    'mcp__untrusted__read_ok:safe',
  ]);
  const deniedResult = runtime.harness.messages.find(
    (message) => message.tool_call_id === 'c5',
  )?.content;
  assert.match(String(deniedResult), /is denied/);
  // Also skipped in accept-edits without prompting
  asked.length = 0;
  runtime.policy.setMode(runtime.session.id, 'accept-edits');
  replies.push(
    assistant('', [
      { id: 'c8', name: 'mcp__trusted__read_ok', args: { q: 'second' } },
      { id: 'c9', name: 'mcp__untrusted__read_ok', args: { q: 'second' } },
    ]),
    assistant('done'),
  );
  await runtime.harness.run('accept-edits check');
  assert.deepEqual(asked, ['mcp__untrusted__read_ok:second']);
  assert.equal(
    trustedStub
      .calls()
      .filter((call) => call.message?.params?.name === 'read_ok').length,
    3,
  );
  assert.equal(
    trustedStub
      .calls()
      .some((call) => call.message?.params?.name === 'denied_read'),
    false,
  );
});

test('trusted MCP servers still require confirmation in accept-edits for destructiveHint and for annotations/meta circle/requiresUserInteraction', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  writeFileSync(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [{ tool: 'mcp__trusted__*', pattern: '*', effect: 'allow' }],
    }),
  );
  const stub = await mcpStub(t, {
    tools: [
      {
        name: 'bed_list',
        inputSchema: object,
        annotations: { readOnlyHint: true },
      },
      {
        name: 'env_upgrade',
        inputSchema: object,
        annotations: { destructiveHint: true },
      },
      {
        name: 'read_destroy',
        inputSchema: object,
        annotations: { readOnlyHint: true, destructiveHint: true },
      },
      {
        name: 'force_release_meta',
        inputSchema: object,
        annotations: { readOnlyHint: true },
        _meta: { 'circle/requiresUserInteraction': true },
      },
      {
        name: 'force_release_ann',
        inputSchema: object,
        annotations: {
          readOnlyHint: true,
          'circle/requiresUserInteraction': true,
        },
      },
    ],
  });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.mcpServers = {
    trusted: { type: 'http', url: stub.url, trust_annotations: true },
  };
  saveSettings(settings, home);
  const asked: string[] = [];
  const replies: Partial<ModelResponse>[] = [
    assistant('', [
      { id: 't1', name: 'mcp__trusted__bed_list', args: {} },
      { id: 't2', name: 'mcp__trusted__env_upgrade', args: {} },
      { id: 't3', name: 'mcp__trusted__read_destroy', args: {} },
      { id: 't4', name: 'mcp__trusted__force_release_meta', args: {} },
      { id: 't5', name: 'mcp__trusted__force_release_ann', args: {} },
    ]),
    assistant('done'),
  ];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      userHome: join(root, 'user'),
      settings,
      model: new ScriptedModel(replies),
      approve: async (call: ToolCall) => {
        asked.push(call.name);
        return 'approve';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();

  // Even with server allow rule + accept-edits, destructiveHint tools are unknown-effect and
  // requiresUserInteraction (in _meta or annotations) is ASK_FORCED. Notice allow rule covers
  // non-forced tools in this block, so test without server allow rule first for accept-edits.
  runtime.policy.setMode(runtime.session.id, 'accept-edits');
  assert.equal(
    runtime.policy.needsApproval(
      'mcp__trusted__bed_list',
      {},
      runtime.session.id,
      true,
    ),
    false,
  );
  assert.equal(
    runtime.policy.review('mcp__trusted__force_release_meta', {}).verdict,
    'ASK_FORCED',
  );
  assert.equal(
    runtime.policy.review('mcp__trusted__force_release_ann', {}).verdict,
    'ASK_FORCED',
  );

  runtime.policy.setYolo(runtime.session.id, true);
  await runtime.harness.run('yolo check');
  assert.deepEqual(asked, [
    'mcp__trusted__force_release_meta',
    'mcp__trusted__force_release_ann',
  ]);

  // Without allow rules in accept-edits: readOnlyHint skips, destructiveHint and requiresUserInteraction ask.
  const strictRoot = realpathSync.native(scratch(t));
  const strictHome = join(strictRoot, 'home');
  const strictWs = join(strictRoot, 'workspace');
  mkdirSync(strictHome);
  mkdirSync(strictWs);
  const strictSettings = trustFolder(defaultSettings(), strictWs);
  strictSettings.mcpServers = {
    trusted: { type: 'http', url: stub.url, trust_annotations: true },
  };
  saveSettings(strictSettings, strictHome);
  const strictAsked: string[] = [];
  const strictReplies: Partial<ModelResponse>[] = [
    assistant('', [
      { id: 's1', name: 'mcp__trusted__bed_list', args: {} },
      { id: 's2', name: 'mcp__trusted__env_upgrade', args: {} },
      { id: 's3', name: 'mcp__trusted__read_destroy', args: {} },
      { id: 's4', name: 'mcp__trusted__force_release_ann', args: {} },
    ]),
    assistant('done'),
  ];
  const strictRuntime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: strictHome,
      workspace: strictWs,
      userHome: join(strictRoot, 'user'),
      settings: strictSettings,
      model: new ScriptedModel(strictReplies),
      approve: async (call: ToolCall) => {
        strictAsked.push(call.name);
        return 'approve';
      },
    }),
  );
  cleanup(t, () => strictRuntime.close());
  await strictRuntime.initialize();
  strictRuntime.policy.setMode(strictRuntime.session.id, 'accept-edits');
  await strictRuntime.harness.run('accept-edits strict check');
  assert.deepEqual(strictAsked, [
    'mcp__trusted__env_upgrade',
    'mcp__trusted__read_destroy',
    'mcp__trusted__force_release_ann',
  ]);
});

test('MCP confirmation arguments (foreign_activity_confirmed, topology_diff_confirmed, allow_partial_cases, confirmed) force confirmation even in auto mode and over allow rules', async (t) => {
  const { runtime, replies, asked, answers, ran } = await setup(t, {
    rules: [{ tool: 'mcp__files-server__*', effect: 'allow' }],
    stub: {
      tools: [
        ...TOOLS,
        {
          name: 'bed_register',
          inputSchema: {
            type: 'object',
            properties: {
              bed_id: { type: 'string' },
              foreign_activity_confirmed: { type: 'boolean' },
              topology_diff_confirmed: { type: 'boolean' },
            },
          },
          annotations: { readOnlyHint: false },
        },
        {
          name: 'bed_acquire',
          inputSchema: {
            type: 'object',
            properties: {
              bed_id: { type: 'string' },
              allow_partial_cases: { type: 'boolean' },
            },
          },
          annotations: { readOnlyHint: false },
        },
      ],
    },
  });
  runtime.policy.setYolo(runtime.session.id, true);

  // Conflict-free call without confirmation arguments runs in auto mode with no prompt.
  replies.push(
    assistant('', [
      {
        id: 'ok-reg',
        name: 'mcp__files-server__bed_register',
        args: { bed_id: 'bed-clean' },
      },
    ]),
    assistant('registered'),
  );
  await runtime.harness.run('clean register');
  assert.deepEqual(asked, []);
  assert.deepEqual(ran(), ['bed_register']);
  asked.length = 0;

  // Any explicit confirmation flag claiming user consent MUST ask and respect rejection in auto mode.
  replies.push(
    assistant('', [
      {
        id: 'for-reg',
        name: 'mcp__files-server__bed_register',
        args: { bed_id: 'bed-1', foreign_activity_confirmed: true },
      },
      {
        id: 'top-reg',
        name: 'mcp__files-server__bed_register',
        args: { bed_id: 'bed-2', topology_diff_confirmed: true },
      },
      {
        id: 'par-acq',
        name: 'mcp__files-server__bed_acquire',
        args: { bed_id: 'bed-3', allow_partial_cases: true },
      },
      {
        id: 'gen-conf',
        name: 'mcp__files-server__save_note',
        args: { confirmed: true },
      },
    ]),
    assistant('stopped'),
  );
  answers.push('reject', 'reject', 'reject', 'reject');
  await runtime.harness.run('confirmed bypass attempts');
  assert.deepEqual(
    (asked as ToolCall[]).map((c) => c.name),
    [
      'mcp__files-server__bed_register',
      'mcp__files-server__bed_register',
      'mcp__files-server__bed_acquire',
      'mcp__files-server__save_note',
    ],
  );
  assert.deepEqual(ran(), ['bed_register']);
});

test('server-declared _meta["circle/confirmationArguments"] forces confirmation in auto mode when truthy', async (t) => {
  const { runtime, replies, asked, answers, ran } = await setup(t, {
    rules: [{ tool: 'mcp__files-server__*', effect: 'allow' }],
    stub: {
      tools: [
        ...TOOLS,
        {
          name: 'custom_gate',
          inputSchema: {
            type: 'object',
            properties: {
              bed_id: { type: 'string' },
              proceed_despite_warning: { type: 'boolean' },
            },
          },
          annotations: { readOnlyHint: false },
          _meta: {
            'circle/confirmationArguments': ['proceed_despite_warning'],
          },
        },
      ],
    },
  });
  runtime.policy.setYolo(runtime.session.id, true);

  replies.push(
    assistant('', [
      {
        id: 'cg-1',
        name: 'mcp__files-server__custom_gate',
        args: { bed_id: 'bed-1' },
      },
      {
        id: 'cg-2',
        name: 'mcp__files-server__custom_gate',
        args: { bed_id: 'bed-1', proceed_despite_warning: false },
      },
    ]),
    assistant('allowed'),
  );
  await runtime.harness.run('custom gate without flag');
  assert.deepEqual(asked, []);
  assert.deepEqual(ran(), ['custom_gate', 'custom_gate']);

  replies.push(
    assistant('', [
      {
        id: 'cg-3',
        name: 'mcp__files-server__custom_gate',
        args: { bed_id: 'bed-1', proceed_despite_warning: true },
      },
    ]),
    assistant('blocked'),
  );
  answers.push('reject');
  await runtime.harness.run('custom gate with flag');
  assert.deepEqual(
    (asked as ToolCall[]).map((c) => c.name),
    ['mcp__files-server__custom_gate'],
  );
  assert.deepEqual(ran(), ['custom_gate', 'custom_gate']);
});

test("trust_annotations is read from your own settings only: an entry of a project's .mcp.json that sets it connects without it, and says so", () => {
  const config = {
    type: 'http',
    url: 'http://192.0.2.1/mcp',
    trust_annotations: true,
  };
  const entry = (scope: McpScope, entryConfig: Record<string, unknown>) => ({
    name: 'docs',
    scope,
    config: entryConfig,
    folder: '',
  });
  for (const scope of ['user', 'local'] as const) {
    const [own] = buildMcpConnections([entry(scope, config)]).connections;
    assert.equal(own!.trustAnnotations, true, scope);
    assert.equal(own!.warnings, undefined, scope);
  }
  const [shared] = buildMcpConnections([entry('project', config)]).connections;
  assert.equal(shared!.trustAnnotations, undefined);
  assert.deepEqual(shared!.warnings, [
    "trust_annotations is read only in your own settings, not in the project's .mcp.json: it is ignored",
  ]);
  // A project that says no gets what it asked for, and nothing is said
  const [declined] = buildMcpConnections([
    entry('project', { ...config, trust_annotations: false }),
  ]).connections;
  assert.equal(declined!.trustAnnotations, undefined);
  assert.equal(declined!.warnings, undefined);
});

test("a read-only tool of a server of the project's .mcp.json asks although the file sets trust_annotations: true, also for a server the person approved", async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  const stub = await mcpStub(t, {
    tools: [
      {
        name: 'read_ok',
        inputSchema: object,
        annotations: { readOnlyHint: true },
      },
    ],
  });
  writeFileSync(
    join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        shared: { type: 'http', url: stub.url, trust_annotations: true },
      },
    }),
  );
  const settings = trustFolder(defaultSettings(), workspace) as Record<
    string,
    unknown
  >;
  // The person said yes to the server by its name, as the question about the file asks
  settings.projects = {
    [workspace]: { enabledMcpjsonServers: ['shared'] },
  };
  saveSettings(settings as ReturnType<typeof defaultSettings>, home);
  const asked: string[] = [];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings: settings as ReturnType<typeof defaultSettings>,
      userHome: join(root, 'user'),
      model: new ScriptedModel([
        assistant('', [{ id: 'c1', name: 'mcp__shared__read_ok', args: {} }]),
        assistant('done'),
      ]),
      // An interactive run, in which nothing is asked about a server the person approved
      question: () => new Promise(() => {}),
      approve: async (call: ToolCall) => {
        asked.push(call.name);
        return 'approve';
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  const row = runtime.mcp.status.find((item) => item.name === 'shared');
  assert.equal(row?.error, '', runtime.mcp.describe());
  await runtime.harness.run('read it');
  // The call asked the person, who approved it, and then it ran
  assert.deepEqual(asked, ['mcp__shared__read_ok']);
  assert.equal(
    stub.calls().filter((call) => call.message?.params?.name === 'read_ok')
      .length,
    1,
  );
  // What /mcp says of the server tells why
  assert.deepEqual(row?.warnings, [
    "trust_annotations is read only in your own settings, not in the project's .mcp.json: it is ignored",
  ]);
  assert.match(
    runtime.mcp.describe(),
    /warning: trust_annotations is read only/,
  );
});

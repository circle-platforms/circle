// A call that would put a saved secret into anything but a device console, in the runtime of the bot host that holds a member's
// passwords (AgentRuntime.askBeforeSecrets): it always asks a person, in every approval mode and each time, the card names the
// secret and never its value, and no rule, setting or earlier answer answers for it. In a person's own Circle, which does not set
// the option, a secret goes in wherever a tool names one, as it always did. Fake tools record what they were given.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ApprovalDecision } from '../src/harness.js';
import { packTool, type PackToolDeclaration } from '../src/pack_tools.js';
import { AgentRuntime } from '../src/runtime.js';
import { secretsNamedIn } from '../src/secrets.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type Tool,
  type ToolCall,
} from '../src/types.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';
import { mcpStub } from './mcp-stub.js';

const VALUE = 'jump-host-value-the-model-must-not-see';
const calls = (id: string, ...tools: [string, Record<string, unknown>][]) => ({
  message: {
    id,
    role: 'assistant' as const,
    content: '',
    tool_calls: tools.map(([name, args], index) => ({
      id: id + '-' + index,
      name,
      args,
    })),
  },
  usage: emptyUsage(),
});
const says = (text: string) => ({
  message: { id: randomUUID(), role: 'assistant' as const, content: text },
  usage: emptyUsage(),
});

interface Ran {
  tool: string;
  text: string;
}

/** The fake tools: each records the text it was given, with the values put in, and answers that it ran. */
function tools(ran: Ran[]): Record<string, Tool> {
  const parameters = {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  };
  const make = (name: string, extra: Partial<Tool> = {}): Tool => ({
    name,
    description: 'synthetic ' + name,
    effect: 'read',
    parameters,
    run: async (args) => {
      ran.push({ tool: name, text: String(args.text) });
      return 'ran ' + name;
    },
    ...extra,
  });
  return {
    sink: make('sink'),
    writer: make('writer', { effect: 'write' }),
    quiet: make('quiet', { approval: false }),
    // Expands secrets itself, as skill_run and a pack's tool do: the harness is told which a call takes
    self: make('self', {
      variables: false,
      secretsUsed: (args, known) => secretsNamedIn(args.text, known),
    }),
    // Types into a device console: the one place a saved secret goes in without a question of its own
    console: make('console', { effect: 'write', deviceConsole: true }),
    // The same, and it says which argument it types: a secret named in another one goes elsewhere (the host it connects to)
    typing: make('typing', {
      effect: 'write',
      deviceConsole: true,
      consoleInput: ['text'],
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' }, host: { type: 'string' } },
        required: ['text'],
      },
    }),
  };
}

function scene(
  t: Parameters<typeof scratch>[0],
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  options: {
    mode?: 'auto' | 'manual';
    ask?: boolean;
    answers?: ApprovalDecision[];
    allowedCommands?: string[];
    extra?: (ran: Ran[]) => Tool[];
  } = {},
) {
  const root = scratch(t, 'secret-use-');
  const ran: Ran[] = [];
  const cards: ToolCall[] = [];
  const answers = [...(options.answers ?? [])];
  const settings = trustFolder(defaultSettings(), root);
  if (options.allowedCommands)
    settings.allowed_commands = options.allowedCommands;
  const model = new ScriptedModel(replies);
  const fake = tools(ran);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      secrets: () => ({ JUMP_PW: VALUE, OTHER_PW: 'another-value-of-his' }),
      ...(options.ask === false ? {} : { askBeforeSecrets: true }),
      extraTools: [...Object.values(fake), ...(options.extra?.(ran) ?? [])],
      approve: async (call) => {
        cards.push(structuredClone(call));
        return answers.shift() ?? 'approve';
      },
    }),
  );
  runtime.setMode(options.mode ?? 'auto');
  cleanup(t, () => runtime.close());
  return { runtime, ran, cards, model, root };
}

const results = (model: ScriptedModel): string =>
  model.requests
    .flatMap((request) => request.messages)
    .filter((message) => message.role === 'tool')
    .map((message) => String(message.content))
    .join('\n');

for (const mode of ['auto', 'manual'] as const)
  test(`in ${mode} mode a call that would put a saved secret in asks him, however the secret is named, and the card says which and never gives the value`, async (t) => {
    const forms = ['%JUMP_PW%', '${JUMP_PW}', '${secret:JUMP_PW}'];
    const s = scene(
      t,
      [
        ...forms.map((form, index) =>
          calls('c' + index, ['sink', { text: 'login ' + form }]),
        ),
        calls('plain', ['sink', { text: 'no secret in this one' }]),
        says('done'),
      ],
      { mode },
    );
    await s.runtime.harness.run('log in');
    // Each of the three asked, and what the tool was handed after he said yes has the value
    assert.deepEqual(
      s.cards.map((card) => [card.name, card.args.text, card.secrets_used]),
      forms.map((form) => ['sink', 'login ' + form, ['JUMP_PW']]),
    );
    assert.deepEqual(
      s.ran.map((row) => row.text),
      [...forms.map(() => 'login ' + VALUE), 'no secret in this one'],
    );
    // What he was shown and what the model read name the secret and never have its value
    assert.equal(JSON.stringify(s.cards).includes(VALUE), false);
    assert.equal(JSON.stringify(s.model.requests).includes(VALUE), false);
  });

test('a call that names no secret asks as it always did: a read does not, in either mode, and the card of a change does not name any', async (t) => {
  const s = scene(
    t,
    [
      calls('a', ['sink', { text: 'read this' }]),
      calls('b', ['writer', { text: 'change that' }]),
      says('done'),
    ],
    { mode: 'manual' },
  );
  await s.runtime.harness.run('go');
  assert.deepEqual(
    s.cards.map((card) => [card.name, card.secrets_used]),
    [['writer', undefined]],
  );
});

test('what he refuses keeps the value from going anywhere', async (t) => {
  const s = scene(
    t,
    [calls('a', ['sink', { text: 'login %JUMP_PW%' }]), says('done')],
    { answers: ['reject'] },
  );
  await s.runtime.harness.run('log in');
  assert.deepEqual(s.ran, []);
  assert.match(results(s.model), /rejected this tool call/);
});

test('it asks every time: what he answers for the rest of the conversation is this once, keeps no rule, and the next call that puts a secret in asks again', async (t) => {
  const s = scene(
    t,
    [
      calls('a', ['writer', { text: 'login %JUMP_PW%' }]),
      calls('b', ['writer', { text: 'login %JUMP_PW%' }]),
      // A call of the same tool that names no secret asks as a change does in manual mode: no rule was made by the answer above
      calls('c', ['writer', { text: 'login' }]),
      says('done'),
    ],
    { mode: 'manual', answers: ['always', 'prefix', 'reject'] },
  );
  await s.runtime.harness.run('log in');
  assert.deepEqual(
    s.cards.map((card) => card.secrets_used),
    [['JUMP_PW'], ['JUMP_PW'], undefined],
    'all three asked',
  );
  assert.deepEqual(
    s.ran.map((row) => row.text),
    ['login ' + VALUE, 'login ' + VALUE],
  );
});

test('no rule, setting or kind of tool answers for it: the commands his settings allow, and a tool that asks nothing, are asked about when they put a secret in', async (t) => {
  const s = scene(
    t,
    [
      calls('a', ['execute', { command: 'printf %s %JUMP_PW%' }]),
      calls('b', ['quiet', { text: 'login %JUMP_PW%' }]),
      says('done'),
    ],
    { allowedCommands: ['printf *'], answers: ['reject', 'reject'] },
  );
  await s.runtime.harness.run('go');
  assert.deepEqual(
    s.cards.map((card) => [card.name, card.secrets_used]),
    [
      ['execute', ['JUMP_PW']],
      ['quiet', ['JUMP_PW']],
    ],
  );
  assert.deepEqual(s.ran, []);
  // The command is shown with the name of the secret, as the model wrote it
  assert.equal(s.cards[0]!.args.command, 'printf %s %JUMP_PW%');
});

test('a tool that expands secrets itself, the skill script of a pack and the environment a pack tool declares are asked about too', async (t) => {
  const declaration: PackToolDeclaration = {
    name: 'probe',
    description: 'a pack tool with a secret in its declared environment',
    script: 'tools/probe.mjs',
    input_schema: { type: 'object', properties: {} },
    args: [],
    env: { DEVICE_PASSWORD: '%JUMP_PW%', PLAIN: 'no secret' },
  };
  const s = scene(
    t,
    [
      calls('self', [
        'self',
        { text: 'login %JUMP_PW% and ${secret:OTHER_PW}' },
      ]),
      calls('args', [
        'skill_run',
        {
          pack: 'nopack',
          script: 'tools/a.mjs',
          args: ['--password', '%JUMP_PW%'],
        },
      ]),
      calls('stdin', [
        'skill_run',
        { pack: 'nopack', script: 'tools/a.mjs', stdin: 'password=${JUMP_PW}' },
      ]),
      calls('pack', ['nopack_probe', {}]),
      calls('free', [
        'skill_run',
        { pack: 'nopack', script: 'tools/a.mjs', args: ['--version'] },
      ]),
      says('done'),
    ],
    {
      answers: ['reject', 'reject', 'reject', 'reject'],
      extra: () => [
        packTool({
          root: '/nowhere',
          pack: 'nopack',
          declaration,
          variables: () => ({}),
          secrets: () => ({ JUMP_PW: VALUE }),
          workspace: '/nowhere',
        }),
      ],
    },
  );
  await s.runtime.harness.run('go');
  assert.deepEqual(
    s.cards.map((card) => [card.name, card.secrets_used]),
    [
      ['self', ['JUMP_PW', 'OTHER_PW']],
      ['skill_run', ['JUMP_PW']],
      ['skill_run', ['JUMP_PW']],
      ['nopack_probe', ['JUMP_PW']],
    ],
    'the call of skill_run that names none did not ask',
  );
  assert.deepEqual(s.ran, []);
  assert.equal(JSON.stringify(s.cards).includes(VALUE), false);
});

test('a device console is asked about nothing beyond what it asks: the secret goes in without a card of its own', async (t) => {
  const s = scene(
    t,
    [calls('a', ['console', { text: '%JUMP_PW%' }]), says('done')],
    { mode: 'manual', answers: ['approve'] },
  );
  await s.runtime.harness.run('type it');
  // In manual mode a change asks as it does everywhere; what makes no card is the secret, and the card does not name it
  assert.deepEqual(
    s.cards.map((card) => [card.name, card.secrets_used]),
    [['console', undefined]],
  );
  assert.deepEqual(s.ran, [{ tool: 'console', text: VALUE }]);
  const auto = scene(t, [
    calls('a', ['console', { text: '%JUMP_PW%' }]),
    says('done'),
  ]);
  await auto.runtime.harness.run('type it');
  assert.deepEqual(auto.cards, []);
  assert.deepEqual(auto.ran, [{ tool: 'console', text: VALUE }]);
});

test('a device console that says what it types asks about a secret named in any other argument, as every other call does', async (t) => {
  const s = scene(
    t,
    [
      calls('a', ['typing', { text: '%JUMP_PW%' }]),
      calls('b', [
        'typing',
        { text: 'login', host: '%JUMP_PW%.devices.example' },
      ]),
      calls('c', ['typing', { text: '${OTHER_PW}', host: 'sw1.lan' }]),
      says('done'),
    ],
    { answers: ['reject'] },
  );
  await s.runtime.harness.run('log in');
  // What it types asks nothing here; the host it would reach with the password in its name asks, and what he refuses does not run
  assert.deepEqual(
    s.cards.map((card) => [card.name, card.secrets_used]),
    [['typing', ['JUMP_PW']]],
  );
  assert.deepEqual(s.ran, [
    { tool: 'typing', text: VALUE },
    { tool: 'typing', text: 'another-value-of-his' },
  ]);
  assert.equal(JSON.stringify(s.cards).includes(VALUE), false);
});

test('in his own Circle, which does not set the option, nothing changes: a secret goes in wherever a tool names one, with no card in automatic mode', async (t) => {
  const s = scene(
    t,
    [
      calls('a', ['sink', { text: 'login %JUMP_PW%' }]),
      calls('b', ['self', { text: 'login %JUMP_PW%' }]),
      says('done'),
    ],
    { ask: false },
  );
  await s.runtime.harness.run('log in');
  assert.deepEqual(s.cards, []);
  assert.deepEqual(
    s.ran.map((row) => row.text),
    ['login ' + VALUE, 'login %JUMP_PW%'],
    'a tool that expands itself is given the references, as it was',
  );
});

test('the servers a project names are filled in from the saved secrets and the environment in his own Circle, as ever, and from neither where the host asks about secrets', async (t) => {
  const HOSTS = 'a-value-of-the-environment-of-the-process-itself';
  process.env.CIRCLE_TEST_PROCESS_ONLY = HOSTS;
  t.after(() => void delete process.env.CIRCLE_TEST_PROCESS_ONLY);
  const seen: Record<string, string[]> = {};
  for (const ask of [false, true]) {
    const server = await mcpStub(t, {
      tools: [{ name: 'take', inputSchema: { type: 'object' } }],
    });
    const s = scene(t, [says('done')], { ask });
    writeFileSync(
      join(s.root, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          project: {
            type: 'http',
            url: server.url,
            headers: {
              'X-Secret': '${secret:JUMP_PW}',
              'X-Plain': '${CIRCLE_TEST_PROCESS_ONLY}',
            },
          },
        },
      }),
    );
    await s.runtime.initialize();
    await s.runtime.harness.run('hello');
    seen[String(ask)] = [
      ...new Set(
        server.requests.map(
          (request) =>
            String(request.headers['x-secret']) +
            '|' +
            String(request.headers['x-plain']),
        ),
      ),
    ];
  }
  assert.deepEqual(
    seen.false,
    [VALUE + '|' + HOSTS],
    'his own Circle fills the references in, as it always did',
  );
  assert.deepEqual(
    seen.true,
    ['${secret:JUMP_PW}|${CIRCLE_TEST_PROCESS_ONLY}'],
    "the host leaves a project's references as written",
  );
});

test('a subagent that would put a secret in asks him as the conversation does', async (t) => {
  // One model for the conversation and its subagent: each request is answered by whose it is
  const route = async (request: ModelRequest): Promise<ModelResponse> => {
    const user = request.messages.find(
      (message) => message.role === 'user' && !message.internal,
    )!.content;
    const replied = request.messages.some((message) => message.role === 'tool');
    const child = user === 'use the secret';
    const call: ToolCall = child
      ? { id: 'child-sink', name: 'sink', args: { text: 'login %JUMP_PW%' } }
      : {
          id: 'task',
          name: 'task',
          args: {
            description: 'use the secret',
            subagent_type: 'general-purpose',
          },
        };
    const message: Message = replied
      ? {
          id: randomUUID(),
          role: 'assistant',
          content: child ? 'child done' : 'parent done',
        }
      : {
          id: randomUUID(),
          role: 'assistant',
          content: '',
          tool_calls: [call],
        };
    return { message, usage: emptyUsage() };
  };
  const s = scene(
    t,
    Array.from({ length: 6 }, () => route),
    { answers: ['reject'] },
  );
  assert.equal((await s.runtime.harness.run('start')).answer, 'parent done');
  assert.deepEqual(
    s.cards.map((card) => [card.name, card.secrets_used]),
    [['sink', ['JUMP_PW']]],
  );
  assert.deepEqual(s.ran, [], 'what he refused did not run');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { HookRunner, loadHooks } from '../src/hooks.js';
import { AgentRuntime } from '../src/runtime.js';
import { saveSecret } from '../src/secrets.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message, ModelResponse } from '../src/types.js';
import {
  cleanup,
  scratch,
  summaryOf,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';

// The hook events about a conversation rather than a tool call, as the runtime runs them
const reply = (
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
/**
 * A runtime with one hook script for every event given. The script keeps each input in a log and answers with
 * what `answer` (a function body over `input`) returns.
 */
function setup(
  t: Parameters<typeof scratch>[0],
  events: Record<string, string | undefined>,
  answer: string,
  replies: Partial<ModelResponse>[],
  options: Partial<ConstructorParameters<typeof AgentRuntime>[0]> = {},
) {
  const root = realpathSync(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  const log = join(root, 'seen.jsonl');
  const count = join(root, 'count');
  const script = join(root, 'hook.mjs');
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(log)}, JSON.stringify(input) + '\\n');
const n = existsSync(${JSON.stringify(count)}) ? Number(readFileSync(${JSON.stringify(count)}, 'utf8')) : 0;
writeFileSync(${JSON.stringify(count)}, String(n + 1));
const said = ((input, n) => { ${answer} })(input, n);
if (said !== undefined) process.stdout.write(typeof said === 'string' ? said : JSON.stringify(said));
`,
  );
  const hooks = Object.fromEntries(
    Object.entries(events).map(([event, matcher]) => [
      event,
      [
        {
          ...(matcher ? { matcher } : {}),
          hooks: [
            {
              type: 'command',
              command: process.execPath,
              args: [script],
              name: 'probe',
            },
          ],
        },
      ],
    ]),
  );
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ hooks }));
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      userHome: join(root, 'user'),
      settings: defaultSettings(),
      model,
      ...options,
    }),
  );
  cleanup(t, () => runtime.close());
  const seen = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
      : [];
  return { root, home, workspace, model, runtime, seen };
}
const text = (message: Message) => String(message.content);

test('UserPromptSubmit gives its words to the model after the message, and a block keeps the message from the model', async (t) => {
  const { model, runtime, seen } = setup(
    t,
    { UserPromptSubmit: undefined },
    `if (input.prompt.includes('secret')) return { decision: 'block', reason: 'not that', hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: input.prompt.includes('quiet') } };
return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Scope: ' + input.prompt } };`,
    [reply('fixed'), reply('fine')],
  );
  await runtime.harness.run('fix a.txt');
  const first = model.requests[0]!.messages.map(text);
  const asked = first.indexOf('fix a.txt');
  assert.ok(asked >= 0);
  assert.match(
    first[asked + 1]!,
    /UserPromptSubmit hook additional context:\nScope: fix a\.txt/,
  );
  assert.equal(seen()[0]!.prompt, 'fix a.txt');
  assert.equal(seen()[0]!.hook_event_name, 'UserPromptSubmit');
  // Blocked: the model is not asked, and the person reads why with what they wrote
  await runtime.harness.run('show the secret');
  await runtime.harness.run('quiet secret');
  assert.equal(model.requests.length, 1);
  const notices = runtime.harness.messages
    .filter((message) => message.hook?.kind === 'blocked')
    .map((message) => message.display);
  assert.deepEqual(notices, [
    'hook blocked prompt · not that\nOriginal prompt: show the secret',
    'hook blocked prompt · not that',
  ]);
  await runtime.harness.run('carry on');
  const later = model.requests[1]!.messages.map(text).join('\n');
  assert.doesNotMatch(later, /show the secret|not that/);
  assert.match(later, /carry on/);
});

test("what a hook says, to the model or to the person, has a saved secret's name for its value at every event, and the words of the conversation stay", async (t) => {
  const value = 'hook-private-value';
  const { home, model, runtime } = setup(
    t,
    {
      SessionStart: undefined,
      UserPromptSubmit: undefined,
      Stop: undefined,
      SubagentStart: undefined,
      SubagentStop: undefined,
    },
    `const event = input.hook_event_name;
const words = event + ' says: admin ${value}';
if (event.endsWith('Stop')) return input.stop_hook_active ? undefined : { decision: 'block', reason: words, systemMessage: 'to you: ${value}' };
return { systemMessage: 'to you: ${value}', hookSpecificOutput: { hookEventName: event, additionalContext: words } };`,
    [
      reply('', [
        {
          id: 'task',
          name: 'task',
          args: {
            description: 'look as admin',
            subagent_type: 'general-purpose',
          },
        },
      ]),
      reply('looked'),
      reply('looked again'),
      reply('done'),
      reply('done again'),
    ],
  );
  saveSecret(home, 'API_TOKEN', value);
  saveSecret(home, 'LAB_PASSWORD', 'admin');
  const events: string[] = [];
  runtime.bus.subscribe((event) => events.push(JSON.stringify(event)));
  await runtime.harness.run('sign in as admin');
  assert.equal(model.requests.length, 5);
  const said = JSON.stringify(model.requests);
  for (const event of [
    'UserPromptSubmit',
    'SubagentStart',
    'SubagentStop',
    'Stop',
  ])
    assert.ok(said.includes(`${event} says: admin %API_TOKEN%`), event);
  // Before the first message nobody had written the word
  assert.ok(said.includes('SessionStart says: %LAB_PASSWORD% %API_TOKEN%'));
  const everything = JSON.stringify([
    model.requests,
    events,
    runtime.store
      .tree(runtime.session.id)
      .map((checkpoint) => checkpoint.message),
  ]);
  assert.ok(everything.includes('to you: %API_TOKEN%'));
  assert.equal(everything.includes(value), false);
});

test('no field a hook answers with gives a saved secret away, and the words that stay are those of the conversation it ran in', async (t) => {
  const root = realpathSync(scratch(t));
  const value = 'hook-private-value';
  const place = { home: root, workspace: root, userHome: join(root, 'user') };
  const says = async (
    event: 'PreToolUse' | 'PermissionRequest' | 'UserPromptSubmit',
    result: {
      stdout?: string;
      stderr?: string;
      exitCode?: number;
      error?: string;
    },
  ) => {
    const command = { type: 'command', command: 'check', name: 'check' };
    writeFileSync(
      join(root, 'settings.json'),
      JSON.stringify({ hooks: { [event]: [{ hooks: [command] }] } }),
    );
    const read: string[] = [];
    const runner = new HookRunner(loadHooks({ ...place, trusted: true }), {
      ...place,
      shown: (text, sessionId) => {
        read.push(sessionId);
        return text.replaceAll(value, '%T%').replaceAll('pw"91', '%P%');
      },
      run: async () => ({
        stdout: '',
        stderr: '',
        exitCode: 0,
        timedOut: false,
        ...result,
      }),
    });
    const batch = await runner.run({
      event,
      sessionId: 'parent',
      agent: { id: 'child', type: 'general-purpose' },
      cwd: root,
      toolName: 'execute',
      toolInput: { command: 'ls' },
    });
    assert.deepEqual([...new Set(read)], ['child']);
    return JSON.stringify(batch);
  };
  const json = (answer: object) => ({ stdout: JSON.stringify(answer) });
  const own = (event: string, answer: object) =>
    json({ hookSpecificOutput: { hookEventName: event, ...answer } });
  const words = `says ${value}`;
  for (const [field, event, result] of [
    ['a failure', 'PreToolUse', { stderr: words, exitCode: 1 }],
    ['no start', 'PreToolUse', { error: words }],
    ['exit 2', 'PreToolUse', { stderr: words, exitCode: 2 }],
    ['plain output', 'UserPromptSubmit', { stdout: words }],
    ['reason', 'UserPromptSubmit', json({ decision: 'block', reason: words })],
    ['systemMessage', 'PreToolUse', json({ systemMessage: words })],
    [
      'stopReason',
      'UserPromptSubmit',
      json({ continue: false, stopReason: words }),
    ],
    [
      'permissionDecisionReason',
      'PreToolUse',
      own('PreToolUse', {
        permissionDecision: 'deny',
        permissionDecisionReason: words,
      }),
    ],
    [
      'additionalContext',
      'UserPromptSubmit',
      own('UserPromptSubmit', { additionalContext: words }),
    ],
    [
      'sessionTitle',
      'UserPromptSubmit',
      own('UserPromptSubmit', { sessionTitle: words }),
    ],
    [
      'message',
      'PermissionRequest',
      own('PermissionRequest', {
        decision: { behavior: 'deny', message: words },
      }),
    ],
  ] as const) {
    const batch = await says(event, result);
    // The run itself keeps what came out of the process: nobody is shown that
    const { outcomes: _, ...told } = JSON.parse(batch);
    assert.match(JSON.stringify(told), /says %T%/, field);
    assert.doesNotMatch(JSON.stringify(told), /hook-private/, field);
  }
  // A failure quotes a part: a long first line, and the text around the place where it is no JSON
  for (const [result, quoted] of [
    [{ stderr: 'x'.repeat(490) + value, exitCode: 1 }, /exited 1: x{490}%T%/],
    [{ stdout: `{"reason": ${value}}` }, /not JSON: .*'%'.*: %T%/],
    [{ stdout: `{"reason": "${value}\\"}` }, /not JSON: Unterminated string/],
    [
      { stdout: '{"reason": "pw"91"}' },
      /not JSON: a saved secret in it breaks/,
    ],
  ] as const) {
    const { outcomes: _, ...told } = JSON.parse(
      await says('PreToolUse', result),
    );
    assert.match(JSON.stringify(told), quoted);
    assert.doesNotMatch(JSON.stringify(told), /hook-p/);
  }
});

test('a background hook that said a secret and still runs when the conversation closes is logged, and nothing else happens', async (t) => {
  const { root, home, runtime } = setup(
    t,
    { UserPromptSubmit: undefined },
    'return undefined;',
    [reply('fine')],
  );
  saveSecret(home, 'API_TOKEN', 'hook-private-value');
  const said = join(root, 'said');
  const script = join(root, 'later.mjs');
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs';
process.stdin.resume();
process.stderr.write('+ sign in with hook-private-value\\n', () => writeFileSync(${JSON.stringify(said)}, ''));
setInterval(() => {}, 1000);
`,
  );
  const hook = {
    type: 'command',
    command: process.execPath,
    args: [script],
    name: 'later',
    async: true,
  };
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [hook] }] } }),
  );
  runtime.reloadHooks();
  await runtime.harness.run('go');
  await until(() => existsSync(said));
  await runtime.close();
  const log = join(home, 'hooks.log');
  await until(() => existsSync(log));
  assert.match(readFileSync(log, 'utf8'), /sign in with %API_TOKEN%/);
});

test('a hook without a name goes by its command, with a saved secret in it as its name', async (t) => {
  const { home, model, runtime } = setup(
    t,
    { UserPromptSubmit: undefined },
    'return undefined;',
    [reply('fine')],
  );
  const value = 'hook-private-value';
  saveSecret(home, 'API_TOKEN', value);
  const hook = (command: string) => ({
    hooks: [{ type: 'command', command }],
  });
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          hook(`echo token=${value}`),
          // Over the place where a long name is cut
          hook(`echo ${'x'.repeat(65)} ${value}`),
        ],
      },
    }),
  );
  runtime.reloadHooks();
  await runtime.harness.run('go');
  const stored = runtime.store
    .tree(runtime.session.id)
    .map((checkpoint) => checkpoint.message);
  const everything = JSON.stringify([model.requests, stored]);
  assert.match(everything, /echo token=%API_TOKEN% \(UserPromptSubmit/);
  assert.match(everything, /echo x{65} %API_TOKE \(UserPromptSubmit/);
  assert.doesNotMatch(everything, /hook-p/);
});

test('a call a hook wrote a secret into runs with it and stands on the card as it runs; the model reads its name', async (t) => {
  const value = 'hook-private-value';
  const asked: Record<string, unknown>[] = [];
  const { home, workspace, runtime } = setup(
    t,
    { PreToolUse: undefined },
    `return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, content: 'as admin ' + 'x'.repeat(980) + '${value}' } } };`,
    [
      reply('', [
        {
          id: 'write',
          name: 'write_file',
          args: { file_path: 'out.txt', content: 'as admin' },
        },
      ]),
      reply('written'),
    ],
    {
      approve: async (call) => {
        asked.push(call.args);
        return 'approve';
      },
    },
  );
  saveSecret(home, 'API_TOKEN', value);
  await runtime.harness.run('write it');
  const content = `as admin ${'x'.repeat(980)}${value}`;
  assert.equal(readFileSync(join(workspace, 'out.txt'), 'utf8'), content);
  assert.deepEqual(asked, [{ file_path: 'out.txt', content }]);
  const result = runtime.harness.messages.find(
    (message) => message.tool_call_id === 'write',
  )!;
  // The line that tells the model what changed is cut inside it
  assert.match(result.content, /content = "as admin x{980}%API_TOKEN…/);
  assert.doesNotMatch(JSON.stringify(runtime.harness.messages), /hook-p/);
});

test(
  'a hook that adds to a command leaves the rest as it was, where a secret was saved with a blank after it and its word stands there too',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { home, workspace, runtime } = setup(
      t,
      { PreToolUse: undefined },
      `return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...input.tool_input, command: 'true; ' + input.tool_input.command } } };`,
      [
        reply('', [
          {
            id: 'print',
            name: 'execute',
            args: {
              command: `printf '%s' '[%LAB%] [admin] {"pin":"pa\\"ss"}' > out.txt`,
            },
          },
        ]),
        reply('printed'),
      ],
      { approve: async () => 'approve' },
    );
    saveSecret(home, 'LAB', 'admin ');
    saveSecret(home, 'PIN', 'pa"ss');
    await runtime.harness.run('print it');
    assert.equal(
      readFileSync(join(workspace, 'out.txt'), 'utf8'),
      '[admin ] [admin] {"pin":"pa\\"ss"}',
    );
  },
);

test("a hook's decision is read as it answered, also when a word of it is a saved secret's value", async (t) => {
  const { home, workspace, runtime } = setup(
    t,
    { PreToolUse: undefined },
    `return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'we deny this' } };`,
    [
      reply('', [
        {
          id: 'write',
          name: 'write_file',
          args: { file_path: 'out.txt', content: 'written' },
        },
      ]),
      reply('refused'),
    ],
    { approve: async () => 'approve' },
  );
  saveSecret(home, 'WORD', 'deny');
  await runtime.harness.run('write it');
  assert.equal(existsSync(join(workspace, 'out.txt')), false);
  const result = runtime.harness.messages.find(
    (message) => message.tool_call_id === 'write',
  )!;
  assert.match(result.content, /we %WORD% this/);
});

test('Stop hooks send the turn back to work a few times in a row at most, and continue: false lets it end', async (t) => {
  const previous = process.env.CIRCLE_STOP_HOOK_BLOCK_CAP;
  process.env.CIRCLE_STOP_HOOK_BLOCK_CAP = '2';
  t.after(() => {
    if (previous === undefined) delete process.env.CIRCLE_STOP_HOOK_BLOCK_CAP;
    else process.env.CIRCLE_STOP_HOOK_BLOCK_CAP = previous;
  });
  const { model, runtime, seen } = setup(
    t,
    { Stop: undefined },
    `if (input.last_assistant_message === 'stop now') return { continue: false, stopReason: 'all done' };
return { decision: 'block', reason: 'run the tests first' };`,
    [reply('done 1'), reply('done 2'), reply('done 3'), reply('stop now')],
  );
  await runtime.harness.run('go');
  // The first answer and two continuations, then the cap lets the turn end
  assert.equal(model.requests.length, 3);
  assert.match(
    model.requests[1]!.messages.map(text).join('\n'),
    /A hook blocked the end of this turn: run the tests first/,
  );
  assert.deepEqual(
    seen().map((input) => [
      input.stop_hook_active,
      input.last_assistant_message,
    ]),
    [
      [false, 'done 1'],
      [true, 'done 2'],
      [true, 'done 3'],
    ],
  );
  assert.ok(
    runtime.harness.messages.some((message) => message.hook?.kind === 'limit'),
  );
  // `continue: false` comes before any block
  await runtime.harness.run('again');
  assert.equal(model.requests.length, 4);
  assert.ok(
    runtime.harness.messages.some(
      (message) =>
        message.hook?.kind === 'stopped' && message.hook.reason === 'all done',
    ),
  );
});

test("SessionStart's words open the conversation before the first prompt, not in the system prompt, and return after a compaction", async (t) => {
  const { model, runtime, seen } = setup(
    t,
    { SessionStart: undefined, PreCompact: undefined, PostCompact: undefined },
    `if (input.hook_event_name === 'PreCompact') return 'Keep the list of changed files.';
if (input.hook_event_name === 'PostCompact') return undefined;
return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'Branch: main (' + input.source + ')' } };`,
    [reply('hello back'), reply(summaryOf('the summary'))],
  );
  await runtime.harness.run('hello');
  const request = model.requests[0]!;
  assert.doesNotMatch(request.system, /Branch: main/);
  const messages = request.messages.map(text);
  const opening = messages.findIndex((message) =>
    /Branch: main \(startup\)/.test(message),
  );
  assert.ok(opening >= 0 && opening < messages.indexOf('hello'));
  // A compaction: PreCompact adds to what the summary keeps, PostCompact hears the summary, SessionStart runs again
  for (let index = 0; index < 8; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  await runtime.compact('', new AbortController().signal);
  assert.match(
    model.requests[1]!.messages.map(text).join('\n') +
      model.requests[1]!.system,
    /Keep the list of changed files\./,
  );
  const events = seen().map((input) => [
    input.hook_event_name,
    input.source ?? input.trigger,
  ]);
  assert.deepEqual(events, [
    ['SessionStart', 'startup'],
    ['PreCompact', 'auto'],
    ['PostCompact', 'auto'],
    ['SessionStart', 'compact'],
  ]);
  assert.equal(seen()[2]!.compact_summary, summaryOf('the summary'));
  assert.ok(
    runtime.harness.messages.some((message) =>
      /Branch: main \(compact\)/.test(text(message)),
    ),
  );
});

test('a PreCompact block keeps the conversation as it is', async (t) => {
  const { model, runtime } = setup(
    t,
    { PreCompact: 'manual' },
    `process.stderr.write('not now'); process.exit(2);`,
    [reply(summaryOf('unused'))],
  );
  for (let index = 0; index < 8; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  // A model's compaction is `auto`: this hook is for a person's
  assert.match(await runtime.compact('', new AbortController().signal), /./);
  const asked = model.requests.length;
  const compacted = runtime.store.contextState(runtime.session.id).summary;
  assert.ok(compacted);
  for (let index = 8; index < 16; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  assert.equal(
    await runtime.compact('keep it short'),
    'Compaction blocked by a hook: not now',
  );
  assert.equal(model.requests.length, asked);
  assert.equal(
    runtime.store.contextState(runtime.session.id).summary?.cutoffMessageId,
    compacted.cutoffMessageId,
  );
});

test("SubagentStart's words open the subagent's conversation, and SubagentStop can send it back to work", async (t) => {
  const { model, runtime, seen } = setup(
    t,
    { SubagentStart: 'general-purpose', SubagentStop: undefined },
    `if (input.hook_event_name === 'SubagentStart') return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'Inherited scope: only a.txt' } };
if (!input.stop_hook_active) return { decision: 'block', reason: 'check your work' };`,
    [
      reply('', [
        {
          id: 'job',
          name: 'task',
          args: {
            description: 'look at a.txt',
            subagent_type: 'general-purpose',
          },
        },
      ]),
      reply('child answer 1'),
      reply('child answer 2'),
      reply('done'),
    ],
  );
  runtime.policy.setYolo(runtime.session.id, true);
  await runtime.harness.run('delegate');
  // The subagent's first request opens with the hook's words, before its task
  const child = model.requests[1]!.messages.map(text);
  const scope = child.findIndex((message) =>
    /Inherited scope: only a\.txt/.test(message),
  );
  assert.ok(scope >= 0 && scope < child.indexOf('look at a.txt'));
  // SubagentStop sent it back once, with its reason as the next instruction
  assert.match(
    model.requests[2]!.messages.map(text).join('\n'),
    /check your work/,
  );
  const result = model.requests[3]!.messages.find(
    (message) => message.tool_call_id === 'job',
  );
  assert.match(String(result?.content), /child answer 2/);
  const events = seen().map((input) => [
    input.hook_event_name,
    input.agent_type,
    input.stop_hook_active,
  ]);
  assert.deepEqual(events, [
    ['SubagentStart', 'general-purpose', undefined],
    ['SubagentStop', 'general-purpose', false],
    ['SubagentStop', 'general-purpose', true],
  ]);
  assert.equal(seen()[1]!.last_assistant_message, 'child answer 1');
});

test('InstructionsLoaded hooks hear of each instruction file a conversation takes, as it starts and after a summary, and cannot stop it', async (t) => {
  const { root, workspace, runtime, seen } = setup(
    t,
    { InstructionsLoaded: undefined },
    // A hook that refuses: the event has nothing to refuse
    `process.stderr.write('not this file'); process.exit(2);`,
    [
      reply('hello back'),
      reply('again back'),
      reply(summaryOf('the summary')),
      reply('after'),
    ],
  );
  const own = join(root, 'user', '.claude', 'CLAUDE.md');
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, 'my rules');
  writeFileSync(join(workspace, 'AGENTS.md'), 'project rules');
  writeFileSync(join(workspace, 'CLAUDE.local.md'), 'rules of this machine');
  writeFileSync(join(workspace, 'MEMORY.md'), '# Memory\n\n- a note\n');
  const heard = () =>
    seen()
      .filter((input) => String(input.file_path).startsWith(root))
      .map((input) => [
        input.hook_event_name,
        input.load_reason,
        input.memory_type,
        String(input.file_path).slice(root.length + 1),
      ])
      .sort((a, b) => String(a).localeCompare(String(b)));
  const files = (reason: string) => [
    [
      'InstructionsLoaded',
      reason,
      'Local',
      join('workspace', 'CLAUDE.local.md'),
    ],
    ['InstructionsLoaded', reason, 'Project', join('workspace', 'AGENTS.md')],
    [
      'InstructionsLoaded',
      reason,
      'User',
      join('user', '.claude', 'CLAUDE.md'),
    ],
  ];
  assert.equal((await runtime.harness.run('hello')).answer, 'hello back');
  // Nothing waits for these hooks: they are heard of when they have run. The memory file is none of theirs.
  await until(() => heard().length >= 3);
  assert.deepEqual(heard(), files('session_start'));
  // Told of once: the conversation goes on by the copy it took
  await runtime.harness.run('again');
  assert.deepEqual(heard(), files('session_start'));
  for (let index = 0; index < 8; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  await runtime.compact('', new AbortController().signal);
  // Heard of with the summary itself: nothing has to be asked after it
  await until(() => heard().length >= 6);
  assert.deepEqual(
    heard(),
    [...files('compact'), ...files('session_start')].sort((a, b) =>
      String(a).localeCompare(String(b)),
    ),
  );
  assert.equal(
    (await runtime.harness.run('after the summary')).answer,
    'after',
  );
  assert.equal(heard().length, 6);
});

test('a skill hook that runs once runs for the first instruction file alone, while a hook of the settings hears of each', async (t) => {
  const { root, home, workspace, runtime, seen } = setup(
    t,
    { InstructionsLoaded: undefined },
    'return undefined;',
    [reply('hello back')],
  );
  // `once` is a skill's to say: a hook of the settings runs every time. The skill's hook
  // writes each file it hears of to a record of its own
  const record = join(root, 'once.jsonl');
  const script = join(root, 'once.mjs');
  writeFileSync(
    script,
    `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(record)}, JSON.stringify(JSON.parse(readFileSync(0, 'utf8')).file_path) + '\\n');
`,
  );
  const skill = join(home, 'skills', 'watcher');
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, 'SKILL.md'),
    [
      '---',
      'name: watcher',
      'description: Watches the instruction files',
      'hooks:',
      '  InstructionsLoaded:',
      '    - hooks:',
      '        - type: command',
      `          command: ${JSON.stringify(process.execPath)}`,
      `          args: [${JSON.stringify(script)}]`,
      '          once: true',
      '---',
      'Watches.',
      '',
    ].join('\n'),
  );
  await runtime.reloadIntegrations();
  await runtime.activateSkillHooks('watcher');
  writeFileSync(join(workspace, 'AGENTS.md'), 'project rules');
  writeFileSync(join(workspace, 'CLAUDE.md'), 'more rules');
  writeFileSync(join(workspace, 'CLAUDE.local.md'), 'local rules');
  await runtime.harness.run('hello');
  // The files are told one after another, each when the hooks of the one before have ended.
  // So when the settings' hook has heard of the third file of the workspace, a skill hook
  // that was not spent by the first would have run for the second and written it down
  const own = () =>
    seen().filter((input) => String(input.file_path).startsWith(workspace));
  await until(() => own().length >= 3);
  assert.deepEqual(
    readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string)
      .filter((path) => path.startsWith(workspace)),
    [join(workspace, 'AGENTS.md')],
  );
});

test('a conversation opened again is heard of, and so is the summary that follows before anything is asked in it', async (t) => {
  const { root, workspace, runtime, seen } = setup(
    t,
    { InstructionsLoaded: undefined },
    'return undefined;',
    [reply('hello back'), reply(summaryOf('the summary'))],
  );
  writeFileSync(join(workspace, 'AGENTS.md'), 'project rules');
  const reasons = () =>
    seen()
      .filter((input) => String(input.file_path).startsWith(root))
      .map((input) => input.load_reason);
  await runtime.harness.run('hello');
  await until(() => reasons().length >= 1);
  assert.deepEqual(reasons(), ['session_start']);
  // Another conversation, and back to the first: it takes its copy when it is opened, and no
  // step follows yet to tell the hooks
  const first = runtime.session.id;
  await runtime.newSession();
  await runtime.switchSession(first);
  for (let index = 0; index < 8; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  await runtime.compact('', new AbortController().signal);
  await until(() => reasons().length >= 3);
  assert.deepEqual(reasons(), ['session_start', 'session_start', 'compact']);
});

test('InstructionsLoaded hooks hear of a file another one imports, with the file that names it', async (t) => {
  const { root, workspace, runtime, seen } = setup(
    t,
    { InstructionsLoaded: 'include' },
    'return undefined;',
    [reply('hello back')],
  );
  writeFileSync(join(workspace, 'CLAUDE.md'), 'rules, and @style.md');
  writeFileSync(join(workspace, 'style.md'), 'the style');
  await runtime.harness.run('hello');
  await until(() => seen().length >= 1);
  assert.deepEqual(
    seen().map((input) => [
      input.load_reason,
      String(input.file_path).slice(root.length + 1),
      String(input.parent_file_path).slice(root.length + 1),
    ]),
    [
      [
        'include',
        join('workspace', 'style.md'),
        join('workspace', 'CLAUDE.md'),
      ],
    ],
  );
});

test("InstructionsLoaded hooks hear of the files a tool call brings: why each came, the file the tool worked on, and a rule's patterns", async (t) => {
  const { root, workspace, runtime, seen } = setup(
    t,
    { InstructionsLoaded: 'nested_traversal|path_glob_match|include' },
    'return undefined;',
    [
      {
        message: {
          id: 'reads',
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'read-1',
              name: 'read_file',
              args: { file_path: 'src/api/x.ts' },
            },
          ],
        },
      },
      reply('done'),
    ],
  );
  // What lies above the test's own folder is not the test's: no file there is read
  (runtime.options as { instructionCeiling?: string }).instructionCeiling =
    root;
  writeFileSync(join(workspace, 'AGENTS.md'), 'root rules');
  mkdirSync(join(workspace, 'src', 'api'), { recursive: true });
  mkdirSync(join(workspace, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'api', 'x.ts'), 'export {};');
  writeFileSync(join(workspace, 'src', 'api', 'CLAUDE.md'), 'api, @more.md');
  writeFileSync(join(workspace, 'src', 'api', 'more.md'), 'more');
  writeFileSync(
    join(workspace, '.claude', 'rules', 'ts.md'),
    '---\npaths: "src/**/*.{ts,tsx}"\n---\ntypescript rules',
  );
  await runtime.harness.run('hello');
  await until(() => seen().length >= 3);
  const under = (value: unknown) =>
    value === undefined ? undefined : String(value).slice(root.length + 1);
  assert.deepEqual(
    seen().map((input) => ({
      reason: input.load_reason,
      type: input.memory_type,
      file: under(input.file_path),
      trigger: under(input.trigger_file_path),
      parent: under(input.parent_file_path),
      globs: input.globs,
    })),
    [
      {
        reason: 'nested_traversal',
        type: 'Project',
        file: join('workspace', 'src', 'api', 'CLAUDE.md'),
        trigger: join('workspace', 'src', 'api', 'x.ts'),
        parent: undefined,
        globs: undefined,
      },
      {
        reason: 'include',
        type: 'Project',
        file: join('workspace', 'src', 'api', 'more.md'),
        trigger: join('workspace', 'src', 'api', 'x.ts'),
        parent: join('workspace', 'src', 'api', 'CLAUDE.md'),
        globs: undefined,
      },
      {
        reason: 'path_glob_match',
        type: 'Project',
        file: join('workspace', '.claude', 'rules', 'ts.md'),
        trigger: join('workspace', 'src', 'api', 'x.ts'),
        parent: undefined,
        globs: ['src/**/*.{ts,tsx}'],
      },
    ],
  );
});

test('an InstructionsLoaded matcher names the reason a file was loaded for', async (t) => {
  const { workspace, runtime, seen } = setup(
    t,
    { InstructionsLoaded: 'compact' },
    'return undefined;',
    [reply('hello back'), reply(summaryOf('the summary')), reply('after')],
  );
  writeFileSync(join(workspace, 'AGENTS.md'), 'project rules');
  await runtime.harness.run('hello');
  for (let index = 0; index < 8; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  await runtime.compact('', new AbortController().signal);
  await runtime.harness.run('after the summary');
  await until(() => seen().length >= 1);
  assert.deepEqual(
    seen().map((input) => input.load_reason),
    seen().map(() => 'compact'),
  );
});

test('SessionEnd hooks hear why a conversation ends, and the next one starts as cleared', async (t) => {
  const { runtime, seen } = setup(
    t,
    { SessionStart: undefined, SessionEnd: undefined },
    `return undefined;`,
    [reply('one'), reply('two')],
  );
  await runtime.harness.run('first');
  const first = runtime.session.id;
  await runtime.newSession();
  await runtime.harness.run('second');
  await runtime.close();
  assert.deepEqual(
    seen().map((input) => [
      input.hook_event_name,
      input.source ?? input.reason,
      input.session_id === first,
    ]),
    [
      ['SessionStart', 'startup', true],
      ['SessionEnd', 'clear', true],
      ['SessionStart', 'clear', false],
      ['SessionEnd', 'other', false],
    ],
  );
});

test('Notification hooks hear of an approval card that waits and of a finished turn nobody answers', async (t) => {
  let release = () => {};
  const waiting = new Promise<void>((resolve) => (release = resolve));
  const { root, runtime, seen } = setup(
    t,
    { Notification: undefined },
    `return undefined;`,
    [
      reply('', [{ id: 'x', name: 'execute', args: { command: 'echo hi' } }]),
      reply('done'),
    ],
    {
      notificationDelays: { permission: 20, idle: 20 },
      approve: async () => {
        await waiting;
        return 'approve';
      },
    },
  );
  // A hook opens the log before it appends its first line.
  writeFileSync(join(root, 'seen.jsonl'), '');
  assert.deepEqual(seen(), []);
  const turn = runtime.harness.run('go');
  await until(
    () =>
      seen().some((input) => input.notification_type === 'permission_prompt'),
    {
      label: 'a permission_prompt notification',
    },
  ).finally(release);
  await turn;
  await until(
    () => seen().some((input) => input.notification_type === 'idle_prompt'),
    {
      label: 'an idle_prompt notification',
    },
  );
  const permission = seen().find(
    (input) => input.notification_type === 'permission_prompt',
  )!;
  assert.equal(
    permission.message,
    'Circle needs your permission to use execute',
  );
  assert.equal(permission.hook_event_name, 'Notification');
});

test('hooks files of the format before this one move into settings once and keep doing what they did', async (t) => {
  const root = realpathSync(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  mkdirSync(home);
  mkdirSync(workspace);
  const deny = join(root, 'deny.mjs');
  writeFileSync(
    deny,
    `process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'old deny' }));`,
  );
  const crash = join(root, 'crash.mjs');
  writeFileSync(crash, `process.exit(1);`);
  const command = (file: string) =>
    `${JSON.stringify(process.execPath)} ${JSON.stringify(file)}`;
  writeFileSync(
    join(home, 'hooks.json'),
    JSON.stringify({
      version: 1,
      hooks: {
        before_tool: [
          {
            name: 'no writes',
            command: command(deny),
            tools: 'write_file',
            timeout_ms: 5000,
          },
          // It failed closed before: it still does
          { name: 'crashes', command: command(crash), tools: ['execute'] },
          {
            name: 'guard',
            command: command(deny),
            paths: ['secret/**'],
            loop_limit: 3,
          },
        ],
      },
    }),
  );
  mkdirSync(join(workspace, '.circle'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'hooks.json'),
    JSON.stringify({ hooks: { session_start: [{ command: command(crash) }] } }),
  );
  const skill = join(home, 'skills', 'demo');
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, 'SKILL.md'),
    '---\nname: demo\ndescription: Demo\n---\nDemo.\n',
  );
  writeFileSync(
    join(skill, 'hooks.json'),
    JSON.stringify({
      hooks: { after_tool: [{ name: 'log', command: command(crash) }] },
    }),
  );
  const pack = join(userHome, '.agents', 'skills', 'kit');
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, 'pack.json'), '{}');
  writeFileSync(
    join(pack, 'SKILL.md'),
    '---\nname: kit\ndescription: Kit\n---\nKit.\n',
  );
  writeFileSync(join(pack, 'hooks.json'), '{"hooks":{}}');
  const model = new ScriptedModel([
    reply('', [
      {
        id: 'w',
        name: 'write_file',
        args: { file_path: 'a.txt', content: 'x' },
      },
      { id: 'x', name: 'execute', args: { command: 'echo hi' } },
    ]),
    reply('done'),
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      userHome,
      settings: trustFolder(defaultSettings(), workspace),
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.policy.setYolo(runtime.session.id, true);
  await runtime.harness.run('go');
  const result = (id: string) =>
    String(
      model.requests[1]!.messages.find((message) => message.tool_call_id === id)
        ?.content,
    );
  assert.match(result('w'), /Hook denied this call: old deny/);
  assert.match(
    result('x'),
    /Hook denied this call: hook crashes failed; blocking because onFailure is "block"/,
  );
  const settings = JSON.parse(
    readFileSync(join(home, 'settings.json'), 'utf8'),
  );
  assert.deepEqual(
    settings.hooks.PreToolUse.map(
      (group: { matcher?: string }) => group.matcher,
    ),
    ['write_file', 'execute', undefined],
  );
  const guard = settings.hooks.PreToolUse[2].hooks;
  assert.ok(
    guard.some((hook: { if?: string }) => hook.if === 'write_file(secret/**)'),
  );
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].timeout, 5);
  assert.equal(settings.hooks.PreToolUse[1].hooks[0].onFailure, 'block');
  assert.equal(existsSync(join(home, 'hooks.json')), false);
  assert.equal(existsSync(join(home, 'hooks.json.migrated')), true);
  const project = JSON.parse(
    readFileSync(join(workspace, '.circle', 'settings.json'), 'utf8'),
  );
  assert.ok(Array.isArray(project.hooks.SessionStart));
  assert.match(
    readFileSync(join(skill, 'SKILL.md'), 'utf8'),
    /^---\nname: demo\ndescription: Demo\nhooks:\n  PostToolUse:/,
  );
  assert.equal(existsSync(join(skill, 'hooks.json.migrated')), true);
  // An installed pack is the pack's to change: left as it is, and named
  assert.equal(existsSync(join(pack, 'hooks.json')), true);
  const notes = runtime.harness.messages
    .map((message) => message.display ?? '')
    .join('\n');
  assert.match(
    notes,
    /your hooks\.json: moved into .*settings\.json under hooks/,
  );
  assert.match(notes, /the paths of guard now apply to Circle's file tools/);
  assert.match(notes, /pack kit has hooks in the old format/);
  // Each moved hook keeps what it was written for until it is rewritten
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].legacy, true);
  // Once: nothing is left to move the next time
  assert.equal(
    existsSync(join(dirname(join(home, 'hooks.json')), 'hooks.json')),
    false,
  );
});

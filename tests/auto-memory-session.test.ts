import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { autoMemoryDir } from '../src/auto_memory.js';
import { AgentRuntime } from '../src/runtime.js';
import {
  applyProjectSettings,
  defaultSettings,
  loadSettings,
  loadSettingsFromDict,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message, ModelResponse, ToolCall } from '../src/types.js';
import { cleanup, scratch } from './helpers.js';

const reply = (content: string): Partial<ModelResponse> => ({
  message: { id: 'reply-' + content, role: 'assistant', content } as Message,
});
let serial = 0;
const calls = (
  ...items: [name: string, args: Record<string, unknown>][]
): Partial<ModelResponse> => ({
  message: {
    id: 'calls-' + ++serial,
    role: 'assistant',
    content: '',
    tool_calls: items.map(([name, args]) => ({
      id: `${name}-${++serial}`,
      name,
      args,
    })),
  } as Message,
});

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const MEMORY = [
  '---',
  'name: build-with-make',
  'description: The project builds with make, not npm',
  'type: project',
  '---',
  '',
  'Run `make check` before a commit.',
  '',
].join('\n');

/** A workspace, a data folder and a home of the test's own, and a way to open sessions in them. */
function place(t: test.TestContext) {
  const base = scratch(t),
    workspace = join(base, 'work'),
    home = join(base, 'data'),
    userHome = join(base, 'user');
  for (const folder of [workspace, home, userHome]) mkdirSync(folder);
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const asked: ToolCall[] = [];
  const open = (
    replies: ConstructorParameters<typeof ScriptedModel>[0],
    options: Partial<ConstructorParameters<typeof AgentRuntime>[0]> = {},
  ) => {
    const model = new ScriptedModel(replies);
    const runtime = new AgentRuntime({
      workspace,
      home,
      userHome,
      settings: loadSettings(home),
      model,
      // A session with a person at it, as the terminal and the window open one
      autoMemory: true,
      instructionCeiling: base,
      approve: async (call) => {
        asked.push(call);
        return 'approve';
      },
      ...options,
    });
    cleanup(t, () => runtime.close());
    const system = (index: number) => model.requests[index]!.system;
    /** What the model read as the result of its nth tool call. */
    const result = (index: number) =>
      runtime.store
        .messages(runtime.session.id)
        .filter((message) => message.role === 'tool')[index]!;
    return { model, runtime, system, result };
  };
  const folder = autoMemoryDir(workspace, home);
  return { base, workspace, home, userHome, folder, asked, open };
}

test('a session with a person at it keeps a memory: the prompt says how, and has the start of the index when there is one', async (t) => {
  const { folder, home, open } = place(t);
  const first = open([reply('one')]);
  await first.runtime.harness.run('hello');
  assert.match(first.system(0), /# Memory\n\/auto_memory\/ is your own folder/);
  // Nothing is kept yet: no index to show
  assert.doesNotMatch(first.system(0), /<auto_memory/);
  assert.equal(first.runtime.autoMemory, true);
  assert.equal(first.runtime.autoMemoryFolder, folder);
  assert.ok(folder.startsWith(join(home, 'projects')));
  await first.runtime.close();
  write(
    join(folder, 'MEMORY.md'),
    '- [Build](build-with-make.md) — make, not npm\n',
  );
  write(join(folder, 'build-with-make.md'), MEMORY);
  const second = open([reply('two')]);
  await second.runtime.harness.run('hello');
  assert.match(
    second.system(0),
    /<auto_memory path="\/auto_memory\/MEMORY\.md">\n- \[Build\]\(build-with-make\.md\) — make, not npm\n<\/auto_memory>\n\n# Memory\n/,
  );
  // The memory itself is not in the prompt: the model opens it when its line bears on the work
  assert.doesNotMatch(second.system(0), /make check/);
  await second.runtime.close();
  // A run nobody attends keeps none, and says nothing of one
  const unattended = open([reply('three')], { autoMemory: false });
  await unattended.runtime.harness.run('hello');
  assert.doesNotMatch(unattended.system(0), /auto_memory/);
  assert.equal(unattended.runtime.autoMemory, false);
  assert.equal(unattended.runtime.autoMemoryFolder, undefined);
});

test('the model writes its memories with its ordinary file tools: nobody is asked, the time is stamped, and the prompt of the conversation stays as it was', async (t) => {
  const { folder, workspace, asked, open } = place(t);
  const { runtime, system, result, model } = open([
    calls(
      [
        'write_file',
        { file_path: '/auto_memory/build-with-make.md', content: MEMORY },
      ],
      [
        'write_file',
        {
          file_path: '/auto_memory/MEMORY.md',
          content: '- [Build](build-with-make.md) — make, not npm\n',
        },
      ],
    ),
    calls(['read_file', { file_path: '/auto_memory/build-with-make.md' }]),
    calls([
      'edit_file',
      {
        file_path: '/auto_memory/build-with-make.md',
        old_string: 'before a commit',
        new_string: 'before every commit',
      },
    ]),
    reply('saved'),
    reply('next turn'),
  ]);
  await runtime.harness.run('we build with make here, remember that');
  // Not one card
  assert.deepEqual(asked, []);
  // In the data folder, not in the workspace
  assert.deepEqual(readdirSync(folder).sort(), [
    'MEMORY.md',
    'build-with-make.md',
  ]);
  assert.equal(existsSync(join(workspace, 'auto_memory')), false);
  const kept = readFileSync(join(folder, 'build-with-make.md'), 'utf8');
  assert.match(kept, /^modified: \d{4}-\d\d-\d\dT[\d:.]+Z$/m);
  assert.match(kept, /Run `make check` before every commit\./);
  assert.equal(kept.match(/^modified:/gm)!.length, 1);
  // The model reads the memory back by the name it wrote it under
  assert.match(result(2).content, /make check/);
  assert.equal(result(2).status ?? 'success', 'success');
  // What it wrote does not change the prompt it works under, in this turn or the next
  for (const index of [1, 2, 3]) assert.equal(system(index), system(0));
  await runtime.harness.run('and now?');
  assert.equal(system(model.requests.length - 1), system(0));
  assert.doesNotMatch(system(0), /<auto_memory/);
  // /rewind keeps no record of them: they are the model's notes, not the person's files
  assert.deepEqual(runtime.store.rewindLoad(runtime.session.id), []);
  // The next conversation has the index
  await runtime.newSession();
  runtime.harness.model = new ScriptedModel([reply('new')]);
  await runtime.harness.run('hello again');
  assert.match(
    (runtime.harness.model as ScriptedModel).requests[0]!.system,
    /<auto_memory path="\/auto_memory\/MEMORY\.md">\n- \[Build\]/,
  );
});

test('a memory with a credential in it is not written, an index past what a session reads is written with a word about it, and the index in the prompt may be changed unread', async (t) => {
  const { folder, asked, open } = place(t);
  write(join(folder, 'MEMORY.md'), '- [Old](old.md) — an old entry\n');
  write(join(folder, 'old.md'), MEMORY);
  const { runtime, result } = open([
    calls(
      [
        'write_file',
        {
          file_path: '/auto_memory/secret.md',
          content: MEMORY + '\nPassword=Syn9theticRejectedValue\n',
        },
      ],
      // The index is in the prompt, whole: changed without a read of it first
      [
        'edit_file',
        {
          file_path: '/auto_memory/MEMORY.md',
          old_string: 'an old entry',
          new_string: 'an entry that is still true',
        },
      ],
      // A memory is not: it is read before it is changed, as any file is
      [
        'edit_file',
        {
          file_path: '/auto_memory/old.md',
          old_string: 'make check',
          new_string: 'make test',
        },
      ],
      [
        'write_file',
        {
          file_path: '/auto_memory/MEMORY.md',
          content: Array.from(
            { length: 230 },
            (_, index) => `- line ${index}`,
          ).join('\n'),
        },
      ],
    ),
    reply('done'),
  ]);
  await runtime.harness.run('remember these');
  assert.deepEqual(asked, []);
  assert.equal(result(0).status, 'error');
  assert.match(result(0).content, /a memory is no place for a credential/);
  assert.doesNotMatch(result(0).content, /Syn9thetic/);
  assert.equal(existsSync(join(folder, 'secret.md')), false);
  assert.equal(result(1).status ?? 'success', 'success');
  assert.equal(result(2).status, 'error');
  assert.match(result(2).content, /read_file must be called before editing/);
  // Past two hundred lines: written, and the model is told what the next session will not read
  assert.equal(result(3).status ?? 'success', 'success');
  assert.match(
    result(3).content,
    /^Wrote .*MEMORY\.md\nThe index is now 230 lines .* rewrite the index now\./,
  );
  assert.equal(
    readFileSync(join(folder, 'MEMORY.md'), 'utf8').split('\n').length,
    230,
  );
});

test('what is not a plain write of a memory asks as any change outside the workspace does, and read-only mode writes none', async (t) => {
  const { folder, asked, open } = place(t);
  write(join(folder, 'old.md'), MEMORY);
  const { runtime, result } = open([
    calls(
      // A patch, a file that is no markdown, and a command are not the model's notes
      [
        'apply_patch',
        {
          patchText:
            '*** Begin Patch\n*** Delete File: /auto_memory/old.md\n*** End Patch',
        },
      ],
      [
        'write_file',
        { file_path: '/auto_memory/run.sh', content: 'echo hi\n' },
      ],
    ),
    reply('done'),
    calls([
      'write_file',
      { file_path: '/auto_memory/plan-time.md', content: MEMORY },
    ]),
    reply('refused'),
  ]);
  await runtime.harness.run('tidy up');
  assert.deepEqual(
    asked.map((call) => call.name),
    ['apply_patch', 'write_file'],
  );
  // In plan mode nothing is written but the plan
  runtime.setPlanMode(true);
  await runtime.harness.run('note this while planning');
  assert.equal(result(2).status, 'error');
  assert.match(result(2).content, /read-only mode/);
  assert.equal(existsSync(join(folder, 'plan-time.md')), false);
});

test('the memory can be turned off by the person, by a project for itself and by the environment, and only the person says where it is kept', (t) => {
  const { base, workspace, home, open } = place(t);
  // The person's setting, in either direction
  const off = loadSettings(home);
  off.autoMemoryEnabled = false;
  assert.equal(open([], { settings: off }).runtime.autoMemory, false);
  const on = loadSettings(home);
  on.autoMemoryEnabled = true;
  assert.equal(
    open([], { settings: on, autoMemory: false }).runtime.autoMemory,
    true,
  );
  // A project turns it off for itself, and cannot turn on what the person turned off
  write(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify({ autoMemoryEnabled: false }),
  );
  const merged = loadSettings(home);
  assert.deepEqual(applyProjectSettings(merged, workspace, home).problems, []);
  assert.equal(merged.autoMemoryEnabled, false);
  write(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify({
      autoMemoryEnabled: true,
      autoMemoryDirectory: join(base, 'elsewhere'),
    }),
  );
  const refused = loadSettings(home);
  refused.autoMemoryEnabled = false;
  const outcome = applyProjectSettings(refused, workspace, home);
  assert.equal(refused.autoMemoryEnabled, false);
  // Where memories are written without a question is not a project's to choose
  assert.equal(refused.autoMemoryDirectory, '');
  assert.match(
    outcome.problems.join('\n'),
    /'autoMemoryDirectory' is not a project setting/,
  );
  // The person's own choice of a folder
  const moved = loadSettings(home);
  moved.autoMemoryDirectory = join(base, 'my-memory');
  assert.equal(
    open([], { settings: moved }).runtime.autoMemoryFolder,
    join(base, 'my-memory'),
  );
  assert.equal(
    loadSettingsFromDict({ autoMemoryEnabled: 'yes' }).autoMemoryEnabled,
    undefined,
  );
  // The environment decides over all of it
  const before = {
    off: process.env.CIRCLE_DISABLE_AUTO_MEMORY,
    session: process.env.CIRCLE_SESSION_ID,
  };
  t.after(() => {
    for (const [name, value] of [
      ['CIRCLE_DISABLE_AUTO_MEMORY', before.off],
      ['CIRCLE_SESSION_ID', before.session],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  delete process.env.CIRCLE_SESSION_ID;
  process.env.CIRCLE_DISABLE_AUTO_MEMORY = '1';
  assert.equal(open([], { settings: on }).runtime.autoMemory, false);
  process.env.CIRCLE_DISABLE_AUTO_MEMORY = '0';
  assert.equal(open([], { settings: off }).runtime.autoMemory, true);
  delete process.env.CIRCLE_DISABLE_AUTO_MEMORY;
  // A session started by a command of another session works for that one, and keeps none
  process.env.CIRCLE_SESSION_ID = 'circle-parent';
  assert.equal(open([]).runtime.autoMemory, false);
});

test("turning the memory off and on in a session is kept in the person's settings and shows in the next prompt", async (t) => {
  const { folder, home, open } = place(t);
  write(join(folder, 'MEMORY.md'), '- [Build](build.md) — make\n');
  const { runtime, system } = open([
    reply('one'),
    reply('two'),
    reply('three'),
  ]);
  await runtime.harness.run('hello');
  assert.match(system(0), /<auto_memory/);
  runtime.setAutoMemory(false);
  assert.equal(loadSettings(home).autoMemoryEnabled, false);
  await runtime.harness.run('again');
  assert.doesNotMatch(system(1), /auto_memory/);
  runtime.setAutoMemory(true);
  assert.equal(loadSettings(home).autoMemoryEnabled, true);
  await runtime.harness.run('once more');
  assert.match(system(2), /<auto_memory/);
});

test("a subagent has none of the conversation's memory, in the prompt it works under or without a question", async (t) => {
  const { folder, home, asked, open } = place(t);
  write(join(folder, 'MEMORY.md'), '- [Build](build.md) — make\n');
  // A subagent that asks for the conversation's whole prompt
  write(
    join(home, 'agents', 'helper.md'),
    '---\nname: helper\ndescription: Helps\nsessionPrompt: true\n---\nYou help.\n',
  );
  const { runtime, model } = open([
    calls(['task', { description: 'help with this', subagent_type: 'helper' }]),
    calls([
      'write_file',
      { file_path: '/auto_memory/from-subagent.md', content: MEMORY },
    ]),
    reply('helped'),
    reply('done'),
  ]);
  await runtime.harness.run('get help');
  assert.match(model.requests[0]!.system, /<auto_memory/);
  // The helper's prompt is the conversation's without the memory and without the word on keeping one
  const helper = model.requests[1]!.system;
  assert.doesNotMatch(
    helper,
    /<auto_memory|\/auto_memory\/ is your own folder/,
  );
  assert.match(helper, /You help\./);
  // Its write there is a change outside the workspace like any other: asked about
  assert.deepEqual(
    asked.map((call) => call.name),
    ['write_file'],
  );
});

test('the model searches and lists its memory by the name it writes it under, a run without instruction files still has it, and one without local context has none', async (t) => {
  const { folder, open } = place(t);
  write(join(folder, 'MEMORY.md'), '- [Build](build.md) — make\n');
  write(join(folder, 'build.md'), MEMORY);
  const searching = open([
    calls(
      ['grep', { pattern: 'make check', path: '/auto_memory' }],
      ['ls', { path: '/auto_memory' }],
    ),
    reply('found'),
  ]);
  await searching.runtime.harness.run('what do we know about the build?');
  // The file that matches, under the name the model has for the folder
  assert.equal(searching.result(0).content.trim(), '/auto_memory/build.md');
  assert.deepEqual(searching.result(1).content.split('\n').sort(), [
    'MEMORY.md',
    'build.md',
  ]);
  await searching.runtime.close();
  // `-nc` leaves instruction files out; the memory is memory
  const bare = open([reply('one')]);
  bare.runtime.runOptions.no_context_files = true;
  await bare.runtime.harness.run('hello');
  assert.match(
    bare.system(0),
    /<auto_memory path="\/auto_memory\/MEMORY\.md">/,
  );
  await bare.runtime.close();
  // Nothing of the folder or the person is read without local context: no memory either
  const without = open([reply('two')], { localContext: false });
  await without.runtime.harness.run('hello');
  assert.doesNotMatch(without.system(0), /auto_memory/);
  assert.equal(without.runtime.autoMemoryFolder, undefined);
});

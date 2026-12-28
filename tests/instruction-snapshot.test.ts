import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import {
  defaultSettings,
  saveCredentials,
  trustFolder,
} from '../src/settings.js';
import { emptyUsage, type Message, type ModelResponse } from '../src/types.js';
import {
  cleanup,
  scratch,
  summaryOf,
  isolatedRuntimeOptions,
} from './helpers.js';

const reply = (content: string, id = content): Partial<ModelResponse> => ({
  message: { id, role: 'assistant', content } as Message,
});
/**
 * The instruction files of the workspace itself. A runtime reads every folder above it too, up to
 * the top of the disk, and what a machine holds above the test's own folder is not the test's.
 */
const own = (runtime: AgentRuntime) =>
  runtime.loadedInstructions.filter((file) =>
    file.path.startsWith(runtime.options.workspace),
  );

/** A workspace with its own instruction file and memory file, and a data folder and a home of the test's own. */
function fixture(
  t: test.TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
) {
  const base = scratch(t),
    workspace = join(base, 'work'),
    home = join(base, 'data'),
    userHome = join(base, 'user');
  for (const folder of [workspace, home, userHome]) mkdirSync(folder);
  writeFileSync(join(workspace, 'AGENTS.md'), 'RULES ONE');
  writeFileSync(join(workspace, 'MEMORY.md'), '# Memory\n\n- note one\n');
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      userHome,
      settings: trustFolder(defaultSettings(), workspace),
      model,
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  const change = (rules: string, note: string) => {
    writeFileSync(join(workspace, 'AGENTS.md'), rules);
    writeFileSync(join(workspace, 'MEMORY.md'), `# Memory\n\n- ${note}\n`);
  };
  const system = (index: number) => model.requests[index]!.system;
  return { workspace, home, model, runtime, change, system };
}

test('a conversation goes by the instruction and memory files it opened with', async (t) => {
  const { runtime, change, system } = fixture(t, [
    reply('one'),
    reply('two'),
    reply('three'),
    reply('four'),
    reply('five'),
  ]);
  await runtime.harness.run('first');
  assert.match(system(0), /RULES ONE/);
  assert.match(system(0), /note one/);
  change('RULES TWO', 'note two');
  await runtime.harness.run('second');
  // The start of the request is what an endpoint keeps in its cache: not one byte of it moves
  assert.equal(system(1), system(0));
  // What changes the prompt for another reason reads no file again
  runtime.refreshPrompt();
  await runtime.harness.run('third');
  assert.equal(system(2), system(0));
  await runtime.reloadIntegrations();
  await runtime.harness.run('fourth');
  assert.equal(system(3), system(0));
  assert.deepEqual(
    own(runtime).map((file) => file.content),
    ['RULES ONE'],
  );
  // The person asks for the files as they are now
  runtime.reloadInstructions();
  assert.deepEqual(
    own(runtime).map((file) => file.content),
    ['RULES TWO'],
  );
  await runtime.harness.run('fifth');
  assert.match(system(4), /RULES TWO/);
  assert.match(system(4), /note two/);
  assert.doesNotMatch(system(4), /RULES ONE|note one/);
});

test('a conversation that has said nothing yet reads the files with its first message', async (t) => {
  const { runtime, change, system } = fixture(t, [
    reply('one'),
    reply('two'),
    reply('three'),
  ]);
  assert.deepEqual(
    own(runtime).map((file) => file.content),
    ['RULES ONE'],
  );
  // Changed after Circle started and before anything was sent: nothing of the prompt is in a cache yet
  change('RULES TWO', 'note two');
  await runtime.harness.run('first');
  assert.match(system(0), /RULES TWO/);
  assert.match(system(0), /note two/);
  change('RULES THREE', 'note three');
  await runtime.harness.run('second');
  assert.equal(system(1), system(0));
  // The same for the conversation /new starts: it reads them when it first asks
  await runtime.newSession();
  change('RULES FOUR', 'note four');
  await runtime.harness.run('third');
  assert.match(system(2), /RULES FOUR/);
  assert.match(system(2), /note four/);
});

test('an instruction file the model writes in a turn does not change the prompt of that turn', async (t) => {
  const { workspace, runtime, system } = fixture(t, [
    {
      message: {
        id: 'writes',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'write-rules',
            name: 'write_file',
            args: { file_path: 'AGENTS.md', content: 'RULES THE MODEL WROTE' },
          },
        ],
      } as Message,
    },
    reply('done'),
    reply('next turn'),
  ]);
  await runtime.harness.run('rewrite the rules');
  assert.equal(
    readFileSync(join(workspace, 'AGENTS.md'), 'utf8'),
    'RULES THE MODEL WROTE',
  );
  // The step after the write, and the turn after it, are asked under the rules the conversation opened with
  assert.equal(system(1), system(0));
  await runtime.harness.run('again');
  assert.equal(system(2), system(0));
  assert.match(system(2), /RULES ONE/);
});

test('another conversation, another model and a summary each read the files again', async (t) => {
  const { home, runtime, change, system } = fixture(t, [
    reply('one'),
    reply(summaryOf('the summary')),
    reply('two'),
    reply('three'),
    reply('four'),
  ]);
  await runtime.harness.run('first');
  const opened = runtime.session.id;
  change('RULES TWO', 'note two');
  // A summary takes the place of the earlier messages: what follows it starts from the files as they are
  for (let index = 0; index < 8; index++)
    runtime.store.append(runtime.session.id, [
      {
        id: 'old-' + index,
        role: index % 2 ? 'assistant' : 'user',
        content: 'history ' + index,
      },
    ]);
  await runtime.compact('', new AbortController().signal);
  assert.ok(runtime.store.contextState(runtime.session.id).summary);
  // The summary itself was asked under the prompt the conversation had
  assert.match(system(1), /RULES ONE/);
  await runtime.harness.run('second');
  assert.match(system(2), /RULES TWO/);
  assert.match(system(2), /note two/);
  change('RULES THREE', 'note three');
  await runtime.newSession();
  await runtime.harness.run('third');
  assert.match(system(3), /RULES THREE/);
  change('RULES FOUR', 'note four');
  // Back in the first conversation: it is opened again, so it reads the files as they are
  await runtime.switchSession(opened);
  await runtime.harness.run('fourth');
  assert.match(system(4), /RULES FOUR/);
  change('RULES FIVE', 'note five');
  // Another model has another prompt: it is built from the files as they are. No request goes to it here.
  saveCredentials({ api_key: 'synthetic-test-key' }, home);
  runtime.setModel('another-model');
  assert.deepEqual(
    own(runtime).map((file) => file.content),
    ['RULES FIVE'],
  );
  assert.match(runtime.harness.system, /note five/);
});

test('a runtime without local context keeps no files, and reads them once it has it', async (t) => {
  const base = scratch(t),
    workspace = join(base, 'work'),
    home = join(base, 'data'),
    userHome = join(base, 'user');
  for (const folder of [workspace, home, userHome]) mkdirSync(folder);
  writeFileSync(join(workspace, 'AGENTS.md'), 'RULES ONE');
  const model = new ScriptedModel([reply('one'), reply('two')]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      userHome,
      settings: trustFolder(defaultSettings(), workspace),
      model,
      localContext: false,
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('first');
  assert.doesNotMatch(model.requests[0]!.system, /RULES ONE/);
  assert.deepEqual(runtime.loadedInstructions, []);
  // As when the folder is trusted while the conversation is open
  writeFileSync(join(workspace, 'AGENTS.md'), 'RULES TWO');
  runtime.options.localContext = true;
  await runtime.reloadIntegrations();
  await runtime.harness.run('second');
  assert.match(model.requests[1]!.system, /RULES TWO/);
});

test("a note of Circle's own before the first message does not start the conversation", async (t) => {
  const { runtime, change, system } = fixture(t, [reply('one'), reply('two')]);
  // The mode a session starts in leaves a note in the conversation: nothing has been sent yet
  runtime.setPlanMode(true);
  runtime.setPlanMode(false);
  assert.ok(runtime.store.messages(runtime.session.id).length > 0);
  runtime.refreshPrompt();
  change('RULES TWO', 'note two');
  await runtime.harness.run('first');
  assert.match(system(0), /RULES TWO/);
  assert.match(system(0), /note two/);
  change('RULES THREE', 'note three');
  await runtime.harness.run('second');
  assert.equal(system(1), system(0));
});

test('a conversation the person comes back to reads its files as they are, and one in the middle of a turn does not', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { runtime, model, change, system } = fixture(t, [
    reply('one'),
    reply('two'),
    async (request) => {
      await held;
      request.token('three');
      return {
        message: {
          id: 'three',
          role: 'assistant',
          content: 'three',
        } as Message,
        usage: emptyUsage(),
      };
    },
  ]);
  await runtime.harness.run('first');
  change('RULES TWO', 'note two');
  // As when another conversation was on screen in between
  runtime.reopened();
  await runtime.harness.run('second');
  assert.match(system(1), /RULES TWO/);
  // In the middle of a turn nothing is read: the turn goes on under the prompt it started with
  change('RULES THREE', 'note three');
  const running = runtime.harness.run('third');
  while (model.requests.length < 3)
    await new Promise((resolve) => setImmediate(resolve));
  runtime.reopened();
  assert.deepEqual(
    own(runtime).map((file) => file.content),
    ['RULES TWO'],
  );
  release();
  await running;
  assert.equal(system(2), system(1));
});

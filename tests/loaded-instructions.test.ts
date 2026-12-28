import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildSystemPrompt,
  type ContextInstruction,
} from '../src/system_prompt.js';
import { defaultRunOptions } from '../src/run_options.js';
import { readInstructions } from '../src/instruction_files.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import type { Message } from '../src/types.js';
import { scratch, cleanup, isolatedRuntimeOptions } from './helpers.js';
function fixture(t: test.TestContext) {
  const base = realpathSync(scratch(t)),
    repo = join(base, 'repo'),
    workspace = join(repo, 'src', 'feature'),
    home = join(base, 'home'),
    user = join(base, 'user');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(repo, '.git'));
  mkdirSync(home);
  mkdirSync(user);
  writeFileSync(join(base, 'AGENTS.md'), 'OUTSIDE REPOSITORY');
  writeFileSync(join(repo, 'AGENTS.md'), ' ROOT RULES \n');
  writeFileSync(join(repo, 'src', 'CLAUDE.md'), 'PARENT CLAUDE');
  writeFileSync(join(workspace, 'AGENTS.override.md'), 'OVERRIDE RULES');
  writeFileSync(join(workspace, 'AGENTS.md'), 'NESTED RULES');
  return { base, repo, workspace, home, user };
}
/** What the folders above the workspace hold, outermost first, as far up as the test's own folder. */
const above = (base: string, repo: string): ContextInstruction[] => [
  { path: join(base, 'AGENTS.md'), content: 'OUTSIDE REPOSITORY' },
  { path: join(repo, 'AGENTS.md'), content: 'ROOT RULES' },
  { path: join(repo, 'src', 'CLAUDE.md'), content: 'PARENT CLAUDE' },
];
function assertPromptCatalog(
  prompt: string,
  expected: readonly ContextInstruction[],
) {
  assert.deepEqual(
    [
      ...prompt.matchAll(
        /<project_instructions path="([^"]+)">\n([\s\S]*?)\n<\/project_instructions>/g,
      ),
    ].map(([, path, content]) => ({ path, content })),
    expected,
  );
}
test('prompt callback records exact included project context once, from the outermost folder down to the open one', (t) => {
  const { base, repo, workspace, home, user } = fixture(t);
  const calls: readonly ContextInstruction[][] = [];
  const captured: ContextInstruction[][] = calls as ContextInstruction[][];
  const prompt = buildSystemPrompt(
    workspace,
    'scripted-model',
    'openai',
    defaultRunOptions(),
    home,
    {
      // Up to the test's own folder: what a machine holds above it is not the test's
      instructions: readInstructions(workspace, home, false, user, {
        ceiling: base,
      }),
      onContextFiles: (files) => captured.push([...files]),
    },
  );
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0], [
    ...above(base, repo),
    { path: join(workspace, 'AGENTS.override.md'), content: 'OVERRIDE RULES' },
    { path: join(workspace, 'AGENTS.md'), content: 'NESTED RULES' },
  ]);
  assertPromptCatalog(prompt, captured[0]!);
  // Held to the open folder, as a runtime kept in its workspace is
  assert.deepEqual(
    readInstructions(workspace, home, false, user, {
      ancestors: false,
    }).files.map(([, content]) => content),
    ['OVERRIDE RULES', 'NESTED RULES'],
  );
});
test('disabled local context reports an empty catalog rather than discovered but unloaded files', (t) => {
  const { workspace, home } = fixture(t);
  let captured: readonly ContextInstruction[] | undefined;
  const run = defaultRunOptions();
  run.no_context_files = true;
  const prompt = buildSystemPrompt(
    workspace,
    'scripted-model',
    'openai',
    run,
    home,
    {
      onContextFiles: (files) => {
        captured = files;
      },
    },
  );
  assert.deepEqual(captured, []);
  assert.ok(!prompt.includes('NESTED RULES'));
  captured = undefined;
  buildSystemPrompt(
    workspace,
    'scripted-model',
    'openai',
    defaultRunOptions(),
    home,
    {
      localContext: false,
      onContextFiles: (files) => {
        captured = files;
      },
    },
  );
  assert.deepEqual(captured, []);
});
test('runtime catalog shows the files as they are until the first message, changes after it only when the conversation reads them again, and matches the next scripted model request', async (t) => {
  const { base, repo, workspace, home, user } = fixture(t);
  const model = new ScriptedModel([
    { message: { id: 'reply', role: 'assistant', content: 'ok' } as Message },
    {
      message: {
        id: 'after-delete',
        role: 'assistant',
        content: 'ok',
      } as Message,
    },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      userHome: user,
      settings: trustFolder(defaultSettings(), workspace),
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  const initial = runtime.loadedInstructions;
  // A runtime reads to the top of the file system: the test goes by what is in its own folder
  assert.deepEqual(
    initial.filter((file) => file.path.startsWith(base)),
    [
      ...above(base, repo),
      {
        path: join(runtime.options.workspace, 'AGENTS.override.md'),
        content: 'OVERRIDE RULES',
      },
      {
        path: join(runtime.options.workspace, 'AGENTS.md'),
        content: 'NESTED RULES',
      },
    ],
  );
  assertPromptCatalog(runtime.harness.system, initial);
  const leaf = join(workspace, 'AGENTS.md');
  writeFileSync(leaf, 'CHANGED AFTER BUILD');
  const newFile = join(workspace, 'CLAUDE.md');
  writeFileSync(newFile, 'NEW AFTER BUILD');
  // Keep the caller's alias spelling for actual input and writes. Runtime
  // catalogs identify the same sources with its native canonical workspace.
  const expectedLeaf = realpathSync.native(leaf);
  const expectedNewFile = realpathSync.native(newFile);
  assert.equal(runtime.options.workspace, realpathSync.native(workspace));
  assert.deepEqual(runtime.loadedInstructions, initial);
  initial[0]!.content = 'MUTATED GETTER';
  assert.notEqual(runtime.loadedInstructions[0]!.content, 'MUTATED GETTER');
  // The conversation has said nothing yet: a prompt built for it shows the files as they are
  runtime.refreshPrompt();
  assert.equal(
    runtime.loadedInstructions.find((file) => file.path === expectedLeaf)
      ?.content,
    'CHANGED AFTER BUILD',
  );
  assert.ok(
    runtime.loadedInstructions.some((file) => file.path === expectedNewFile),
  );
  await runtime.harness.run('verify instructions');
  assert.equal(model.requests.length, 1);
  const firstRequest = model.requests[0]!.system;
  assertPromptCatalog(firstRequest, runtime.loadedInstructions);
  assert.ok(firstRequest.includes('CHANGED AFTER BUILD'));
  assert.ok(firstRequest.includes('NEW AFTER BUILD'));
  unlinkSync(newFile);
  assert.ok(
    runtime.loadedInstructions.some((file) => file.path === expectedNewFile),
    'deletion does not rewrite the already-loaded prompt',
  );
  // From its first message on, a prompt built again for another reason reads no file
  runtime.refreshPrompt();
  assert.ok(
    runtime.loadedInstructions.some((file) => file.path === expectedNewFile),
    'a rebuild alone reads no file',
  );
  runtime.reloadInstructions();
  assert.ok(
    !runtime.loadedInstructions.some((file) => file.path === expectedNewFile),
  );
  await runtime.harness.run('verify instructions after deletion');
  assert.equal(model.requests.length, 2);
  assertPromptCatalog(model.requests[1]!.system, runtime.loadedInstructions);
  assert.ok(model.requests[1]!.system.includes('CHANGED AFTER BUILD'));
  assert.ok(!model.requests[1]!.system.includes('NEW AFTER BUILD'));
  assert.ok(model.requests[0]!.system.includes('NEW AFTER BUILD'));
});

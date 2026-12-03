import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileIdentity, memorySourcePaths } from '../src/memory_sources.js';
import { readInstructions } from '../src/instruction_files.js';
import { buildSystemPrompt } from '../src/system_prompt.js';
import { defaultRunOptions } from '../src/run_options.js';
import { scratch } from './helpers.js';
test('memory discovery follows account, personal and workspace priorities and excludes duplicate instruction identities', (t) => {
  const root = scratch(t);
  const workspace = join(root, 'project');
  const home = join(root, 'data');
  const user = join(root, 'user');
  for (const directory of [
    workspace,
    home,
    join(user, '.agents'),
    join(user, '.claude'),
    join(workspace, '.circle'),
  ])
    mkdirSync(directory, { recursive: true });
  const account = join(home, 'MEMORY.md');
  const personal = join(user, '.agents', 'AGENTS.md');
  const own = join(user, '.claude', 'CLAUDE.md');
  const project = join(workspace, 'AGENTS.md');
  const local = join(workspace, '.circle', 'AGENTS.md');
  for (const [path, content] of [
    [account, 'account memory'],
    [personal, 'personal instructions'],
    [own, 'own instructions'],
    [project, 'project instructions'],
    [local, 'nested instructions'],
  ])
    writeFileSync(path!, content!);
  assert.deepEqual(
    memorySourcePaths(workspace, home, user),
    [account, personal, own, project, local].map((path) => realpathSync(path)),
  );
  // In the prompt: your own files, the project's instruction files, the workspace's memory
  const read = readInstructions(workspace, home, false, user, {
    ceiling: workspace,
  });
  assert.ok(
    read.personal.indexOf('account memory') <
      read.personal.indexOf('personal instructions') &&
      read.personal.indexOf('personal instructions') <
        read.personal.indexOf('own instructions'),
    read.personal,
  );
  assert.deepEqual(
    read.files.map(([, text]) => text),
    ['project instructions'],
  );
  assert.ok(!read.memory.includes('project instructions'));
  assert.match(read.memory, /nested instructions/);
  const noContext = readInstructions(workspace, home, true, user, {
    ceiling: workspace,
  });
  assert.match(noContext.personal, /account memory/);
  assert.deepEqual(noContext.files, []);
  assert.ok(!(noContext.personal + noContext.memory).includes('instructions'));
});
test('real prompt assembly includes account memory once and no-context leaves MEMORY.md available', (t) => {
  const root = scratch(t);
  const workspace = join(root, 'project');
  const home = join(root, 'data');
  mkdirSync(workspace);
  mkdirSync(home);
  writeFileSync(
    join(workspace, 'AGENTS.md'),
    'unique project instruction marker',
  );
  writeFileSync(join(home, 'MEMORY.md'), 'unique account memory marker');
  const options = defaultRunOptions();
  const first = buildSystemPrompt(
    workspace,
    'test-model',
    'openai',
    options,
    home,
  );
  assert.equal(first.split('unique project instruction marker').length - 1, 1);
  assert.equal(first.split('unique account memory marker').length - 1, 1);
  assert.match(
    first,
    /Do not call read_file to discover instruction files \(AGENTS\.md, CLAUDE\.md, AGENTS\.override\.md, MEMORY\.md\)/,
  );
  options.no_context_files = true;
  const second = buildSystemPrompt(
    workspace,
    'test-model',
    'openai',
    options,
    home,
  );
  assert.ok(!second.includes('unique project instruction marker'));
  assert.match(second, /unique account memory marker/);
  assert.equal(second.includes('Do not call read_file to discover'), false);
});

test('an empty project still tells the model not to probe for missing instruction files', (t) => {
  const root = scratch(t);
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const prompt = buildSystemPrompt(
    workspace,
    'glm-5.3',
    'openai',
    defaultRunOptions(),
    join(root, 'data'),
    {
      // Up to the test's own folder, and a home of its own: what the machine holds is not the test's
      instructions: readInstructions(
        workspace,
        join(root, 'data'),
        false,
        join(root, 'user'),
        { ceiling: root },
      ),
    },
  );
  assert.match(
    prompt,
    /Do not call read_file to discover instruction files \(AGENTS\.md, CLAUDE\.md, AGENTS\.override\.md, MEMORY\.md\)\. Those of this folder and of the folders above it are already included in this prompt when they exist\. The instructions of a folder below it, and rules that hold for certain files, are given to you after the tool call that first reads or changes a file they hold for\./,
  );
  assert.equal(prompt.includes('<project_context>'), false);
  const withheld = buildSystemPrompt(
    workspace,
    'glm-5.3',
    'openai',
    defaultRunOptions(),
    join(root, 'data'),
    { localContext: false },
  );
  assert.equal(withheld.includes('Do not call read_file to discover'), false);
  assert.equal(withheld.includes('<project_context>'), false);
});

test('a file is known by its full 64-bit id, which a number would round on Windows', (t) => {
  const path = join(scratch(t), 'AGENTS.md');
  writeFileSync(path, 'instructions');
  const stat = statSync(path, { bigint: true });
  assert.equal(fileIdentity(path), `${stat.dev}:${stat.ino}`);
  // Two neighbouring Windows file ids, as numbers, are one value
  assert.equal(Number(0x0021000000001234n), Number(0x0021000000001235n));
  assert.notEqual(`${0x0021000000001234n}`, `${0x0021000000001235n}`);
});

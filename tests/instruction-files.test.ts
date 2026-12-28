import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import {
  discoverContextFiles,
  instructionExcluder,
  instructionBytes,
  instructionFolders,
  instructionSizeNotice,
  readInstructions,
} from '../src/instruction_files.js';
import {
  CONTEXT_FILE_CAP,
  readCapped,
  readCappedText,
  stripBlockComments,
} from '../src/memory_sources.js';
import { buildSystemPrompt } from '../src/system_prompt.js';
import { defaultRunOptions } from '../src/run_options.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import {
  defaultSettings,
  saveSettings,
  settingsForRun,
  trustFolder,
} from '../src/settings.js';
import type { ProcessConfinement } from '../src/confinement.js';
import { folderInventory } from '../src/tui/folder_inventory.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * A repository in a folder of its own, with a package in it that is the workspace: every kind of
 * instruction file in the repository, two in the package, one in the folder above both.
 */
function tree(t: test.TestContext) {
  const base = scratch(t),
    top = join(base, 'top'),
    repo = join(top, 'repo'),
    workspace = join(repo, 'pkg'),
    home = join(base, 'data'),
    user = join(base, 'user');
  for (const folder of [workspace, home, user])
    mkdirSync(folder, { recursive: true });
  write(join(top, 'AGENTS.md'), 'TOP');
  write(join(repo, 'AGENTS.override.md'), 'R-OVERRIDE');
  write(join(repo, 'AGENTS.md'), 'R-AGENTS');
  write(join(repo, 'CLAUDE.md'), 'R-CLAUDE');
  write(join(repo, '.claude', 'CLAUDE.md'), 'R-DOT-CLAUDE');
  write(join(repo, '.claude', 'AGENTS.md'), 'R-DOT-AGENTS');
  write(join(repo, 'CLAUDE.local.md'), 'R-LOCAL');
  write(join(workspace, 'CLAUDE.md'), 'P-CLAUDE');
  write(join(workspace, 'CLAUDE.local.md'), 'P-LOCAL');
  return { base, top, repo, workspace, home, user };
}

test('every folder above the workspace is read, outermost first, and in a folder the file for this machine comes last', (t) => {
  const { base, top, repo, workspace } = tree(t);
  assert.deepEqual(instructionFolders(workspace, base), [
    base,
    top,
    repo,
    workspace,
  ]);
  assert.deepEqual(
    discoverContextFiles(workspace, { ceiling: base }).map(([, text]) => text),
    [
      'TOP',
      'R-OVERRIDE',
      'R-AGENTS',
      'R-CLAUDE',
      'R-DOT-CLAUDE',
      'R-DOT-AGENTS',
      'R-LOCAL',
      'P-CLAUDE',
      'P-LOCAL',
    ],
  );
  // Held to the workspace: its own files alone
  assert.deepEqual(
    discoverContextFiles(workspace, { ceiling: workspace }).map(
      ([, text]) => text,
    ),
    ['P-CLAUDE', 'P-LOCAL'],
  );
  // Without a folder to stop at, and with one that is not above the workspace, to the top of the file system
  const root = parse(workspace).root;
  assert.equal(instructionFolders(workspace)[0], root);
  assert.equal(instructionFolders(workspace, join(base, 'elsewhere'))[0], root);
});

test('a file reached under two names goes in once, and one that is your own stays yours', (t) => {
  const { base, top, repo, workspace, home } = tree(t);
  try {
    symlinkSync(join(repo, 'AGENTS.md'), join(workspace, 'AGENTS.md'));
  } catch {
    t.skip('no symbolic links here');
    return;
  }
  const texts = discoverContextFiles(workspace, { ceiling: base }).map(
    ([, text]) => text,
  );
  assert.equal(texts.filter((text) => text === 'R-AGENTS').length, 1);
  // Your home is the folder above the repository: its file is read as yours, before the project's, and not again as a folder's
  write(join(top, '.claude', 'CLAUDE.md'), 'MINE');
  const read = readInstructions(workspace, home, false, top, { ceiling: base });
  assert.match(read.personal, /MINE/);
  assert.ok(!read.files.some(([, text]) => text === 'MINE'));
});

test('the prompt has your own files, then the project from the outside in, then the memory of the workspace, and -nc leaves the instructions out', (t) => {
  const { base, workspace, home, user } = tree(t);
  write(join(home, 'AGENTS.md'), 'DATA-FOLDER-RULES');
  write(join(user, '.claude', 'CLAUDE.md'), 'HOME-RULES');
  write(join(workspace, 'MEMORY.md'), '# Memory\n\n- workspace note\n');
  const prompt = (noContextFiles: boolean) => {
    const options = defaultRunOptions();
    options.no_context_files = noContextFiles;
    return buildSystemPrompt(workspace, 'scripted', 'openai', options, home, {
      userHome: user,
      instructions: readInstructions(workspace, home, noContextFiles, user, {
        ceiling: base,
      }),
    });
  };
  const all = prompt(false);
  const order = [
    'DATA-FOLDER-RULES',
    'HOME-RULES',
    '<project_context>',
    'TOP',
    'R-OVERRIDE',
    'R-LOCAL',
    'P-CLAUDE',
    'P-LOCAL',
    '</project_context>',
    'workspace note',
  ].map((text) => {
    const index = all.indexOf(text);
    assert.ok(index >= 0, text);
    return index;
  });
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  const without = prompt(true);
  for (const text of [
    'DATA-FOLDER-RULES',
    'HOME-RULES',
    'TOP',
    'R-DOT-CLAUDE',
    'R-LOCAL',
    'P-CLAUDE',
    'P-LOCAL',
    '<project_context>',
  ])
    assert.ok(!without.includes(text), text);
  assert.match(without, /workspace note/);
});

test('a session opened in a folder of a repository goes by the repository too, and one held to its workspace does not', async (t) => {
  const { workspace, home, user } = tree(t);
  const open = (confinement?: ProcessConfinement) => {
    const model = new ScriptedModel([
      { message: { id: 'one', role: 'assistant', content: 'ok' } },
    ]);
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace,
        home,
        userHome: user,
        settings: trustFolder(defaultSettings(), workspace),
        model,
        ...(confinement ? { confinement } : {}),
      }),
    );
    cleanup(t, () => runtime.close());
    return { model, runtime };
  };
  const free = open();
  await free.runtime.harness.run('hello');
  const system = free.model.requests[0]!.system;
  assert.ok(system.indexOf('R-AGENTS') >= 0);
  assert.ok(system.indexOf('R-AGENTS') < system.indexOf('P-CLAUDE'));
  assert.ok(system.indexOf('TOP') < system.indexOf('R-OVERRIDE'));
  // A runtime held to one member's workspace: nothing above it is read, whatever is there
  const held = open({
    scope: { read: [], write: [] },
    unavailable: () => undefined,
    assertAvailable: () => {},
    wrap: () => {
      throw new Error('no process is started here');
    },
  } as unknown as ProcessConfinement);
  assert.deepEqual(
    held.runtime.loadedInstructions.map((file) => file.content),
    ['P-CLAUDE', 'P-LOCAL'],
  );
});

test('what a folder brings lists the instruction files above it after its own, the nearest folder first', (t) => {
  const { workspace } = tree(t);
  write(join(workspace, 'MEMORY.md'), '# Memory\n');
  const names = folderInventory(workspace).find(
    (item) => item.kind === 'instructions',
  )!.names;
  assert.deepEqual(names.slice(0, 3), [
    'CLAUDE.md',
    'CLAUDE.local.md',
    'MEMORY.md',
  ]);
  const at = (path: string) => {
    const index = names.findIndex((name) => name.endsWith(path));
    assert.ok(index >= 3, `${path} in ${names.join(', ')}`);
    return index;
  };
  // Each named with its folder, since the name alone would be taken for the workspace's
  assert.ok(
    at(join('repo', 'AGENTS.override.md')) < at(join('repo', 'AGENTS.md')),
  );
  assert.ok(at(join('repo', 'CLAUDE.local.md')) < at(join('top', 'AGENTS.md')));
  assert.ok(names[at(join('top', 'AGENTS.md'))]!.length > 'AGENTS.md'.length);
});

test('a comment that begins a line is left out of an instruction file, and one in a line or in a code block stays', (t) => {
  const kept = (text: string) => stripBlockComments(text);
  assert.equal(
    kept('rule one\n<!-- for maintainers -->\nrule two'),
    'rule one\nrule two',
  );
  // Over several lines, with what follows it on its last line kept
  assert.equal(kept('a\n  <!-- one\ntwo\nthree --> after\nb'), 'a\n after\nb');
  assert.equal(kept('<!-- first -->\n<!-- second -->\nrule'), 'rule');
  // In the middle of a line it is part of the sentence
  assert.equal(kept('keep <!-- this --> here'), 'keep <!-- this --> here');
  // In a code block it is the example itself: either fence, and a longer one inside a shorter stays open
  for (const block of [
    '```html\n<!-- shown -->\n```',
    '~~~\n<!-- shown -->\n~~~',
    '````\n```\n<!-- shown -->\n```\n````',
    '    <!-- indented as code -->',
  ])
    assert.equal(kept(block), block);
  assert.equal(
    kept('```\n<!-- shown -->\n```\n<!-- gone -->\nrule'),
    '```\n<!-- shown -->\n```\nrule',
  );
  // Never closed: taking it out would take the rest of the file
  assert.equal(kept('rule\n<!-- open\nmore'), 'rule\n<!-- open\nmore');
  // Lines that end as Windows writes them, and a file that begins with a byte order mark
  assert.equal(kept('a\r\n<!-- x -->\r\nb'), 'a\r\nb');
  assert.equal(kept('a\r\n<!-- x --> after\r\nb'), 'a\r\n after\r\nb');
  // A code block in such a file is a code block all the same: what it shows stays, an opening
  // it shows takes nothing after it, and a comment after the block still goes
  for (const block of [
    '```html\r\n<!-- shown -->\r\n```\r\nrule',
    '~~~\r\n<!-- shown, never closed\r\n~~~\r\nrule\r\n',
  ])
    assert.equal(kept(block), block);
  assert.equal(
    kept('```\r\n<!-- shown -->\r\n```\r\n<!-- gone -->\r\nrule'),
    '```\r\n<!-- shown -->\r\n```\r\nrule',
  );
  assert.equal(kept('\uFEFF<!-- x -->\nrule'), 'rule');
  // In the prompt, and counted before the cap: comments alone do not cut a file short
  const base = scratch(t),
    file = join(base, 'AGENTS.md');
  write(
    file,
    `<!--\n${'note for people\n'.repeat(3000)}-->\nBUILD WITH make\n`,
  );
  assert.ok(
    Buffer.byteLength('note for people\n'.repeat(3000)) > CONTEXT_FILE_CAP,
  );
  assert.equal(readCappedText(file), 'BUILD WITH make');
  const prompt = buildSystemPrompt(
    base,
    'scripted',
    'openai',
    defaultRunOptions(),
    undefined,
    {
      instructions: readInstructions(
        base,
        undefined,
        false,
        join(base, 'user'),
        {
          ceiling: base,
        },
      ),
    },
  );
  assert.match(prompt, /BUILD WITH make/);
  assert.doesNotMatch(prompt, /note for people|truncated/);
  // No more than its start is read of a file, however large: here 64 bytes of 300
  const large = join(base, 'LARGE.md');
  write(large, 'x'.repeat(300));
  const start = readCapped(large, 64);
  assert.equal(start.truncated, true);
  assert.equal(start.bytes, 300);
  assert.match(start.text, /^x{64}\n\n\[truncated: /);
  assert.equal(readCapped(large).truncated, false);
  write(
    large,
    'Build.\n<!-- for maintainers\n' + 'note\n'.repeat(30) + '-->\nTest.',
  );
  const cutInComment = readCapped(large, 64);
  assert.equal(cutInComment.truncated, true);
  assert.match(cutInComment.text, /^Build\.\n\n\[truncated: /);
  assert.equal(readCapped(large).text, 'Build.\nTest.');
});

test('instructionExcludes leaves out the files whose whole path matches, your own and the workspace memory as well', async (t) => {
  const { base, top, repo, workspace, home, user } = tree(t);
  write(join(user, '.claude', 'CLAUDE.md'), 'HOME-RULES');
  write(join(workspace, 'MEMORY.md'), '# Memory\n\n- workspace note\n');
  const read = (patterns: string[]) => {
    const found = readInstructions(workspace, home, false, user, {
      ceiling: base,
      excluded: instructionExcluder(patterns),
    });
    return {
      texts: found.files.map(([, text]) => text),
      all:
        found.personal +
        found.files.map(([, text]) => text).join() +
        found.memory,
    };
  };
  // A folder above the workspace, by its whole path: the repository's stay
  assert.deepEqual(read([join(top, 'AGENTS.md')]).texts.slice(0, 2), [
    'R-OVERRIDE',
    'R-AGENTS',
  ]);
  // One star stays in a name, two cross folders
  assert.ok(!read(['**/repo/CLAUDE*.md']).all.includes('R-CLAUDE'));
  assert.ok(!read(['**/repo/CLAUDE*.md']).all.includes('R-LOCAL'));
  assert.ok(read(['**/repo/CLAUDE*.md']).all.includes('R-DOT-CLAUDE'));
  assert.ok(read(['**/repo/*.md']).all.includes('P-CLAUDE'));
  assert.deepEqual(read([join(repo, '**')]).texts, ['TOP']);
  // A pattern that is no whole path matches nothing
  assert.ok(read(['CLAUDE.md', 'repo/CLAUDE.md']).all.includes('R-CLAUDE'));
  // Your own file and the workspace's memory file are files like the others
  assert.ok(read([]).all.includes('HOME-RULES'));
  assert.ok(!read([join(user, '.claude', '*')]).all.includes('HOME-RULES'));
  assert.ok(!read(['**/pkg/MEMORY.md']).all.includes('workspace note'));
  // A link in the workspace to the repository's file. The file left out by its own path is not
  // read through the link either; the link left out by its path leaves the file where it is.
  let linked = true;
  try {
    symlinkSync(join(repo, 'AGENTS.md'), join(workspace, 'AGENTS.md'));
  } catch {
    linked = false;
  }
  if (linked) {
    assert.ok(!read([join(repo, 'AGENTS.md')]).all.includes('R-AGENTS'));
    assert.equal(
      read([join(workspace, 'AGENTS.md')]).texts.filter(
        (text) => text === 'R-AGENTS',
      ).length,
      1,
    );
    // A link whose own folder is the one left out goes with it, whatever it leads to
    assert.ok(
      !read([join(repo, 'AGENTS.md'), '**/pkg/**']).all.includes('R-AGENTS'),
    );
  }
  // A folder that is a link. Your own folder leads elsewhere: the file is left out by the name
  // it is looked for under. A pattern through a link to a folder above the workspace names the
  // files of that folder.
  let folders = true;
  try {
    mkdirSync(join(base, 'dotfiles'));
    write(join(base, 'dotfiles', 'CLAUDE.md'), 'LINKED-HOME-RULES');
    mkdirSync(join(base, 'other-user'));
    symlinkSync(join(base, 'dotfiles'), join(base, 'other-user', '.claude'));
    symlinkSync(top, join(base, 'alias'));
  } catch {
    folders = false;
  }
  if (folders) {
    const mine = (patterns: string[]) => {
      const found = readInstructions(
        workspace,
        home,
        false,
        join(base, 'other-user'),
        { ceiling: base, excluded: instructionExcluder(patterns) },
      );
      return found.personal + found.files.map(([, text]) => text).join();
    };
    assert.ok(mine([]).includes('LINKED-HOME-RULES'));
    assert.ok(
      !mine([join(base, 'other-user', '.claude', 'CLAUDE.md')]).includes(
        'LINKED-HOME-RULES',
      ),
    );
    assert.ok(
      !mine([join(base, 'dotfiles', '*.md')]).includes('LINKED-HOME-RULES'),
    );
    assert.ok(
      !mine([join(base, 'alias', 'repo', 'CLAUDE.md')]).includes('R-CLAUDE'),
    );
    assert.ok(!mine([join(base, 'alias', '**')]).includes('R-AGENTS'));
  }
  // As Windows writes and compares paths
  const windows = instructionExcluder(['C:\\Work\\**\\CLAUDE.md'], 'win32');
  assert.ok(windows('c:\\work\\repo\\pkg\\claude.md'));
  assert.ok(!windows('c:\\other\\CLAUDE.md'));
  // In a session: your setting and the project's own are both applied, and a reload reads the setting again
  const settings = trustFolder(defaultSettings(), workspace);
  settings.instructionExcludes = [join(top, 'AGENTS.md')];
  saveSettings(settings, home);
  write(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify({ instructionExcludes: ['**/repo/AGENTS.override.md'] }),
  );
  const run = settingsForRun(home, workspace);
  assert.deepEqual(run.problems, []);
  assert.deepEqual(run.settings.instructionExcludes, [
    join(top, 'AGENTS.md'),
    '**/repo/AGENTS.override.md',
  ]);
  const model = new ScriptedModel([
    { message: { id: 'one', role: 'assistant', content: 'ok' } },
    { message: { id: 'two', role: 'assistant', content: 'ok' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      userHome: user,
      settings: run.settings,
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.harness.run('hello');
  const first = model.requests[0]!.system;
  assert.ok(!first.includes('TOP') && !first.includes('R-OVERRIDE'), first);
  assert.match(first, /R-AGENTS/);
  write(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify({ instructionExcludes: ['**/repo/*.md'] }),
  );
  await runtime.reloadIntegrations();
  runtime.reloadInstructions();
  await runtime.harness.run('again');
  const second = model.requests[1]!.system;
  assert.ok(!second.includes('R-AGENTS') && !second.includes('R-LOCAL'));
  assert.match(second, /P-CLAUDE/);
});

test('a person is told once for a conversation of instruction files cut short or large together, and each file is listed with whose it is and its size', async (t) => {
  const { base, repo, workspace, home, user } = tree(t);
  write(join(repo, 'AGENTS.md'), 'r'.repeat(CONTEXT_FILE_CAP + 5000));
  write(join(user, '.claude', 'CLAUDE.md'), 'm'.repeat(CONTEXT_FILE_CAP));
  write(join(workspace, 'MEMORY.md'), '# Memory\n\n- workspace note\n');
  const loaded = readInstructions(workspace, home, false, user, {
    ceiling: base,
  }).loaded;
  // In the order of the prompt: yours, the project's from the outside in with the local file of a folder last, the workspace's memory
  assert.deepEqual(
    loaded.map((file) => [
      file.path.slice(base.length + 1),
      file.scope,
      file.truncated,
    ]),
    [
      [join('user', '.claude', 'CLAUDE.md'), 'user', false],
      [join('top', 'AGENTS.md'), 'project', false],
      [join('top', 'repo', 'AGENTS.override.md'), 'project', false],
      [join('top', 'repo', 'AGENTS.md'), 'project', true],
      [join('top', 'repo', 'CLAUDE.md'), 'project', false],
      [join('top', 'repo', '.claude', 'CLAUDE.md'), 'project', false],
      [join('top', 'repo', '.claude', 'AGENTS.md'), 'project', false],
      [join('top', 'repo', 'CLAUDE.local.md'), 'local', false],
      [join('top', 'repo', 'pkg', 'CLAUDE.md'), 'project', false],
      [join('top', 'repo', 'pkg', 'CLAUDE.local.md'), 'local', false],
      [join('top', 'repo', 'pkg', 'MEMORY.md'), 'project', false],
    ],
  );
  assert.equal(
    loaded.find((file) => file.truncated)!.bytes,
    CONTEXT_FILE_CAP + 5000,
  );
  const shown = (path: string) => path.slice(base.length + 1);
  // Two files at the cap or over it count as the cap each, and the small ones on top make it a lot
  const total = instructionBytes(loaded);
  assert.ok(total > 2 * CONTEXT_FILE_CAP && total < 2 * CONTEXT_FILE_CAP + 500);
  const bytes = total.toLocaleString('en-US');
  assert.equal(
    instructionSizeNotice(loaded, shown),
    `instruction file cut at 24,000 bytes: ${join('top', 'repo', 'AGENTS.md')} · instruction and memory files are ${bytes} bytes, sent with every request · /memory lists what was read`,
  );
  assert.match(
    instructionSizeNotice(loaded, shown, true)!,
    new RegExp(
      `^指令文件在 24,000 字节处截断：.*AGENTS\\.md · 指令和记忆文件共 ${bytes} 字节，每次请求都会带上 · 用 /memory 查看读入了什么$`,
    ),
  );
  // Nothing cut and not much together: nothing to tell
  assert.equal(
    instructionSizeNotice(loaded.filter((file) => file.bytes < 1000)),
    undefined,
  );
  assert.equal(
    instructionSizeNotice(
      loaded.filter((file) => file.truncated),
      shown,
    ),
    `instruction file cut at 24,000 bytes: ${join('top', 'repo', 'AGENTS.md')} · /memory lists what was read`,
  );
  // In a session: with the first step of a conversation, and not again in it
  const model = new ScriptedModel([
    { message: { id: 'one', role: 'assistant', content: 'ok' } },
    { message: { id: 'two', role: 'assistant', content: 'ok' } },
    { message: { id: 'three', role: 'assistant', content: 'ok' } },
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
  const told: string[] = [];
  runtime.bus.subscribe((event) => {
    if (typeof event.payload.instructions_notice === 'string')
      told.push(event.payload.instructions_notice);
  });
  assert.ok(runtime.loadedInstructionFiles.some((file) => file.truncated));
  await runtime.harness.run('first');
  assert.equal(told.length, 1);
  assert.match(
    told[0]!,
    /^instruction file cut at 24,000 bytes: .*AGENTS\.md · /,
  );
  await runtime.harness.run('second');
  assert.equal(told.length, 1);
  // Another conversation is told for itself
  await runtime.newSession();
  await runtime.harness.run('third');
  assert.equal(told.length, 2);
});

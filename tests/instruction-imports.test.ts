import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  instructionExcluder,
  readInstructions,
} from '../src/instruction_files.js';
import {
  credentialFileName,
  localRealPath,
  networkPath,
  shareRoot,
  type LinkReader,
} from '../src/instruction_access.js';
import { importPaths } from '../src/instruction_imports.js';
import { buildSystemPrompt } from '../src/system_prompt.js';
import { defaultRunOptions } from '../src/run_options.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { externalImportsChoice } from '../src/project_choices.js';
import { cleanup, scratch } from './helpers.js';

function write(path: string, text: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A workspace in a folder of the test's own, with a data folder and a home beside it. */
function tree(t: test.TestContext) {
  const base = scratch(t),
    workspace = join(base, 'work'),
    home = join(base, 'data'),
    user = join(base, 'user');
  for (const folder of [workspace, home, user]) mkdirSync(folder);
  const read = (
    options: Parameters<typeof readInstructions>[4] = {},
    noContextFiles = false,
  ) =>
    readInstructions(workspace, home, noContextFiles, user, {
      ceiling: base,
      ...options,
    });
  /** What is in the prompt, each file by its path under the test's folder. */
  const files = (options: Parameters<typeof readInstructions>[4] = {}) =>
    read(options).loaded.map((file) => file.path.slice(base.length + 1));
  return { base, workspace, home, user, read, files };
}

test('an import is @path where it begins a word, outside code, and a space in it is written with a backslash', () => {
  assert.deepEqual(
    importPaths(
      [
        'See @README for the overview and @package.json for the commands.',
        '- git workflow @docs/git-instructions.md',
        '@~/.notes/mine.md',
        '- API conventions @Design\\ Docs/api-conventions.md',
      ].join('\n'),
    ),
    [
      'README',
      'package.json',
      'docs/git-instructions.md',
      '~/.notes/mine.md',
      'Design Docs/api-conventions.md',
    ],
  );
  // Not an import: inside a word, in quotes, in a code span, in a fenced block
  assert.deepEqual(
    importPaths(
      [
        'mail someone@example.com',
        'a "@quoted" path and @"another one"',
        'write `@README` to keep it as text, or ``a `tick` and @inside``',
        '```',
        '@in-a-block.md',
        '```',
        '~~~text',
        '@in-another.md',
        '~~~',
        '    @indented-is-read.md',
      ].join('\r\n'),
    ),
    ['indented-is-read.md'],
  );
  // A code span ends at a run of backticks as long as the one it began with; a run that
  // nothing closes is text, and what follows it is read
  assert.deepEqual(
    importPaths(
      [
        '``` not a fence here ``` then @after-span.md',
        'x `` a ` @inside-two ` b `` @after-two.md',
        'an unclosed `` run and @after-unclosed.md',
        'a lone ` tick and @after-tick.md',
      ]
        .map((line) => '- ' + line)
        .join('\n'),
    ),
    ['after-span.md', 'after-two.md', 'after-unclosed.md', 'after-tick.md'],
  );
  // A line of nothing but backticks, as long as a file may be, is read as fast as any other
  assert.deepEqual(importPaths('- ' + '`'.repeat(24_000) + ' x @end.md'), [
    'end.md',
  ]);
  assert.deepEqual(
    importPaths(
      '- ' +
        Array.from({ length: 200 }, (_, index) => '`'.repeat(index + 1)).join(
          ' x ',
        ) +
        ' @last.md',
    ),
    ['last.md'],
  );
  // A path on another machine is never looked at
  assert.equal(networkPath('\\\\host\\share\\rules.md', 'win32'), true);
  assert.equal(networkPath('//host/share/rules.md', 'win32'), true);
  assert.equal(networkPath('\\\\?\\UNC\\host\\share\\a.md', 'win32'), true);
  assert.equal(networkPath('docs\\rules.md', 'win32'), false);
  assert.equal(networkPath('C:\\work\\rules.md', 'win32'), false);
  // On this machine, whatever its two slashes look like
  assert.equal(networkPath('\\\\wsl$\\Ubuntu\\home\\a.md', 'win32'), false);
  assert.equal(networkPath('\\\\?\\C:\\work\\a.md', 'win32'), false);
  assert.equal(networkPath('//host/share/rules.md', 'linux'), false);
  assert.equal(networkPath('/net/host/rules.md', 'linux'), true);
  assert.equal(networkPath('/Network/Servers/host/rules.md', 'darwin'), true);
  assert.equal(networkPath('/network/rules.md', 'linux'), false);
  assert.equal(networkPath('/nettle/rules.md', 'linux'), false);
  assert.equal(credentialFileName('C:\\work\\.ENV', 'win32'), true);
  assert.equal(credentialFileName('/work/.env', 'linux'), true);
  assert.equal(credentialFileName('/work/env.md', 'linux'), false);
});

/** A file system of the test's own: its links by name, and the names that exist. */
function fakeDisk(
  links: Record<string, string>,
  names: string[],
): LinkReader & { looked: string[] } {
  const looked: string[] = [];
  return {
    looked,
    lstat: (path) => {
      looked.push(path);
      if (path in links) return { link: true };
      return names.includes(path) ? { link: false } : undefined;
    },
    readlink: (path) => links[path]!,
  };
}

test('where a path leads is found one name at a time, and nothing on the way is looked at on another machine', () => {
  // A link to a file here, a link through a link, and links that lead away
  const fs = fakeDisk(
    {
      '/work/local.md': 'docs/real.md',
      '/work/chain.md': '/work/local.md',
      '/work/away.md': '/net/host/rules.md',
      '/work/via': '/net/host/share',
      '/work/far.md': '/work/away.md',
      '/work/loop': '/work/loop',
    },
    ['/work', '/work/docs', '/work/docs/real.md', '/work/plain.md'],
  );
  const walk = (path: string, from?: string) =>
    localRealPath(path, { platform: 'linux', fs, ...(from ? { from } : {}) });
  // Where it leads, and whether a link was on the way
  assert.deepEqual(walk('/work/plain.md'), {
    real: '/work/plain.md',
    linked: false,
  });
  assert.deepEqual(walk('/work/local.md'), {
    real: '/work/docs/real.md',
    linked: true,
  });
  assert.deepEqual(walk('/work/chain.md'), {
    real: '/work/docs/real.md',
    linked: true,
  });
  assert.deepEqual(walk('/work/missing.md'), { missing: true });
  assert.deepEqual(walk('/work/loop'), { missing: true });
  // A file link, a folder link in the middle of a path, and a link to such a link
  assert.deepEqual(walk('/work/away.md'), { network: true });
  assert.deepEqual(walk('/work/via/d.md'), { network: true });
  assert.deepEqual(walk('/work/far.md'), { network: true });
  // Written with dots that lead there, or written there outright
  assert.deepEqual(walk('/work/../net/host/b.md'), { network: true });
  assert.deepEqual(walk('/Network/Servers/host/c.md'), { network: true });
  // Nothing under /net or /Network was ever asked of the disk
  assert.deepEqual(
    fs.looked.filter((path) => /^\/(net|Network)\b/.test(path)),
    [],
  );
  // From a folder known to be where it says, only the names below it are looked at
  fs.looked.length = 0;
  assert.deepEqual(walk('/work/docs/real.md', '/work'), {
    real: '/work/docs/real.md',
    linked: false,
  });
  assert.deepEqual(fs.looked, ['/work/docs', '/work/docs/real.md']);
  // A person who works on a share is read there; another share is another machine
  const shared = fakeDisk({ '/net/host/ws/link.md': '/net/other/x.md' }, [
    '/net',
    '/net/host',
    '/net/host/ws',
    '/net/host/ws/a.md',
  ]);
  assert.deepEqual(
    localRealPath('/net/host/ws/a.md', {
      platform: 'linux',
      fs: shared,
      trusted: '/net/host/ws',
    }),
    { real: '/net/host/ws/a.md', linked: false },
  );
  assert.deepEqual(
    localRealPath('/net/host/ws/link.md', {
      platform: 'linux',
      fs: shared,
      trusted: '/net/host/ws',
    }),
    { network: true },
  );
  // Every name is asked about before it is looked at, wherever the walk came from: a link to
  // the top of the disk does not make the names after it this machine's
  const top = fakeDisk({ '/Volumes/Macintosh HD': '/', '/work/root': '/' }, [
    '/Volumes',
    '/work',
    '/net',
    '/net/host',
    '/net/host/export',
  ]);
  for (const path of [
    '/Volumes/Macintosh HD/net/host/export/x.md',
    '/work/root/net/host/export/x.md',
  ])
    assert.deepEqual(
      localRealPath(path, { platform: 'linux', fs: top }),
      { network: true },
      path,
    );
  assert.deepEqual(
    top.looked.filter((path) => path.startsWith('/net')),
    [],
  );
  // From a folder on a share, the folders above it are not asked for other hosts by name:
  // `/net/AGENTS.md` would be a lookup of a machine called AGENTS.md
  const onShare = fakeDisk({}, [
    '/net',
    '/net/host',
    '/net/host/share',
    '/net/host/share/AGENTS.md',
  ]);
  const trusted = '/net/host/share/proj';
  assert.deepEqual(
    localRealPath('/net/AGENTS.md', {
      platform: 'linux',
      fs: onShare,
      from: '/net',
      trusted,
    }),
    { network: true },
  );
  assert.deepEqual(
    localRealPath('/net/host/share/AGENTS.md', {
      platform: 'linux',
      fs: onShare,
      from: '/net/host/share',
      trusted,
    }),
    { real: '/net/host/share/AGENTS.md', linked: false },
  );
  assert.deepEqual(onShare.looked, ['/net/host/share/AGENTS.md']);
  // The same places under the names macOS also has for them, in any case of letters; under
  // `/Network/Servers` each host is a machine of its own
  for (const path of [
    '/NET/host/a.md',
    '/System/Volumes/Data/net/host/a.md',
    '/System/Volumes/Data/Network/Servers/host/a.md',
    '/network/servers/host/a.md',
  ])
    assert.equal(networkPath(path, 'darwin'), true, path);
  assert.equal(networkPath('/NET/host/a.md', 'linux'), false);
  assert.equal(
    networkPath('/System/Volumes/Data/Users/me/a.md', 'darwin'),
    false,
  );
  assert.notEqual(
    shareRoot('/Network/Servers/one/a.md', 'darwin'),
    shareRoot('/Network/Servers/two/a.md', 'darwin'),
  );
  assert.deepEqual(
    localRealPath('/Network/Servers/two/a.md', {
      platform: 'darwin',
      fs: fakeDisk({}, []),
      trusted: '/Network/Servers/one/Users/me/work',
    }),
    { network: true },
  );
  // A person whose home is on a share, working in a folder of this machine: their own files
  // there are theirs
  const home = fakeDisk({}, [
    '/Network',
    '/Network/Servers',
    '/Network/Servers/srv',
    '/Network/Servers/srv/Users',
    '/Network/Servers/srv/Users/me',
    '/Network/Servers/srv/Users/me/.claude',
    '/Network/Servers/srv/Users/me/.claude/CLAUDE.md',
  ]);
  assert.ok(
    'real' in
      localRealPath('/Network/Servers/srv/Users/me/.claude/CLAUDE.md', {
        platform: 'darwin',
        fs: home,
        trusted: ['/Users/Shared/proj', '/Network/Servers/srv/Users/me'],
      }),
  );
  // Windows: a share by any of its names, and what only looks like one
  const windows = fakeDisk(
    {
      'C:\\work\\away.md': '\\\\host\\share\\rules.md',
      'C:\\work\\odd.md': '\\\\?\\GLOBALROOT\\Device\\Mup\\host\\share\\a.md',
      'C:\\work\\long.md': '\\\\?\\C:\\work\\plain.md',
    },
    ['C:\\work', 'C:\\work\\plain.md'],
  );
  const onWindows = (path: string) =>
    localRealPath(path, { platform: 'win32', fs: windows });
  assert.deepEqual(onWindows('C:\\work\\away.md'), { network: true });
  assert.deepEqual(onWindows('C:\\work\\odd.md'), { network: true });
  assert.deepEqual(onWindows('\\\\host\\share\\a.md'), { network: true });
  assert.ok('real' in onWindows('C:\\work\\plain.md'));
  assert.equal(
    networkPath('\\\\?\\GLOBALROOT\\Device\\Mup\\host\\share\\a.md', 'win32'),
    true,
  );
  assert.equal(networkPath('\\\\.\\pipe\\x', 'win32'), true);
});

test('a file an instruction file imports is read with it, from the folder of the file that names it, four times over at most', (t) => {
  const { workspace, files, read } = tree(t);
  write(
    join(workspace, 'CLAUDE.md'),
    'RULES\nSee @docs/style.md, and @AGENTS.md too.\n@missing.md @docs @docs/pic.bin @.env @docs/keys.md @docs/mine.txt\n',
  );
  write(join(workspace, 'AGENTS.md'), 'SHARED RULES');
  write(join(workspace, 'docs', 'style.md'), 'STYLE\n@more/one.md\n');
  // From the folder of the file that names it, not from the workspace
  write(join(workspace, 'docs', 'more', 'one.md'), 'ONE @two.md');
  write(join(workspace, 'docs', 'more', 'two.md'), 'TWO @three.md');
  write(join(workspace, 'docs', 'more', 'three.md'), 'THREE @four.md');
  write(join(workspace, 'docs', 'more', 'four.md'), 'FOUR @../style.md');
  // Not text, and a credential file: neither goes into a prompt because a file names it
  write(join(workspace, 'docs', 'pic.bin'), Buffer.from([1, 0, 2, 0]));
  write(join(workspace, '.env'), 'KEY=secret-value');
  // A credential file is one under whatever name a link gives it
  try {
    symlinkSync(join(workspace, '.env'), join(workspace, 'docs', 'keys.md'));
  } catch {
    /* No links for this account, as on Windows without the right to make them. */
  }
  // And a name the person added to the list is one too, where the runtime's check is given
  write(join(workspace, 'docs', 'mine.txt'), 'MY OWN SECRET');
  assert.deepEqual(
    files({
      credential: (path) =>
        credentialFileName(path) || path.endsWith('mine.txt'),
    }),
    [
      join('work', 'AGENTS.md'),
      join('work', 'CLAUDE.md'),
      join('work', 'docs', 'style.md'),
      join('work', 'docs', 'more', 'one.md'),
      join('work', 'docs', 'more', 'two.md'),
      join('work', 'docs', 'more', 'three.md'),
    ],
  );
  write(join(workspace, 'docs', 'mine.txt'), Buffer.from([0]));
  assert.deepEqual(files(), [
    join('work', 'AGENTS.md'),
    join('work', 'CLAUDE.md'),
    // After the file that imports it, and what it imports after it. The shared file is in the
    // prompt already, and is not put in a second time. A sentence's comma is not the path's.
    join('work', 'docs', 'style.md'),
    join('work', 'docs', 'more', 'one.md'),
    join('work', 'docs', 'more', 'two.md'),
    join('work', 'docs', 'more', 'three.md'),
    // The fourth from the instruction file is the last: what it imports is not read, and a file
    // that leads back to one already read ends there
  ]);
  const loaded = read().loaded;
  assert.deepEqual(
    loaded.map((file) => file.parent?.slice(workspace.length + 1)),
    [
      undefined,
      undefined,
      'CLAUDE.md',
      join('docs', 'style.md'),
      join('docs', 'more', 'one.md'),
      join('docs', 'more', 'two.md'),
    ],
  );
  assert.ok(loaded.every((file) => file.scope === 'project'));
  const all = read()
    .files.map(([, text]) => text)
    .join('\n');
  assert.doesNotMatch(all, /secret-value|FOUR/);
  // In the prompt: one section for each file, the imported after the one that names them
  const prompt = buildSystemPrompt(
    workspace,
    'scripted',
    'openai',
    defaultRunOptions(),
    undefined,
    { instructions: read() },
  );
  const at = (text: string) => {
    const index = prompt.indexOf(text);
    assert.ok(index >= 0, text);
    return index;
  };
  assert.ok(at('SHARED RULES') < at('RULES\nSee'));
  assert.ok(at('RULES\nSee') < at('STYLE'));
  assert.ok(at('STYLE') < at('THREE'));
  assert.equal(prompt.split('SHARED RULES').length - 1, 1);
  assert.match(
    prompt,
    new RegExp(`<project_instructions path="[^"]*${'style.md'}">\\nSTYLE`),
  );
});

test("a project's file imports from outside the workspace only when the person said it may; a file of your own imports from anywhere", (t) => {
  const { base, workspace, user, read, files } = tree(t);
  write(join(user, 'team.md'), 'TEAM NOTES');
  write(join(base, 'beside.md'), 'BESIDE THE WORKSPACE');
  write(
    join(workspace, 'CLAUDE.md'),
    `PROJECT\n- @~/team.md\n- @../beside.md\n- @inside.md\n`,
  );
  write(join(workspace, 'inside.md'), 'INSIDE');
  // Your own file, which nobody else wrote: it imports without a question
  write(join(user, '.claude', 'CLAUDE.md'), 'MINE @~/mine-too.md');
  write(join(user, 'mine-too.md'), 'MINE TOO');
  assert.deepEqual(files(), [
    join('user', '.claude', 'CLAUDE.md'),
    join('user', 'mine-too.md'),
    join('work', 'CLAUDE.md'),
    join('work', 'inside.md'),
  ]);
  // What was not read is named, to be asked about, with where it is
  assert.deepEqual(read().held, [
    { path: join(user, 'team.md'), real: join(user, 'team.md') },
    { path: join(base, 'beside.md'), real: join(base, 'beside.md') },
  ]);
  assert.deepEqual(read({ externalImports: false }).held.length, 2);
  // With the person's yes for this project they are read, and nothing is left to ask
  assert.deepEqual(files({ externalImports: true }), [
    join('user', '.claude', 'CLAUDE.md'),
    join('user', 'mine-too.md'),
    join('work', 'CLAUDE.md'),
    join('user', 'team.md'),
    join('beside.md'),
    join('work', 'inside.md'),
  ]);
  assert.deepEqual(read({ externalImports: true }).held, []);
  assert.equal(
    read({ externalImports: true }).loaded.find((file) =>
      file.path.endsWith('mine-too.md'),
    )!.scope,
    'user',
  );
  // A file the settings leave out is not read because another names it, and with instruction
  // files left out of a run nothing is imported
  assert.ok(
    !files({
      excluded: instructionExcluder(['**/inside.md']),
    }).includes(join('work', 'inside.md')),
  );
  assert.deepEqual(read({}, true).loaded, []);
});

test('the person is asked once whether a project may import from outside it, and the answer is kept for the project', async (t) => {
  const { workspace, home, user } = tree(t);
  write(join(user, 'team.md'), 'TEAM NOTES');
  write(join(workspace, 'CLAUDE.md'), 'PROJECT\n- @~/team.md\n');
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const open = (
    answer: string | undefined,
    options: Partial<ConstructorParameters<typeof AgentRuntime>[0]> = {},
  ) => {
    const asked: string[] = [];
    const model = new ScriptedModel([
      { message: { id: 'one', role: 'assistant', content: 'ok' } },
      { message: { id: 'two', role: 'assistant', content: 'ok' } },
    ]);
    const runtime = new AgentRuntime({
      workspace,
      home,
      userHome: user,
      instructionCeiling: dirname(workspace),
      settings: loadSettings(home),
      model,
      question: async (args) => {
        asked.push(JSON.stringify(args));
        return answer === undefined ? '' : JSON.stringify([[answer]]);
      },
      ...options,
    });
    cleanup(t, () => runtime.close());
    return { asked, model, runtime };
  };
  const choice = () => externalImportsChoice(loadSettings(home), workspace);
  // Nobody there to answer: nothing is asked, and nothing from outside is read
  const unattended = open('read them', { headless: true });
  await unattended.runtime.harness.run('hello');
  assert.deepEqual(unattended.asked, []);
  assert.doesNotMatch(unattended.model.requests[0]!.system, /TEAM NOTES/);
  assert.equal(choice(), undefined);
  // The panel closed without an answer: nothing is decided
  const closed = open(undefined);
  await closed.runtime.harness.run('hello');
  assert.equal(closed.asked.length, 1);
  assert.equal(choice(), undefined);
  // Words of the person's own in place of a choice decide nothing either
  const said = open('maybe later');
  await said.runtime.harness.run('hello');
  assert.equal(said.asked.length, 1);
  assert.equal(choice(), undefined);
  // Yes: kept for the project, and from the next turn on the file is read
  const agreed = open('read them');
  await agreed.runtime.harness.run('hello');
  assert.equal(agreed.asked.length, 1);
  // The files are named as the person reads them, each on a line of its own
  assert.match(agreed.asked[0]!, /team\.md/);
  assert.equal(choice(), true);
  await agreed.runtime.harness.run('again');
  assert.equal(agreed.asked.length, 1);
  assert.match(agreed.model.requests[1]!.system, /TEAM NOTES/);
  // Another session of the project reads it without asking
  const later = open('leave them out');
  await later.runtime.harness.run('hello');
  assert.deepEqual(later.asked, []);
  assert.match(later.model.requests[0]!.system, /TEAM NOTES/);
});

test('a no for imports from outside the project is kept too, and is not asked about again', async (t) => {
  const { workspace, home, user } = tree(t);
  write(join(user, 'team.md'), 'TEAM NOTES');
  write(join(workspace, 'CLAUDE.md'), 'PROJECT\n- @~/team.md\n');
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const asked: string[] = [];
  const open = () => {
    const model = new ScriptedModel([
      { message: { id: 'one', role: 'assistant', content: 'ok' } },
      { message: { id: 'two', role: 'assistant', content: 'ok' } },
    ]);
    const runtime = new AgentRuntime({
      workspace,
      home,
      userHome: user,
      instructionCeiling: dirname(workspace),
      settings: loadSettings(home),
      model,
      question: async (args) => {
        asked.push(JSON.stringify(args));
        return JSON.stringify([['leave them out']]);
      },
    });
    cleanup(t, () => runtime.close());
    return { model, runtime };
  };
  const first = open();
  await first.runtime.harness.run('hello');
  await first.runtime.harness.run('again');
  assert.equal(asked.length, 1);
  assert.equal(externalImportsChoice(loadSettings(home), workspace), false);
  assert.doesNotMatch(first.model.requests[1]!.system, /TEAM NOTES/);
  const second = open();
  await second.runtime.harness.run('hello');
  assert.equal(asked.length, 1);
  assert.doesNotMatch(second.model.requests[0]!.system, /TEAM NOTES/);
});

test('the question is in the language of the window that shows it, and its answer is read in that language', async (t) => {
  const { workspace, home, user } = tree(t);
  write(join(user, 'team.md'), 'TEAM NOTES');
  write(join(workspace, 'CLAUDE.md'), 'PROJECT\n- @~/team.md\n');
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const before = {
    CIRCLE_DESKTOP_RUNTIME_HOME: process.env.CIRCLE_DESKTOP_RUNTIME_HOME,
    LANGUAGE: process.env.LANGUAGE,
    LC_ALL: process.env.LC_ALL,
    LANG: process.env.LANG,
  };
  t.after(() => {
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  // As the desktop starts its runtime when its interface is Chinese
  process.env.CIRCLE_DESKTOP_RUNTIME_HOME = home;
  process.env.LANGUAGE = 'zh_CN';
  const asked: { question: string; labels: string[] }[] = [];
  const model = new ScriptedModel([
    { message: { id: 'one', role: 'assistant', content: 'ok' } },
    { message: { id: 'two', role: 'assistant', content: 'ok' } },
  ]);
  const runtime = new AgentRuntime({
    workspace,
    home,
    userHome: user,
    instructionCeiling: dirname(workspace),
    settings: loadSettings(home),
    model,
    question: async (args) => {
      const first = (
        args as {
          questions: { question: string; options: { label: string }[] }[];
        }
      ).questions[0]!;
      asked.push({
        question: first.question,
        labels: first.options.map((option) => option.label),
      });
      return JSON.stringify([[first.options[0]!.label]]);
    },
  });
  cleanup(t, () => runtime.close());
  await runtime.harness.run('hello');
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.question, /项目文件夹以外的文件：\n {2}.*team\.md\n/);
  assert.deepEqual(asked[0]!.labels, ['读入', '不读入']);
  assert.equal(externalImportsChoice(loadSettings(home), workspace), true);
  await runtime.harness.run('again');
  assert.match(model.requests[1]!.system, /TEAM NOTES/);
});

test('a file is an instruction file by the name it was found under: a run without instruction files leaves a link of that name out, and a file of your own that is a link still imports', (t) => {
  const { workspace, user, read } = tree(t);
  write(join(workspace, 'docs', 'agent-notes.md'), 'PROJECT NOTES');
  write(join(user, 'dotfiles', 'claude-global.md'), 'MINE @~/mine-too.md');
  write(join(user, 'mine-too.md'), 'MINE TOO');
  mkdirSync(join(user, '.claude'), { recursive: true });
  try {
    symlinkSync(
      join(workspace, 'docs', 'agent-notes.md'),
      join(workspace, 'AGENTS.md'),
    );
    symlinkSync(
      join(user, 'dotfiles', 'claude-global.md'),
      join(user, '.claude', 'CLAUDE.md'),
    );
  } catch {
    return t.skip('this account cannot make links');
  }
  const everything = (snapshot: ReturnType<typeof read>) =>
    snapshot.personal +
    snapshot.memory +
    snapshot.files.map(([, text]) => text).join('\n');
  // Your own file, kept elsewhere: read with what it imports
  assert.match(everything(read()), /MINE @/);
  assert.match(everything(read()), /MINE TOO/);
  assert.match(everything(read()), /PROJECT NOTES/);
  // `-nc`: every instruction file is left out, whatever the file a link of that name leads
  // to is called
  assert.equal(everything(read({}, true)), '');
});

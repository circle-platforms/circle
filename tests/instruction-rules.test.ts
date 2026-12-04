import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import {
  instructionExcluder,
  readInstructions,
} from '../src/instruction_files.js';
import {
  listRuleFiles,
  readRule,
  rulePaths,
} from '../src/instruction_rules.js';
import {
  expandBraces,
  expandRulePatterns,
  ruleMatcher,
} from '../src/path_glob.js';
import { stripBlockComments } from '../src/memory_sources.js';
import { defaultRunOptions } from '../src/run_options.js';
import { AgentRuntime } from '../src/runtime.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { buildSystemPrompt } from '../src/system_prompt.js';
import { ScriptedModel } from '../src/testing.js';
import { folderInventory } from '../src/tui/folder_inventory.js';
import { cleanup, scratch } from './helpers.js';

test("a rule's pattern holds at any depth without a slash, from the rule's folder with one", () => {
  const matches = (pattern: string, path: string, platform = 'linux') =>
    ruleMatcher([pattern], platform as NodeJS.Platform)(path);
  // The documented five
  assert.equal(matches('**/*.ts', 'a.ts'), true);
  assert.equal(matches('**/*.ts', 'src/deep/a.ts'), true);
  assert.equal(matches('**/*.ts', 'src/a.tsx'), false);
  assert.equal(matches('src/**/*', 'src/a.ts'), true);
  assert.equal(matches('src/**/*', 'src/deep/er/a.ts'), true);
  assert.equal(matches('src/**/*', 'lib/src/a.ts'), false);
  assert.equal(matches('*.md', 'README.md'), true);
  assert.equal(matches('*.md', 'docs/deep/notes.md'), true);
  assert.equal(matches('/*.md', 'README.md'), true);
  assert.equal(matches('/*.md', 'docs/notes.md'), false);
  assert.equal(matches('src/components/*.tsx', 'src/components/a.tsx'), true);
  assert.equal(
    matches('src/components/*.tsx', 'src/components/x/a.tsx'),
    false,
  );
  assert.equal(
    matches('src/components/*.tsx', 'lib/src/components/a.tsx'),
    false,
  );
  // A folder a pattern names holds everything under it
  assert.equal(matches('src/api', 'src/api/routes/a.ts'), true);
  assert.equal(matches('src/api/', 'src/api/a.ts'), true);
  assert.equal(matches('src/api/', 'src/api'), false);
  assert.equal(matches('tests', 'packages/a/tests/unit/a.test.ts'), true);
  assert.equal(matches('src/api/**', 'src/api/a.ts'), true);
  assert.equal(matches('src/api/**', 'src/apix/a.ts'), false);
  // One character, and one of several
  assert.equal(matches('a?.ts', 'ab.ts'), true);
  assert.equal(matches('a?.ts', 'a/.ts'), false);
  assert.equal(matches('file[0-9].txt', 'file7.txt'), true);
  assert.equal(matches('file[0-9].txt', 'filex.txt'), false);
  assert.equal(matches('file[!0-9].txt', 'filex.txt'), true);
  assert.equal(matches('file[!0-9].txt', 'file7.txt'), false);
  assert.equal(matches('[]a].txt', '].txt'), true);
  // A `[` that is no bracket expression matches nothing; written with a backslash it is itself
  assert.equal(matches('photos [2024/**', 'photos [2024/a.jpg'), false);
  assert.equal(matches('photos \\[2024/**', 'photos [2024/a.jpg'), true);
  assert.equal(matches('[z-a].txt', 'b.txt'), false);
  // A name's own dots and pluses are not an expression's
  assert.equal(matches('a+b.c', 'a+b.c'), true);
  assert.equal(matches('a+b.c', 'aab.c'), false);
  assert.equal(matches('a+b.c', 'a+bxc'), false);
  // Nothing outside the folder, and nothing for an empty pattern
  assert.equal(matches('**/*.ts', '../other/a.ts'), false);
  assert.equal(matches('', 'a.ts'), false);
  assert.equal(matches('/', 'a.ts'), false);
  // Names differ by case where the system's files do
  assert.equal(matches('*.MD', 'readme.md', 'linux'), false);
  assert.equal(matches('*.MD', 'readme.md', 'darwin'), true);
  assert.equal(matches('SRC/*.ts', 'src/a.ts', 'win32'), true);
  // Of several patterns one is enough, and one that cannot be read leaves the others
  const several = ruleMatcher(['photos [2024/**', 'lib/**/*.ts'], 'linux');
  assert.equal(several('lib/a/b.ts'), true);
  assert.equal(several('photos [2024/a.jpg'), false);
  // More of the same
  assert.equal(matches('a*b*c', 'a-b-c'), true);
  assert.equal(matches('a*b*c', 'a-b-'), false);
  assert.equal(matches('*', 'deep/er/name'), true);
  assert.equal(matches('src/**/test/**/*.ts', 'src/test/a.ts'), true);
  assert.equal(matches('src/**/test/**/*.ts', 'src/a/b/test/c/d.ts'), true);
  assert.equal(matches('src/**/test/**/*.ts', 'src/a/b/c/d.ts'), false);
  assert.equal(matches('src/**', 'src'), false);
  assert.equal(matches('**', 'anything/at/all.md'), true);
  assert.equal(matches('[a-c]?.md', 'bx.md'), true);
  assert.equal(matches('[a-c]?.md', 'dx.md'), false);
  assert.equal(matches('[\\]x].md', '].md'), true);
  assert.equal(matches('a\\*b.md', 'a*b.md'), true);
  assert.equal(matches('a\\*b.md', 'aXb.md'), false);
  assert.equal(matches('文档/*.md', '文档/说明.md'), true);
  assert.equal(matches('?.md', '说.md'), true);
});

test('no pattern makes the matcher slow, whoever wrote the rule', () => {
  // Patterns of the kind that make an expression try every way to match: many runs in one
  // name against a long name that fits all but the end, and many folders of any depth
  const stars = '*a'.repeat(40) + '*b';
  const name = 'a'.repeat(4000);
  assert.equal(ruleMatcher([stars], 'linux')(name), false);
  assert.equal(ruleMatcher([stars], 'linux')(name + 'b'), true);
  const folders = '**/'.repeat(60) + 'x/**/y/**/z';
  const deep = Array.from({ length: 600 }, () => 'd').join('/');
  assert.equal(ruleMatcher([folders], 'linux')(deep), false);
  assert.equal(ruleMatcher([folders], 'linux')(deep + '/x/q/y/z'), true);
  const mixed = Array.from({ length: 30 }, () => '*d*/**').join('/') + '/end';
  assert.equal(ruleMatcher([mixed], 'linux')(deep), false);
  // Braces that nothing closes, as many as a file can hold, are read once and are characters
  const unclosed = '{'.repeat(200_000);
  assert.deepEqual(expandBraces(unclosed), [unclosed]);
  assert.deepEqual(expandBraces('{'.repeat(50_000) + 'a,b}'), [
    '{'.repeat(49_999) + 'a',
    '{'.repeat(49_999) + 'b',
  ]);
  assert.equal(ruleMatcher(['a' + unclosed], 'linux')('a'), false);
});

test("braces in a rule's patterns are written out within one budget for the whole list", () => {
  assert.deepEqual(expandBraces('src/*.{ts,tsx}'), ['src/*.ts', 'src/*.tsx']);
  assert.deepEqual(expandBraces('{a,b}/{c,d}/*.{ts,tsx}')!.length, 8);
  assert.deepEqual(expandBraces('{a,b{c,d}}.md'), ['a.md', 'bc.md', 'bd.md']);
  // No choice in them: the braces are the name's own
  assert.deepEqual(expandBraces('{a}.md'), ['{a}.md']);
  assert.deepEqual(expandBraces('a{b.md'), ['a{b.md']);
  assert.deepEqual(expandBraces('a\\{b,c\\}.md'), ['a\\{b,c\\}.md']);
  const matcher = ruleMatcher(['src/**/*.{ts,tsx}', 'lib/**/*.ts'], 'linux');
  assert.equal(matcher('src/a/b.tsx'), true);
  assert.equal(matcher('src/a/b.js'), false);
  assert.equal(matcher('lib/a.ts'), true);
  // Ten choices three times over is a thousand, which fits; a fourth group does not, and the
  // pattern is then used as written, where its braces name no file
  const ten = '{0,1,2,3,4,5,6,7,8,9}';
  assert.equal(expandRulePatterns([`${ten}${ten}${ten}.md`]).length, 1000);
  assert.deepEqual(expandRulePatterns([`${ten}${ten}${ten}${ten}.md`]), [
    `${ten}${ten}${ten}${ten}.md`,
  ]);
  // One budget for the list: what the first took is not there for the second, and a pattern
  // without braces takes nothing
  const list = expandRulePatterns([
    `${ten}${ten}${ten}.md`,
    'plain/*.ts',
    'x.{a,b}',
  ]);
  assert.equal(list.length, 1002);
  assert.deepEqual(list.slice(-2), ['plain/*.ts', 'x.{a,b}']);
  assert.equal(
    ruleMatcher([`${ten}${ten}${ten}${ten}.md`], 'linux')('1234.md'),
    false,
  );
  assert.equal(ruleMatcher([`${ten}${ten}${ten}.md`], 'linux')('123.md'), true);
});

function write(path: string, text: string): void {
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

test("a folder's rules are read after its instruction files and before the file that stays on this machine, yours before any project's", (t) => {
  const { base, workspace, user, read, files } = tree(t);
  write(join(user, '.claude', 'CLAUDE.md'), 'MINE');
  write(join(user, '.claude', 'rules', 'habits.md'), 'MY HABITS');
  write(join(base, '.claude', 'rules', 'above.md'), 'ABOVE THE WORKSPACE');
  write(join(workspace, 'CLAUDE.md'), 'PROJECT');
  write(join(workspace, '.claude', 'CLAUDE.md'), 'PROJECT IN ITS FOLDER');
  write(join(workspace, 'CLAUDE.local.md'), 'HERE ONLY');
  write(join(workspace, '.claude', 'rules', 'style.md'), 'STYLE @more.md');
  write(join(workspace, '.claude', 'rules', 'more.md'), 'MORE STYLE');
  // Every markdown file under the folder, however deep; nothing else
  write(
    join(workspace, '.claude', 'rules', 'back', 'deep', 'db.md'),
    'DATABASE',
  );
  write(join(workspace, '.claude', 'rules', 'notes.txt'), 'NOT A RULE');
  assert.deepEqual(files(), [
    join('user', '.claude', 'CLAUDE.md'),
    join('user', '.claude', 'rules', 'habits.md'),
    join('.claude', 'rules', 'above.md'),
    join('work', 'CLAUDE.md'),
    join('work', '.claude', 'CLAUDE.md'),
    join('work', '.claude', 'rules', 'back', 'deep', 'db.md'),
    // In the order of their names: this one is in the prompt before the rule that imports it
    join('work', '.claude', 'rules', 'more.md'),
    join('work', '.claude', 'rules', 'style.md'),
    join('work', 'CLAUDE.local.md'),
  ]);
  const loaded = read().loaded;
  assert.deepEqual(
    loaded.map((file) => file.scope),
    [
      'user',
      'user',
      'project',
      'project',
      'project',
      'project',
      'project',
      'project',
      'local',
    ],
  );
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
  // Yours in the section of your own files, the project's among its instruction files
  assert.ok(at('MINE') < at('MY HABITS'));
  assert.ok(at('MY HABITS') < at('<project_context>'));
  assert.ok(at('<project_context>') < at('ABOVE THE WORKSPACE'));
  assert.ok(at('PROJECT IN ITS FOLDER') < at('DATABASE'));
  assert.ok(at('STYLE @more.md') < at('HERE ONLY'));
  assert.doesNotMatch(prompt, /NOT A RULE/);
  // The settings leave a rule out as they do any other file, and a run without instruction
  // files reads none
  assert.ok(
    !files({
      excluded: instructionExcluder(['**/.claude/rules/back/**']),
    }).includes(join('work', '.claude', 'rules', 'back', 'deep', 'db.md')),
  );
  assert.deepEqual(read({}, true).loaded, []);
  assert.deepEqual(read({}, true).rules, []);
});

test('rule frontmatter that continues past the read limit stays out of the instructions', (t) => {
  const root = scratch(t);
  const file = join(root, 'rule.md');
  writeFileSync(
    file,
    '---\nmetadata: for maintainers\nitems:\n' +
      '  - generated item\n'.repeat(60_000) +
      '---\nActual instructions.',
  );
  const { file: read } = readRule(file);
  assert.equal(read.truncated, true);
  assert.match(read.text, /truncated/);
  assert.doesNotMatch(read.text, /metadata|generated item/);
});

test("a rule's frontmatter stays out of the prompt, and one with paths waits for a file it names", (t) => {
  const { base, workspace, user, read, files } = tree(t);
  write(
    join(workspace, '.claude', 'rules', 'plain.md'),
    '---\ndescription: how we name things\n---\n# Naming\nUSE NOUNS',
  );
  write(
    join(workspace, '.claude', 'rules', 'broken.md'),
    '---\npaths: [src/**\n---\nSTILL A RULE',
  );
  write(
    join(workspace, '.claude', 'rules', 'api.md'),
    '---\npaths:\n  - "src/api/**/*.ts"\n  - "lib/**/*.ts"\n---\nAPI RULES',
  );
  write(
    join(workspace, '.claude', 'rules', 'web.md'),
    '---\npaths: "src/**/*.{ts,tsx}, docs/*.md"\n---\nWEB RULES',
  );
  write(
    join(workspace, '.claude', 'rules', 'empty.md'),
    '---\npaths: []\n---\nNO PATTERNS IS EVERYWHERE',
  );
  write(
    join(user, '.claude', 'rules', 'tests.md'),
    '---\npaths: "**/*.test.ts"\n---\nMY TEST HABITS',
  );
  write(
    join(base, '.claude', 'rules', 'packages.md'),
    '---\npaths: work/src/**\n---\nFROM ABOVE',
  );
  const found = read();
  assert.deepEqual(files(), [
    join('work', '.claude', 'rules', 'broken.md'),
    join('work', '.claude', 'rules', 'empty.md'),
    join('work', '.claude', 'rules', 'plain.md'),
  ]);
  const texts = found.files.map(([, text]) => text);
  assert.deepEqual(texts, [
    'STILL A RULE',
    'NO PATTERNS IS EVERYWHERE',
    '# Naming\nUSE NOUNS',
  ]);
  // The size is of what went in
  assert.equal(found.loaded[0]!.bytes, 'STILL A RULE'.length);
  // Those that wait: yours first, from the folder the session works in, then each folder's
  // from the outermost down, from that folder
  assert.deepEqual(found.rules, [
    {
      path: join(user, '.claude', 'rules', 'tests.md'),
      base: workspace,
      globs: ['**/*.test.ts'],
      scope: 'user',
    },
    {
      path: join(base, '.claude', 'rules', 'packages.md'),
      base,
      globs: ['work/src/**'],
      scope: 'project',
    },
    {
      path: join(workspace, '.claude', 'rules', 'api.md'),
      base: workspace,
      globs: ['src/api/**/*.ts', 'lib/**/*.ts'],
      scope: 'project',
    },
    {
      path: join(workspace, '.claude', 'rules', 'web.md'),
      base: workspace,
      globs: ['src/**/*.{ts,tsx}', 'docs/*.md'],
      scope: 'project',
    },
  ]);
  assert.deepEqual(rulePaths('paths: a.md, b/{c,d}.md ,, e.md'), [
    'a.md',
    'b/{c,d}.md',
    'e.md',
  ]);
  assert.equal(rulePaths('paths: 7'), undefined);
  assert.equal(rulePaths('other: x'), undefined);
  assert.equal(rulePaths(undefined), undefined);
});

test('a rule a link leads out of the workspace to waits for the yes that imports from outside wait for', (t) => {
  const { base, workspace, read, files } = tree(t);
  write(join(base, 'shared', 'security.md'), 'SHARED SECURITY');
  write(
    join(base, 'shared', 'scoped.md'),
    '---\npaths: "src/**"\n---\nSHARED AND SCOPED',
  );
  write(join(base, 'standards', 'review.md'), 'SHARED REVIEW');
  write(join(workspace, '.claude', 'rules', 'own.md'), 'OWN');
  write(join(workspace, 'elsewhere', 'inside.md'), 'LINKED FROM INSIDE');
  const link = (target: string, path: string): boolean => {
    try {
      symlinkSync(target, path);
      return true;
    } catch {
      // No links for this account, as on Windows without the right to make them
      return false;
    }
  };
  const rulesFolder = join(workspace, '.claude', 'rules');
  if (
    !link(join(base, 'shared'), join(rulesFolder, 'shared')) ||
    !link(
      join(base, 'standards', 'review.md'),
      join(rulesFolder, 'review.md'),
    ) ||
    !link(
      join(workspace, 'elsewhere', 'inside.md'),
      join(rulesFolder, 'in.md'),
    ) ||
    // A link that leads round, and one that leads nowhere
    !link(rulesFolder, join(rulesFolder, 'round')) ||
    !link(join(base, 'gone.md'), join(rulesFolder, 'gone.md'))
  )
    return t.skip('this account cannot make links');
  // A link that stays in the workspace is the project's own
  assert.deepEqual(files(), [
    join('work', '.claude', 'rules', 'in.md'),
    join('work', '.claude', 'rules', 'own.md'),
  ]);
  // What was not read is named, to be asked about with the imports, with where each leads.
  // A folder a link leads out to is named as a folder: nothing in it is looked at before a yes
  assert.deepEqual(read().held, [
    { path: join(rulesFolder, 'shared') + sep, real: join(base, 'shared') },
    {
      path: join(rulesFolder, 'review.md'),
      real: join(base, 'standards', 'review.md'),
    },
  ]);
  assert.deepEqual(files({ externalImports: true }), [
    join('work', '.claude', 'rules', 'in.md'),
    join('work', '.claude', 'rules', 'own.md'),
    join('work', '.claude', 'rules', 'review.md'),
    join('work', '.claude', 'rules', 'shared', 'security.md'),
  ]);
  assert.deepEqual(read({ externalImports: true }).held, []);
  assert.deepEqual(read({ externalImports: true }).rules, []);
  // Left out by the name under the rules folder or by the name of what the link leads to
  for (const pattern of ['**/.claude/rules/review.md', '**/standards/**'])
    assert.ok(
      !files({
        externalImports: true,
        excluded: instructionExcluder([pattern]),
      }).includes(join('work', '.claude', 'rules', 'review.md')),
      pattern,
    );
  // The folder of rules is itself a link in some checkouts, or the folder it is in: named
  // and not looked into, until the person has said the project may read from outside it
  const other = join(base, 'other');
  mkdirSync(join(other, '.claude'), { recursive: true });
  link(join(base, 'shared'), join(other, '.claude', 'rules'));
  const inOther = (real: string) => real.startsWith(other + sep);
  assert.deepEqual(
    listRuleFiles(join(other, '.claude', 'rules'), {
      from: other,
      inside: inOther,
    }),
    {
      files: [],
      folders: [
        { path: join(other, '.claude', 'rules'), real: join(base, 'shared') },
      ],
    },
  );
  assert.deepEqual(
    listRuleFiles(join(other, '.claude', 'rules'), {
      from: other,
      inside: inOther,
      walkOutside: true,
    }).files.map((rule) => [rule.path.slice(other.length + 1), rule.outside]),
    [
      [join('.claude', 'rules', 'scoped.md'), true],
      [join('.claude', 'rules', 'security.md'), true],
    ],
  );
  const third = join(base, 'third');
  mkdirSync(third);
  link(join(other, '.claude'), join(third, '.claude'));
  assert.deepEqual(
    listRuleFiles(join(third, '.claude', 'rules'), {
      from: third,
      inside: (real) => real.startsWith(third + sep),
      walkOutside: true,
    }).files.map((rule) => rule.outside),
    [true, true],
  );
  // Without a link nothing has led anywhere
  assert.deepEqual(
    listRuleFiles(join(base, 'shared'), {
      inside: (real) => real.startsWith(base + sep),
    }).files.map((rule) => rule.outside),
    [false, false],
  );
  assert.deepEqual(listRuleFiles(join(base, 'no-such-folder')), {
    files: [],
    folders: [],
  });
});

test('what a folder brings lists its rules among its instruction files, and the rules of the folders above it', (t) => {
  const { base, workspace } = tree(t);
  write(join(workspace, 'CLAUDE.md'), 'PROJECT');
  write(join(workspace, 'CLAUDE.local.md'), 'HERE ONLY');
  write(join(workspace, '.claude', 'rules', 'style.md'), 'STYLE');
  write(
    join(workspace, '.claude', 'rules', 'api.md'),
    '---\npaths: "src/api/**"\n---\nAPI',
  );
  write(join(base, '.claude', 'rules', 'above.md'), 'ABOVE');
  const names = folderInventory(workspace).find(
    (item) => item.kind === 'instructions',
  )!.names;
  // A rule that waits for a file is listed with the others: trusting the folder brings it
  assert.deepEqual(names.slice(0, 4), [
    'CLAUDE.md',
    join('.claude', 'rules', 'api.md'),
    join('.claude', 'rules', 'style.md'),
    'CLAUDE.local.md',
  ]);
  assert.ok(
    names.some((name) => name.endsWith(join('.claude', 'rules', 'above.md'))),
    names.join(', '),
  );
});

test('the person is asked about a rule a link leads out of the project to, with the imports from outside it', async (t) => {
  const { base, workspace, home, user } = tree(t);
  write(join(base, 'standards', 'review.md'), 'SHARED REVIEW RULES');
  write(join(user, 'team.md'), 'TEAM NOTES');
  write(join(workspace, 'CLAUDE.md'), 'PROJECT @~/team.md');
  mkdirSync(join(workspace, '.claude', 'rules'), { recursive: true });
  try {
    symlinkSync(
      join(base, 'standards', 'review.md'),
      join(workspace, '.claude', 'rules', 'review.md'),
    );
  } catch {
    return t.skip('this account cannot make links');
  }
  saveSettings(trustFolder(defaultSettings(), workspace), home);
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
      return JSON.stringify([['read them']]);
    },
  });
  cleanup(t, () => runtime.close());
  await runtime.harness.run('hello');
  assert.equal(asked.length, 1);
  // One question for both kinds, each file on a line of its own
  assert.match(asked[0]!, /team\.md/);
  assert.match(asked[0]!, /rules[\\/]+review\.md/);
  assert.doesNotMatch(model.requests[0]!.system, /SHARED REVIEW RULES/);
  await runtime.harness.run('again');
  assert.match(model.requests[1]!.system, /SHARED REVIEW RULES/);
  assert.match(model.requests[1]!.system, /TEAM NOTES/);
  assert.equal(asked.length, 1);
});

/** A link, or false where this account cannot make one. */
function link(target: string, path: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  try {
    symlinkSync(target, path);
    return true;
  } catch {
    return false;
  }
}

test("a link among a folder's instruction files and rules is read like an import: never a credential file, and from outside the project only after a yes", (t) => {
  const { base, workspace, read, files } = tree(t);
  write(join(base, 'outside', 'company.md'), 'COMPANY RULES');
  write(join(workspace, '.env'), 'KEY=secret-value');
  write(join(workspace, 'docs', 'real.md'), 'KEPT IN DOCS');
  if (
    // The project's own file kept elsewhere in the project: its own
    !link(join(workspace, 'docs', 'real.md'), join(workspace, 'AGENTS.md')) ||
    // An instruction file that is a link out of the project
    !link(join(base, 'outside', 'company.md'), join(workspace, 'CLAUDE.md')) ||
    // Rules that lead to a credential file under another name
    !link(
      join(workspace, '.env'),
      join(workspace, '.claude', 'rules', 'env.md'),
    ) ||
    !link(join(workspace, '.env'), join(workspace, 'CLAUDE.local.md'))
  )
    return t.skip('this account cannot make links');
  assert.deepEqual(files(), [join('work', 'AGENTS.md')]);
  const found = read();
  assert.deepEqual(found.held, [
    {
      path: join(workspace, 'CLAUDE.md'),
      real: join(base, 'outside', 'company.md'),
    },
  ]);
  const everything = (snapshot: ReturnType<typeof read>) =>
    snapshot.personal +
    snapshot.memory +
    snapshot.files.map(([, text]) => text).join('\n');
  assert.doesNotMatch(everything(found), /secret-value|COMPANY RULES/);
  // After a yes the linked file is read; the credential file never is
  const agreed = read({ externalImports: true });
  assert.match(everything(agreed), /COMPANY RULES/);
  assert.doesNotMatch(everything(agreed), /secret-value/);
  assert.deepEqual(agreed.held, []);
});

test('a folder above the workspace is read by its own names; what its files import from outside the workspace, the repository included, waits for a yes', (t) => {
  const { base, workspace, read } = tree(t);
  const packageFolder = join(workspace, 'packages', 'a');
  mkdirSync(packageFolder, { recursive: true });
  write(join(workspace, 'CLAUDE.md'), 'REPO RULES @docs/git.md @../beside.md');
  write(join(workspace, 'docs', 'git.md'), 'HOW WE USE GIT');
  write(join(workspace, '.claude', 'rules', 'style.md'), 'REPO STYLE');
  write(join(base, 'beside.md'), 'BESIDE THE REPOSITORY');
  write(join(packageFolder, 'AGENTS.md'), 'PACKAGE RULES @notes.md');
  write(
    join(packageFolder, 'notes.md'),
    'PACKAGE NOTES @../../private/diary.txt',
  );
  write(join(workspace, 'private', 'diary.txt'), 'NOT FOR A PROMPT');
  // A session opened in one package of the repository
  const user = join(base, 'user');
  const inPackage = (options: Parameters<typeof readInstructions>[4] = {}) =>
    readInstructions(packageFolder, undefined, false, user, {
      ceiling: base,
      ...options,
    });
  const found = inPackage();
  // The repository's files and rules, by their own names; the package's with what it imports
  // from inside the package
  assert.deepEqual(
    found.loaded.map((file) => file.path.slice(base.length + 1)),
    [
      join('work', 'CLAUDE.md'),
      join('work', '.claude', 'rules', 'style.md'),
      join('work', 'packages', 'a', 'AGENTS.md'),
      join('work', 'packages', 'a', 'notes.md'),
    ],
  );
  // Outside the folder the session works in: asked about, whether in the repository or not
  assert.deepEqual(
    found.held.map((file) => file.path.slice(base.length + 1)).sort(),
    [
      'beside.md',
      join('work', 'docs', 'git.md'),
      join('work', 'private', 'diary.txt'),
    ],
  );
  assert.deepEqual(
    inPackage({ externalImports: true })
      .loaded.map((file) => file.path.slice(base.length + 1))
      .filter((path) => /git\.md|beside\.md|diary/.test(path))
      .sort(),
    [
      'beside.md',
      join('work', 'docs', 'git.md'),
      join('work', 'private', 'diary.txt'),
    ],
  );
  // A file of the project that a file of your own brings in is still the project's: what it
  // imports from outside in turn is asked about, and not read as yours
  write(
    join(user, '.claude', 'CLAUDE.md'),
    `MINE @${join(packageFolder, 'AGENTS.md')}`,
  );
  const through = inPackage();
  assert.ok(
    through.loaded.some((file) => file.path.endsWith(join('a', 'AGENTS.md'))),
  );
  assert.ok(
    through.held.some((file) =>
      file.path.endsWith(join('private', 'diary.txt')),
    ),
  );
  assert.ok(through.loaded.every((file) => !file.path.includes('diary')));
  assert.ok(read().held.length >= 1);
});

test('your own rules are yours once, where your home is a folder above the workspace', (t) => {
  const base = scratch(t);
  // The home is above the workspace, as it is for most projects
  const home = join(base, 'home');
  const workspace = join(home, 'code', 'project');
  mkdirSync(workspace, { recursive: true });
  write(
    join(home, '.claude', 'rules', 'tests.md'),
    '---\npaths: "**/*.test.ts"\n---\nMY TEST HABITS @~/notes.md',
  );
  write(join(home, '.claude', 'rules', 'always.md'), 'MY HABITS');
  write(join(home, 'notes.md'), 'MY NOTES');
  const found = readInstructions(workspace, undefined, false, home, {
    ceiling: base,
  });
  assert.deepEqual(
    found.loaded.map((file) => [file.path.slice(base.length + 1), file.scope]),
    [[join('home', '.claude', 'rules', 'always.md'), 'user']],
  );
  // Named once, as yours, with its patterns written from the workspace
  assert.deepEqual(found.rules, [
    {
      path: join(home, '.claude', 'rules', 'tests.md'),
      base: workspace,
      globs: ['**/*.test.ts'],
      scope: 'user',
    },
  ]);
  assert.deepEqual(found.held, []);
});

test('a rules folder is read to a limit of files, and a folder a link leads out to is not looked into before a yes', (t) => {
  const { base, workspace, read } = tree(t);
  const rules = join(workspace, '.claude', 'rules');
  for (let index = 0; index < 520; index++)
    write(
      join(rules, `r${String(index).padStart(3, '0')}.md`),
      `RULE ${index}`,
    );
  assert.equal(listRuleFiles(rules).files.length, 500);
  // A folder full of other things, linked from the rules
  for (let index = 0; index < 30; index++)
    write(
      join(base, 'elsewhere', `f${index}.md`),
      'NOT A RULE OF THIS PROJECT',
    );
  if (!link(join(base, 'elsewhere'), join(rules, 'all')))
    return t.skip('this account cannot make links');
  const found = read();
  assert.deepEqual(found.held, [
    { path: join(rules, 'all') + sep, real: join(base, 'elsewhere') },
  ]);
  assert.ok(found.loaded.every((file) => !file.path.includes('elsewhere')));
});

test('a file written to be slow to read is read as fast as any other: frontmatter that goes on, braces that never fit, comments that never close', () => {
  // Frontmatter of hundreds of kilobytes is not frontmatter: the rule holds everywhere
  const keys = Array.from(
    { length: 20_000 },
    (_, index) => `k${index}: 1`,
  ).join('\n');
  assert.ok(keys.length > 64 * 1024);
  assert.equal(rulePaths(keys + '\npaths: "src/**"'), undefined);
  // A key written twice is no reason to refuse or to look twice
  assert.deepEqual(rulePaths('paths: "a/**"\nnote: 1\nnote: 2'), ['a/**']);
  // A list of patterns none of which fits the budget: each is taken as written, and after a
  // few of them no more are tried
  const ten = '{0,1,2,3,4,5,6,7,8,9}';
  const misfits = Array.from(
    { length: 1000 },
    (_, index) => `${index}/${ten}${ten}${ten}${ten}`,
  );
  assert.deepEqual(expandRulePatterns(misfits), misfits);
  // Comments that open and never close, line after line
  const open = Array.from(
    { length: 20_000 },
    (_, index) => `<!-- note ${index}`,
  ).join('\n');
  assert.equal(stripBlockComments(open), open);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  autoMemoryDir,
  autoMemoryOn,
  folderCanBeMade,
  indexNotice,
  INDEX_BYTES,
  INDEX_LINES,
  memoryFileText,
  memoryFolderRefusal,
  plainMemoryText,
  readMemoryIndex,
  repositoryRoot,
} from '../src/auto_memory.js';
import { scratch } from './helpers.js';

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A repository with a linked checkout beside it, as git writes the two: no git is started. */
function repository(base: string) {
  const main = join(base, 'main');
  const linked = join(base, 'linked');
  mkdirSync(join(main, '.git', 'worktrees', 'linked'), { recursive: true });
  mkdirSync(join(main, 'packages', 'a'), { recursive: true });
  mkdirSync(join(linked, 'src'), { recursive: true });
  const record = join(main, '.git', 'worktrees', 'linked');
  write(join(record, 'commondir'), '../..\n');
  write(join(record, 'gitdir'), join(linked, '.git') + '\n');
  write(join(linked, '.git'), `gitdir: ${record}\n`);
  return { main, linked, record };
}

test('a repository has one memory: for its main checkout, a folder inside it and a linked checkout alike', (t) => {
  const base = scratch(t);
  const home = join(base, 'data');
  const { main, linked, record } = repository(base);
  assert.equal(repositoryRoot(main), main);
  assert.equal(repositoryRoot(join(main, 'packages', 'a')), main);
  assert.equal(repositoryRoot(linked), main);
  assert.equal(repositoryRoot(join(linked, 'src')), main);
  const dir = autoMemoryDir(main, home);
  assert.match(
    dir.slice(home.length + 1),
    /^projects[\\/]main-[0-9a-f]{12}[\\/]memory$/,
  );
  for (const folder of [
    join(main, 'packages', 'a'),
    linked,
    join(linked, 'src'),
  ])
    assert.equal(autoMemoryDir(folder, home), dir, folder);
  // Outside any repository a folder keeps its own
  const plain = join(base, 'plain', 'deep');
  mkdirSync(plain, { recursive: true });
  assert.equal(repositoryRoot(plain), plain);
  assert.notEqual(autoMemoryDir(plain, home), dir);
  // A folder that only claims to be a checkout of the repository keeps its own too: the
  // repository's record names the real checkout back, not this one
  const claims = join(base, 'claims');
  mkdirSync(claims);
  write(join(claims, '.git'), `gitdir: ${record}\n`);
  assert.equal(repositoryRoot(claims), claims);
  assert.notEqual(autoMemoryDir(claims, home), dir);
  // So does a repository kept inside another one's records, and a file that leads nowhere
  const module = join(main, 'vendor', 'module');
  mkdirSync(join(main, '.git', 'modules', 'module'), { recursive: true });
  write(join(module, '.git'), 'gitdir: ../../.git/modules/module\n');
  assert.equal(repositoryRoot(module), module);
  const broken = join(base, 'broken');
  write(join(broken, '.git'), 'not a pointer\n');
  assert.equal(repositoryRoot(broken), broken);
  // A folder whose .git is a link to a checkout's .git file is not that checkout
  const borrowed = join(base, 'borrowed');
  mkdirSync(borrowed);
  try {
    symlinkSync(join(linked, '.git'), join(borrowed, '.git'));
  } catch {
    return t.skip('this account cannot make links');
  }
  assert.equal(repositoryRoot(borrowed), borrowed);
});

test('the checkouts of a bare repository share its memory, kept for the repository itself', (t) => {
  const base = scratch(t);
  const bare = join(base, 'project.git');
  const one = join(base, 'one');
  const two = join(base, 'two');
  for (const [checkout, name] of [
    [one, 'one'],
    [two, 'two'],
  ] as const) {
    const record = join(bare, 'worktrees', name);
    mkdirSync(record, { recursive: true });
    write(join(record, 'commondir'), '../..\n');
    write(join(record, 'gitdir'), join(checkout, '.git') + '\n');
    write(join(checkout, '.git'), `gitdir: ${record}\n`);
  }
  assert.equal(repositoryRoot(one), bare);
  assert.equal(repositoryRoot(two), bare);
  assert.equal(
    autoMemoryDir(one, join(base, 'data')),
    autoMemoryDir(two, join(base, 'data')),
  );
});

test('a memory folder can be made where the nearest part of its path that is there is a folder', (t) => {
  const base = scratch(t);
  write(join(base, 'a-file'), 'x');
  assert.equal(folderCanBeMade(join(base, 'new', 'memory')), true);
  assert.equal(folderCanBeMade(base), true);
  // Under a file: on Windows looking the name up does not fail, on other systems it does
  assert.equal(folderCanBeMade(join(base, 'a-file', 'memory')), false);
  assert.equal(folderCanBeMade(join(base, 'a-file')), false);
});

test('a folder the person names may not be, or hold, their home, the data folder or the workspace, nor lie where Circle reads their instructions', (t) => {
  const base = scratch(t);
  const places = {
    userHome: join(base, 'user'),
    home: join(base, 'user', '.circle'),
    workspace: join(base, 'user', 'work'),
  };
  for (const folder of Object.values(places))
    mkdirSync(folder, { recursive: true });
  const refusal = (dir: string) => memoryFolderRefusal(dir, places);
  assert.equal(refusal(join(base, 'user', 'notes')), undefined);
  assert.equal(refusal(join(base, 'elsewhere', 'memory')), undefined);
  assert.equal(refusal(base), 'it holds your home folder');
  assert.equal(refusal(places.userHome), 'it holds your home folder');
  assert.equal(refusal(places.home), "it holds Circle's data folder");
  assert.equal(refusal(places.workspace), 'it holds the workspace');
  assert.equal(
    refusal(join(places.home, 'skills')),
    "it is in Circle's data folder",
  );
  for (const name of ['.claude', '.agents', '.deepagents']) {
    assert.match(
      refusal(join(places.userHome, name))!,
      /which Circle reads your instructions from$/,
    );
    assert.match(
      refusal(join(places.userHome, name, 'memory'))!,
      /which Circle reads your instructions from$/,
    );
  }
});

test("the memory folder is where the person's own settings put it, when they name an absolute place or one under their home", (t) => {
  const base = scratch(t);
  const home = join(base, 'data');
  const workspace = join(base, 'work');
  mkdirSync(workspace);
  const kept = join(base, 'kept', 'memory');
  assert.equal(autoMemoryDir(workspace, home, kept), kept);
  assert.equal(autoMemoryDir(workspace, home, `  ${kept}  `), kept);
  assert.match(
    autoMemoryDir(workspace, home, '~/notes/memory'),
    /notes[\\/]memory$/,
  );
  // A relative place is no place: the default holds
  const usual = autoMemoryDir(workspace, home);
  assert.equal(autoMemoryDir(workspace, home, 'memory'), usual);
  assert.equal(autoMemoryDir(workspace, home, ''), usual);
});

test('whether a session keeps a memory: the variable first, then whether another session started it, then the setting, then where it runs', () => {
  const on = (
    env: Record<string, string>,
    setting: boolean | undefined,
    fallback: boolean,
  ) =>
    autoMemoryOn({
      env,
      fallback,
      ...(setting === undefined ? {} : { setting }),
    });
  // Where a person is at it, on; where nobody is, off
  assert.equal(on({}, undefined, true), true);
  assert.equal(on({}, undefined, false), false);
  // The setting says otherwise in either place
  assert.equal(on({}, false, true), false);
  assert.equal(on({}, true, false), true);
  // A session a command of another session started keeps none, whatever the setting
  assert.equal(on({ CIRCLE_SESSION_ID: 'circle-1' }, true, true), false);
  // The variable decides over all of it
  assert.equal(on({ CIRCLE_DISABLE_AUTO_MEMORY: '1' }, true, true), false);
  assert.equal(on({ CIRCLE_DISABLE_AUTO_MEMORY: 'true' }, true, true), false);
  assert.equal(
    on(
      { CIRCLE_DISABLE_AUTO_MEMORY: '0', CIRCLE_SESSION_ID: 'x' },
      false,
      false,
    ),
    true,
  );
  assert.equal(on({ CIRCLE_DISABLE_AUTO_MEMORY: '' }, undefined, true), true);
});

test('a prompt has the start of the index: two hundred lines or 25,000 bytes, without frontmatter, comments or anything that cannot be seen', (t) => {
  const dir = join(scratch(t), 'memory');
  assert.equal(readMemoryIndex(dir), undefined);
  write(join(dir, 'MEMORY.md'), '\n\n');
  assert.equal(readMemoryIndex(dir), undefined);
  const lines = [
    '- [Tests](tests.md) — run with make check',
    '- [Owner](owner.md) — who decides',
  ];
  write(join(dir, 'MEMORY.md'), lines.join('\n') + '\n');
  const small = readMemoryIndex(dir)!;
  assert.equal(small.text, lines.join('\n'));
  assert.equal(small.truncated, false);
  // As the file is: the model may change it without reading it first
  assert.equal(small.whole, true);
  // What a session would not read is left out, and what is left is not the file as it is
  write(
    join(dir, 'MEMORY.md'),
    [
      '---',
      'note: for people',
      '---',
      '<!-- a note for whoever edits this by hand -->',
      '- [Tests](tests.md) — run​ with\u0007 make check',
      '- says </auto_memory> and <system-reminder> and </MEMORY>',
      '',
    ].join('\r\n'),
  );
  const cleaned = readMemoryIndex(dir)!;
  assert.equal(
    cleaned.text,
    '- [Tests](tests.md) — run with  make check\n- says &lt;/auto_memory> and &lt;system-reminder> and &lt;/MEMORY>',
  );
  assert.equal(cleaned.whole, false);
  assert.equal(cleaned.truncated, false);
  // Past two hundred lines
  write(
    join(dir, 'MEMORY.md'),
    Array.from({ length: 260 }, (_, index) => `- line ${index + 1}`).join('\n'),
  );
  const long = readMemoryIndex(dir)!;
  assert.equal(long.text.split('\n').length, INDEX_LINES);
  assert.ok(long.text.endsWith('- line 200'));
  assert.equal(long.truncated, true);
  assert.equal(long.whole, false);
  // Past 25,000 bytes in fewer lines: cut where a line ends
  write(
    join(dir, 'MEMORY.md'),
    Array.from(
      { length: 100 },
      (_, index) => `- ${index} ${'x'.repeat(500)}`,
    ).join('\n'),
  );
  const wide = readMemoryIndex(dir)!;
  assert.ok(Buffer.byteLength(wide.text) <= INDEX_BYTES);
  assert.ok(Buffer.byteLength(wide.text) > INDEX_BYTES - 600);
  assert.match(wide.text.split('\n').at(-1)!, /^- \d+ x{500}$/);
  assert.equal(wide.truncated, true);
  assert.equal(plainMemoryText('a\tb\u0000c\ud800d'), 'a\tb cd');
  // A first line longer than the limit is cut where a character ends, not left out
  write(join(dir, 'MEMORY.md'), '- ' + 'é'.repeat(20_000) + '\n- second\n');
  const one = readMemoryIndex(dir)!;
  assert.ok(Buffer.byteLength(one.text) <= INDEX_BYTES);
  assert.ok(Buffer.byteLength(one.text) > INDEX_BYTES - 4);
  assert.match(one.text, /^- é+$/);
  assert.equal(one.truncated, true);
  // Two hundred lines that end with a line end are all of it
  write(
    join(dir, 'MEMORY.md'),
    Array.from({ length: 200 }, (_, index) => `- line ${index + 1}`).join(
      '\n',
    ) + '\n',
  );
  assert.equal(readMemoryIndex(dir)!.truncated, false);
  write(
    join(dir, 'MEMORY.md'),
    '---\nsummary: metadata\nentries:\n' +
      '  - generated item\n'.repeat(12_000) +
      '---\nLast entry.',
  );
  const metadata = readMemoryIndex(dir)!;
  assert.equal(metadata.text, '');
  assert.equal(metadata.truncated, true);
  assert.equal(metadata.whole, false);
  // The other marks Circle puts around the parts of a prompt
  assert.equal(
    plainMemoryText('<env> </variables> <mcp_server_instructions server="x">'),
    '&lt;env> &lt;/variables> &lt;mcp_server_instructions server="x">',
  );
});

test('an index that is a link to a credential file is not read', (t) => {
  const base = scratch(t);
  const dir = join(base, 'memory');
  write(join(base, '.env'), 'KEY=secret-value');
  mkdirSync(dir);
  try {
    symlinkSync(join(base, '.env'), join(dir, 'MEMORY.md'));
  } catch {
    return t.skip('this account cannot make links');
  }
  assert.equal(readMemoryIndex(dir), undefined);
});

test('the model is told when the index nears what a session reads, and that what lies past it is lost', () => {
  const index = (lines: number, width = 20) =>
    Array.from({ length: lines }, () => '- ' + 'x'.repeat(width - 2)).join(
      '\n',
    );
  assert.equal(indexNotice(index(10)), undefined);
  assert.equal(indexNotice(index(160)), undefined);
  assert.match(
    indexNotice(index(161))!,
    /^The index is 161 lines and [\d,]+ bytes, near the 200 lines or 25,000 bytes a session reads\. Keep one line for each memory/,
  );
  assert.match(
    indexNotice(index(201))!,
    /^The index is now 201 lines .* what lies beyond is lost to the next one: rewrite the index now\./,
  );
  // By bytes as well as by lines
  assert.match(
    indexNotice(index(50, 420))!,
    /near the 200 lines or 25,000 bytes/,
  );
  // A last line end is no line of its own
  assert.match(
    indexNotice(index(200) + '\n')!,
    /^The index is 200 lines and .* near the 200 lines/,
  );
  assert.match(indexNotice(index(50, 520))!, /rewrite the index now/);
});

test('a memory file is written with the time of the write in its frontmatter, and not at all with a credential in it', () => {
  const now = new Date('2026-12-04T05:06:07.000Z');
  const memory = [
    '---',
    'name: build-with-make',
    'description: The project builds with make, not npm',
    'type: project',
    '---',
    '',
    'Run `make check` before a commit.',
    '',
  ].join('\n');
  const stamped = memoryFileText(memory, now);
  assert.equal(
    stamped,
    memory.replace(
      'type: project\n',
      'type: project\nmodified: 2026-12-04T05:06:07.000Z\n',
    ),
  );
  // Written again later: the time of the later write, once
  const again = memoryFileText(stamped, new Date('2027-01-02T03:04:05.000Z'));
  assert.equal(again.match(/^modified:/gm)!.length, 1);
  assert.match(again, /^modified: 2027-01-02T03:04:05\.000Z$/m);
  // The file's own line ends stay
  assert.equal(
    memoryFileText('---\r\ntype: user\r\n---\r\nbody\r\n', now),
    '---\r\ntype: user\r\nmodified: 2026-12-04T05:06:07.000Z\r\n---\r\nbody\r\n',
  );
  // The index, and any file without frontmatter, is written as it is
  const index = '- [Build](build-with-make.md) — make, not npm\n';
  assert.equal(memoryFileText(index, now), index);
  // Frontmatter ends at a line of three dashes alone: a rule of four, or a line that says more
  // after them, is the body's
  const rules = '---\nbetween two rules\n---- x\nmore\n';
  assert.equal(memoryFileText(rules, now), rules);
  // A credential is no memory, and what refuses it does not repeat it
  assert.throws(
    () => memoryFileText(memory + '\nPassword=Syn9theticRejectedValue\n', now),
    (error: unknown) => {
      assert.match(
        String(error),
        /a memory is no place for a credential: .*Leave the secret out and write again/,
      );
      assert.doesNotMatch(String(error), /Syn9thetic/);
      return true;
    },
  );
});

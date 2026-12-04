import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  autoMemoryDir,
  autoMemoryOn,
  indexNotice,
  INDEX_BYTES,
  INDEX_LINES,
  memoryFileText,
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

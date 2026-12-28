import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { Sandbox } from '../src/sandbox.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { prepareToolCall } from '../src/tool_call_compat.js';
import { buildTools, pathList } from '../src/tools.js';
import {
  GREP_TRUNCATION_NOTE,
  matchedLine,
  plainAlternatives,
  readSearchableFile,
} from '../src/grep_tool.js';
import { MAX_LINE_CHARS } from '../src/file_read.js';
import { WALK_LIMITS } from '../src/folder_walk.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

function project(t: { after(fn: () => void): void }): string {
  const root = realpathSync(scratch(t));
  mkdirSync(join(root, 'src', 'app'), { recursive: true });
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(root, 'top.py'), 'needle at the top\nnothing\n');
  writeFileSync(
    join(root, 'src', 'app', 'main.py'),
    'import os\nneedle = 1\r\nprint(needle)\n',
  );
  writeFileSync(join(root, 'src', 'app', 'view.ts'), 'const needle = 2;\n');
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'needle: yes\n');
  writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'needle\n');
  writeFileSync(join(root, '.env'), 'needle=secret\n');
  writeFileSync(join(root, 'data.bin'), Buffer.from('needle\0binary'));
  writeFileSync(join(root, 'regex.txt'), 'log.*Error and a|b\n');
  return root;
}
function grep(root: string) {
  const tools = buildTools(new Sandbox(root));
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  return async (args: Record<string, unknown>): Promise<string> => {
    const call = prepareToolCall({ id: 'grep', name: 'grep', args }, tools);
    return call.tool.run(call.call.args, context);
  };
}

test("grep has deepagents' schema: a literal pattern, output_mode and max_count", (t) => {
  const tool = buildTools(new Sandbox(scratch(t))).find(
    (tool) => tool.name === 'grep',
  )!;
  const parameters = tool.parameters as {
    properties: Record<string, { enum?: string[]; default?: string }>;
    required: string[];
  };
  assert.deepEqual(Object.keys(parameters.properties), [
    'pattern',
    'path',
    'glob',
    'output_mode',
    'max_count',
  ]);
  assert.deepEqual(parameters.required, ['pattern']);
  assert.deepEqual(parameters.properties.output_mode!.enum, [
    'files_with_matches',
    'content',
    'count',
  ]);
  assert.equal(
    parameters.properties.output_mode!.default,
    'files_with_matches',
  );
  // The text says what the tool does, and sends no one to a shell: a role may have none
  assert.match(tool.description, /^Search file contents for literal text\./);
  assert.match(tool.description, /`\|` separates alternatives/);
  assert.match(tool.description, /no other regex syntax is read/);
  assert.doesNotMatch(tool.description, /execute|rg -n/);
});

test('grep lists matching files by default, and shows content or counts on request', async (t) => {
  const root = project(t);
  const run = grep(root);
  // Credential files, binary files, .git and node_modules are not searched.
  assert.equal(
    await run({ pattern: 'needle' }),
    '.github/workflows/ci.yml\nsrc/app/main.py\nsrc/app/view.ts\ntop.py',
  );
  assert.equal(
    await run({ pattern: 'needle', output_mode: 'count' }),
    '.github/workflows/ci.yml: 1\nsrc/app/main.py: 2\nsrc/app/view.ts: 1\ntop.py: 1',
  );
  assert.equal(
    await run({ pattern: 'needle', path: 'src', output_mode: 'content' }),
    'src/app/main.py:\n  2: needle = 1\n  3: print(needle)\nsrc/app/view.ts:\n  1: const needle = 2;',
  );
  // The pattern is literal text.
  assert.equal(await run({ pattern: 'log.*Error' }), 'regex.txt');
  assert.equal(await run({ pattern: 'a|b' }), 'regex.txt');
  // Text no line holds literally is read as alternatives where `|` and `.*` are all it uses.
  const note = (read: string): string =>
    `Note: no line holds the pattern as literal text, so it was searched as ${read}. Only \`|\` and \`.*\` are read this way; other regex syntax is not.`;
  assert.equal(
    await run({
      pattern: 'const.*= 2|nothing',
      output_mode: 'content',
    }),
    `src/app/view.ts:\n  1: const needle = 2;\ntop.py:\n  2: nothing\n\n${note('`const.*= 2` or `nothing`')}`,
  );
  assert.equal(
    await run({ pattern: 'absent|gone' }),
    `No matches found\n\n${note('`absent` or `gone`')}`,
  );
  assert.equal(
    await run({ pattern: '(needle|\\d+)' }),
    'No matches found\n\nNote: grep matches literal text; of regex syntax it reads only `|` and `.*`, so this pattern was searched verbatim. Search for the literal text you need instead.',
  );
  assert.equal(await run({ pattern: 'absent' }), 'No matches found');
});

test('what the description of grep says of a pattern is what a search does', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(
    join(root, 'app.log'),
    'timeout reached\ndeadline passed\nlog: an Error\nTIMEOUT\nlog.*Error\na[bc]d\n',
  );
  const run = grep(root);
  const lines = async (pattern: string) =>
    [
      ...(
        await run({ pattern, output_mode: 'content', path: 'app.log' })
      ).matchAll(/^ {2}(\d+): /gm),
    ].map((match) => Number(match[1]));
  assert.deepEqual(await lines('timeout|deadline'), [1, 2]);
  // A line that holds the pattern as it stands is what is meant, and is all that is shown
  assert.deepEqual(await lines('log.*Error'), [5]);
  assert.deepEqual(await lines('log.*an.*Error'), [3]);
  assert.deepEqual(await lines('a[bc]d'), [6]);
  assert.deepEqual(await lines('t[a-z]+t'), []);
});

test('a search of one file that was not looked in says so, and why, instead of that nothing matched', async (t) => {
  const root = realpathSync(scratch(t));
  const run = grep(root);
  const file = (name: string, data: Buffer | string) =>
    writeFileSync(join(root, name), data);
  file('big.log', Buffer.alloc(10 * 1024 * 1024 + 1, 0x78));
  file('gbk.txt', Buffer.from([0x6e, 0x65, 0x65, 0x64, 0xb4, 0xed, 0x0a]));
  file('image.bin', Buffer.from('need\0binary'));
  file('.env', 'need=secret\n');
  file('plain.txt', 'nothing\n');
  for (const [path, answer] of [
    [
      'big.log',
      'Not searched: big.log is over the 10 MB limit. Read the part you need with read_file (offset and limit).',
    ],
    ['gbk.txt', 'Not searched: gbk.txt is not UTF-8 text.'],
    ['image.bin', 'Not searched: image.bin is a binary file.'],
    ['.env', 'Not searched: .env is a credential file.'],
    ['no/such.txt', 'Not searched: no/such.txt does not exist.'],
    ['plain.txt', 'No matches found'],
  ] as const)
    assert.equal(await run({ pattern: 'need', path }), answer);
  // A pattern read as alternatives is looked for a second time, with the same answer
  assert.match(
    await run({ pattern: 'need|seek', path: 'big.log' }),
    /^Not searched: big\.log is over the 10 MB limit\./,
  );
});

test('a path that grep gives leads the other file tools to the same file, and no path but that of a folder of its own starts with a slash', async (t) => {
  const root = project(t);
  const own = realpathSync(scratch(t));
  mkdirSync(join(own, 'large_tool_results'));
  writeFileSync(join(own, 'large_tool_results', 'r1'), 'needle in a result\n');
  const tools = buildTools(new Sandbox(root, own));
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  const call = (name: string, args: Record<string, unknown>) =>
    tools.find((tool) => tool.name === name)!.run(args, context);
  const paths = [
    ...String(await call('grep', { pattern: 'needle' })).split('\n'),
    String(
      await call('grep', { pattern: 'needle', path: '/large_tool_results' }),
    ),
  ];
  assert.deepEqual(paths, [
    '.github/workflows/ci.yml',
    'src/app/main.py',
    'src/app/view.ts',
    'top.py',
    '/large_tool_results/r1',
  ]);
  for (const path of paths)
    assert.match(String(await call('read_file', { path })), /needle/, path);
});

test('a path that grep gives for a file in the temporary folder of a run is read as it is given', async (t) => {
  const root = project(t);
  const data = realpathSync(scratch(t));
  const folder = join(data, 'scratch', 'run');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'notes.txt'), 'needle in a note\n');
  const tools = buildTools(new Sandbox(root, data));
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  const call = async (name: string, args: Record<string, unknown>) =>
    String(await tools.find((tool) => tool.name === name)!.run(args, context));
  const path = await call('grep', { pattern: 'needle', path: folder });
  assert.match(await call('read_file', { path }), /needle in a note/);
});

test('a search that finds nothing says what it would find if case did not count, and how that is written', async (t) => {
  const root = realpathSync(scratch(t));
  const file = (name: string, text: string | Buffer) =>
    writeFileSync(join(root, name), text);
  file('list.txt', 'HTTP3-Quic listener\nQuic again\nplain\n');
  file('more.txt', 'about quIC\r\n');
  file('.env', 'QUIC=secret\n');
  file('gbk.txt', Buffer.from([0x71, 0x75, 0x69, 0x63, 0xb4, 0xed, 0x0a]));
  const run = grep(root);
  const said = async (args: Record<string, unknown>) =>
    /Note: the search is case-sensitive\. .*/.exec(await run(args))?.[0];
  const all =
    'Note: the search is case-sensitive. Ignoring case, 3 lines in 2 files would match, written `Quic`, `quIC`.';
  assert.equal(
    await said({ pattern: 'QUIC', path: 'list.txt' }),
    all
      .replace('3 lines in 2 files', '2 lines in 1 file')
      .replace(', `quIC`', ''),
  );
  assert.equal(await said({ pattern: 'QUIC', glob: '*.txt' }), all);
  assert.equal(await said({ pattern: 'QUIC|QUic', glob: '*.txt' }), all);
  // It does not read a large folder for ever: what it says is then a part
  let now = Date.now();
  const time = t.mock.method(Date, 'now', () => (now += 300));
  assert.match(
    (await said({ pattern: 'QUIC', glob: '*.txt' }))!,
    /at least \d lines? in 1 file would match/,
  );
  time.mock.restore();
  // Spelled as a pattern that finds it
  assert.match(
    (await said({ pattern: 'http3.*LISTENER' }))!,
    /1 line in 1 file would match, written `HTTP3.*listener`\.$/,
  );
  assert.equal(
    await run({ pattern: 'HTTP3.*listener' }),
    `list.txt\n\nNote: no line holds the pattern as literal text, so it was searched as \`HTTP3.*listener\`. Only \`|\` and \`.*\` are read this way; other regex syntax is not.`,
  );
  // Nothing is said beside what was found, nor where nothing is
  assert.equal(await said({ pattern: 'Quic' }), undefined);
  assert.equal(await said({ pattern: 'absent' }), undefined);
  file('ways.txt', 'abcd\nabcD\nabCd\naBcd\nAbcd\n');
  assert.match(
    (await said({ pattern: 'ABCD' }))!,
    /5 lines in 1 file would match, written `abcd`, `abcD`, `abCd` and 2 other ways\.$/,
  );
  // A letter that lower case makes longer moves nothing
  file('dotted.txt', 'İİ Word\n');
  assert.match((await said({ pattern: 'WORD' }))!, /written `Word`\.$/);
});

test('grep and glob end in a folder with more files than they go through, and hand back what they found as a part', async (t) => {
  const root = realpathSync(scratch(t));
  for (let folder = 0; folder < 20; folder++) {
    mkdirSync(join(root, `folder-${folder}`));
    for (let file = 0; file < 10; file++)
      writeFileSync(join(root, `folder-${folder}`, `${file}.md`), 'needle\n');
  }
  const tools = buildTools(new Sandbox(root));
  const run = async (name: string, args: Record<string, unknown>) =>
    tools
      .find((tool) => tool.name === name)!
      .run(args, { signal: new AbortController().signal, sessionId: 'test' });
  const found = (text: string) => text.match(/^.*\d\.md$/gm)?.length ?? 0;
  const calls = [
    ['grep', { pattern: 'needle', glob: '*.md' }],
    ['glob', { pattern: '**/*.md' }],
  ] as const;
  const usual = { ...WALK_LIMITS };
  t.after(() => Object.assign(WALK_LIMITS, usual));
  for (const [name, args] of calls) {
    Object.assign(WALK_LIMITS, usual);
    const whole = await run(name, args);
    assert.equal(found(whole), 200, name);
    assert.doesNotMatch(whole, /only a part/, name);
    WALK_LIMITS.entries = 100;
    const part = await run(name, args);
    assert.ok(found(part) > 0 && found(part) <= 80, `${name} ${found(part)}`);
    assert.match(
      part,
      /Note: only a part was searched\. A search ends after 100 files and folders or 60 seconds.*give a more specific path/,
    );
    WALK_LIMITS.ms = 0;
    assert.match(await run(name, args), /only a part was searched/, name);
  }
});

test('a list of paths that is cut says so before them, and how many there are', () => {
  assert.equal(pathList(['a', 'b'], 2), 'a\nb');
  assert.equal(
    pathList(['a', 'b', 'c'], 2),
    'Note: the first 2 of 3 paths. Narrow the pattern or the path to see the rest.\n\na\nb',
  );
  assert.equal(pathList([]), '');
});

test('grep globs match the name at any depth, or the path when they contain a slash', async (t) => {
  const root = project(t);
  const run = grep(root);
  assert.equal(
    await run({ pattern: 'needle', glob: '*.py' }),
    'src/app/main.py\ntop.py',
  );
  assert.equal(await run({ pattern: 'needle', glob: '/*.py' }), 'top.py');
  assert.equal(
    await run({ pattern: 'needle', glob: 'src/**/*.ts' }),
    'src/app/view.ts',
  );
  assert.equal(
    await run({ pattern: 'needle', glob: '*.yml' }),
    '.github/workflows/ci.yml',
  );
  assert.equal(
    await run({ pattern: 'needle', glob: '*.{ts,yml}' }),
    '.github/workflows/ci.yml\nsrc/app/view.ts',
  );
  await assert.rejects(
    run({ pattern: 'needle', glob: '../*.py' }),
    /Path traversal not allowed in glob pattern '\.\.\/\*\.py'/,
  );
});

test('grep stops at max_count, 1000 by default, and says the result is incomplete', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(join(root, 'a.txt'), 'hit\n'.repeat(3));
  writeFileSync(join(root, 'b.txt'), 'hit\n'.repeat(1200));
  const run = grep(root);
  // Exactly max_count matches with none left over is complete.
  assert.equal(
    await run({
      pattern: 'hit',
      path: 'a.txt',
      output_mode: 'count',
      max_count: 3,
    }),
    'a.txt: 3',
  );
  assert.equal(
    await run({ pattern: 'hit', output_mode: 'count', max_count: 2 }),
    `a.txt: 2\n\n${GREP_TRUNCATION_NOTE}`,
  );
  assert.equal(
    await run({ pattern: 'hit', output_mode: 'count' }),
    `a.txt: 3\nb.txt: 997\n\n${GREP_TRUNCATION_NOTE}`,
  );
  await assert.rejects(
    run({ pattern: 'hit', max_count: 0 }),
    /invalid arguments/,
  );
  await assert.rejects(
    run({ pattern: 'hit', output_mode: 'lines' }),
    /invalid arguments/,
  );
});

test('an answer of grep with its notes is never so long that the model is sent only a part of it', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(
    join(root, 'wide.txt'),
    Array.from({ length: 1200 }, (_, i) => `needle ${i} ${'y'.repeat(90)}`)
      .join('\n')
      .concat('\n'),
  );
  const search = grep(root);
  for (const [pattern, note] of [
    ['needle', GREP_TRUNCATION_NOTE],
    ['needle.*y|absent', '`needle.*y` or `absent`'],
  ] as const) {
    const answer = await search({ pattern, output_mode: 'content' });
    assert.match(answer, /\[results truncated, try being more specific/);
    assert.ok(answer.includes(note), pattern);
    assert.ok(answer.length > 79_000 && answer.length <= 80_000, pattern);
  }
});

test('grep shows paths outside the folder as they are and does not follow links out of the search root', async (t) => {
  const root = realpathSync(scratch(t));
  const outside = realpathSync(scratch(t));
  writeFileSync(join(outside, 'far.txt'), 'needle far away\n');
  mkdirSync(join(root, 'inner'));
  let linked = true;
  try {
    symlinkSync(join(outside, 'far.txt'), join(root, 'inner', 'link.txt'));
  } catch {
    linked = false; // Windows without the right to make links
  }
  const run = grep(root);
  if (linked)
    assert.equal(await run({ pattern: 'needle' }), 'No matches found');
  assert.equal(
    await run({ pattern: 'needle', path: outside, output_mode: 'content' }),
    `${realpathSync.native(join(outside, 'far.txt')).split(sep).join('/')}:\n  1: needle far away`,
  );
});

test('the byte prefilter cannot miss a match: the line rules stay as they were', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(join(root, 'span.txt'), 'a\nb\n');
  writeFileSync(join(root, 'utf8.txt'), 'const 错误码 = 1;\n');
  writeFileSync(join(root, 'crlf.txt'), 'needle = 1\r\nprint\r\n');
  const run = grep(root);
  // The file bytes hold this pattern across a line end, but no single line does.
  assert.equal(await run({ pattern: 'a\nb' }), 'No matches found');
  // A multi-byte pattern is searched as the same bytes UTF-8 writes it as.
  assert.equal(await run({ pattern: '错误码' }), 'utf8.txt');
  assert.equal(
    await run({ pattern: '错误码', output_mode: 'content' }),
    'utf8.txt:\n  1: const 错误码 = 1;',
  );
  // A match on a CRLF line is found, with the trailing return character dropped as before.
  assert.equal(
    await run({ pattern: 'needle = 1', output_mode: 'content' }),
    'crlf.txt:\n  1: needle = 1',
  );
  // An empty pattern still matches every line.
  assert.equal(
    await run({ pattern: '', path: 'span.txt', output_mode: 'count' }),
    'span.txt: 2',
  );
});

test('grep names the files it could not search instead of claiming nothing matched', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(join(root, 'top.txt'), 'needle here\n');
  // One byte over the 10 MB limit, with the needle in it: the size is known before the read,
  // so the file was not looked in, whatever the pattern is.
  writeFileSync(
    join(root, 'big.txt'),
    Buffer.concat([
      Buffer.alloc(10 * 1024 * 1024, 0x78),
      Buffer.from('needle\n'),
    ]),
  );
  // Not valid UTF-8. An ASCII needle still shows up in the bytes, so the byte search passes
  // the file on and it is the failed decode that gets told.
  writeFileSync(
    join(root, 'gbk.txt'),
    Buffer.concat([Buffer.from('needle '), Buffer.from([0xff, 0xfe])]),
  );
  const run = grep(root);
  assert.equal(
    await run({ pattern: 'needle' }),
    'top.txt\n\n' +
      'Note: 2 files were not searched (1 over the 10 MB limit, 1 not UTF-8 text). ' +
      'A match could be in one of them: narrow the path or glob, or open the file with read_file.',
  );
  // With a non-ASCII pattern the decode is the filter, so a legacy 8-bit file is named as not
  // searched rather than reported as having no match: 错误 is two bytes, not one.
  writeFileSync(join(root, 'gbk2.txt'), Buffer.from([0xb4, 0xed, 0x0a])); // 错误 in GBK
  assert.match(
    await run({ pattern: '错误' }),
    /^No matches found\n\nNote: 3 files were not searched \(1 over the 10 MB limit, 2 not UTF-8 text\)/,
  );
});

test('binary and credential files are declared exclusions, not coverage gaps', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(join(root, 'ok.txt'), 'needle\n');
  writeFileSync(join(root, '.env'), 'needle=secret\n');
  writeFileSync(join(root, 'blob.bin'), Buffer.from('needle\0binary'));
  const run = grep(root);
  // docs/tools.md states these two are skipped by rule, so a search stays free of the note.
  assert.equal(await run({ pattern: 'needle' }), 'ok.txt');
});

test('the reader tells a vanished file from a refused one', (t) => {
  const root = realpathSync(scratch(t));
  const sandbox = new Sandbox(root);
  // Between the walk and the read a file can go away: nothing there could have held a
  // match, so the search does not claim a gap.
  assert.deepEqual(
    readSearchableFile(sandbox, join(root, 'gone.txt'), root, true),
    { excluded: true },
  );
  // A read the operating system refuses is a gap the model has to hear about. A folder is
  // the portable way to make a read fail: the walk only lists files, so this path stands in
  // for the refusal, not for a search the model can ask for.
  mkdirSync(join(root, 'a-folder'));
  assert.deepEqual(
    readSearchableFile(sandbox, join(root, 'a-folder'), root, true),
    { skip: 'unreadable' },
  );
});

test('the coverage note comes before the note about a hit match cap', async (t) => {
  const root = realpathSync(scratch(t));
  writeFileSync(join(root, 'hit.txt'), 'hit\nhit\nhit\n');
  writeFileSync(
    join(root, 'big.txt'),
    Buffer.alloc(10 * 1024 * 1024 + 1, 0x78),
  );
  const run = grep(root);
  assert.equal(
    await run({ pattern: 'hit', output_mode: 'count', max_count: 2 }),
    `hit.txt: 2\n\nNote: 1 file was not searched (1 over the 10 MB limit). ` +
      'A match could be in one of them: narrow the path or glob, or open the file with read_file.' +
      `\n\n${GREP_TRUNCATION_NOTE}`,
  );
});

test('task requires subagent_type, and a call without it starts nothing', async (t) => {
  const root = scratch(t);
  const model = new ScriptedModel([
    {
      message: {
        id: 'main',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'task', name: 'task', args: { description: 'look around' } },
        ],
      },
    },
    { message: { id: 'end', role: 'assistant', content: 'done' } },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  const task = runtime.harness.tools.find((tool) => tool.name === 'task')!;
  assert.deepEqual((task.parameters as { required: string[] }).required, [
    'description',
    'subagent_type',
  ]);
  await runtime.harness.run('delegate');
  assert.equal(model.requests.length, 2);
  const result = model.requests[1]!.messages.at(-1)!;
  assert.equal(result.role, 'tool');
  assert.match(result.content, /subagent_type/);
  assert.match(result.content, /no work was done/);
});

test('a match in a very long line is shown as windows around the matches, with offsets read_file takes; a line of ordinary length is shown whole', async (t) => {
  const root = realpathSync(scratch(t));
  const cell = (n: number) =>
    `{"id":${n},"title":"节点 ${n} needle-${n}","text":"${'填充'.repeat(400)}"}`;
  const oneLine =
    '[' + Array.from({ length: 7 }, (_, n) => cell(n)).join(',') + ']';
  writeFileSync(join(root, 'subject.json'), oneLine + '\n');
  writeFileSync(join(root, 'short.txt'), 'a needle- on a short line\n');
  const run = grep(root);
  const answer = await run({ pattern: 'needle-', output_mode: 'content' });
  assert.match(answer, /short\.txt:\n {2}1: a needle- on a short line/);
  const chars = Array.from(oneLine).length;
  assert.match(
    answer,
    new RegExp(
      `subject\\.json:\\n  1: \\[line of ${chars} characters with 7 matches, the first 5 shown; read_file with char_offset and char_limit reads more of it\\]`,
    ),
  );
  const windows = [...answer.matchAll(/^ {4}char_offset (\d+): (.*)$/gm)];
  assert.equal(windows.length, 5);
  assert.ok(
    answer.length < 5000,
    `the answer is ${answer.length} characters, not the whole line`,
  );
  const tools = buildTools(new Sandbox(root));
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  for (const [index, window] of windows.entries()) {
    assert.match(window[2]!, new RegExp(`needle-${index}`));
    const call = prepareToolCall(
      {
        id: 'read',
        name: 'read_file',
        args: {
          file_path: 'subject.json',
          char_offset: Number(window[1]),
          char_limit: 600,
        },
      },
      tools,
    );
    assert.match(
      await call.tool.run(call.call.args, context),
      new RegExp(`needle-${index}`),
    );
  }
  assert.equal(
    matchedLine('x'.repeat(MAX_LINE_CHARS), 'x'),
    'x'.repeat(MAX_LINE_CHARS),
  );
  assert.match(
    matchedLine('y'.repeat(MAX_LINE_CHARS) + 'needle', 'needle'),
    /^\[line of 2006 characters with 1 match; /,
  );
});

test('many matches in long lines are looked through for saved secrets only as far as the result reaches', async (t) => {
  const root = project(t);
  const line = `${'a'.repeat(MAX_LINE_CHARS)}needle${'b'.repeat(3000)}\n`;
  writeFileSync(join(root, 'many.txt'), line.repeat(2000));
  let calls = 0;
  const text = await buildTools(new Sandbox(root))
    .find((tool) => tool.name === 'grep')!
    .run(
      {
        pattern: 'needle',
        path: 'many.txt',
        output_mode: 'content',
        max_count: 5000,
      },
      {
        signal: new AbortController().signal,
        sessionId: 'test',
        shown: (text) => {
          calls++;
          return text;
        },
      },
    );
  assert.ok(text.length > 75_000 && text.length <= 80_000, String(text.length));
  assert.ok(calls < 500, String(calls));
});

test('a long line that holds several alternatives says how often it holds any of them, and shows each', async (t) => {
  const root = project(t);
  const gap = '-'.repeat(1200);
  writeFileSync(
    join(root, 'long.txt'),
    `cookie${gap}header${gap}cookie${gap}status${gap}`,
  );
  const answer = await grep(root)({
    pattern: 'cookie|header|status',
    path: 'long.txt',
    output_mode: 'content',
  });
  assert.match(answer, /with 4 matches/);
  for (const word of ['cookie', 'header', 'status'])
    assert.match(answer, new RegExp(`char_offset \\d+: .*${word}`));
});

test('a window of a very long line does not cut a character in two', () => {
  const line =
    'y'.repeat(2100) +
    '😀' +
    'z'.repeat(239) +
    'needle' +
    'z'.repeat(239) +
    '😀' +
    'w'.repeat(100);
  const shown = matchedLine(line, 'needle');
  assert.equal(Buffer.from(shown).toString(), shown);
  assert.match(shown, /\n {4}char_offset 2100: …😀z{239}needlez{239}😀…$/);
});

test('a pattern is split into plain alternatives only where | and .* are all the regex it uses', () => {
  assert.deepEqual(plainAlternatives('a b|c\\.d.*e'), [['a b'], ['c.d', 'e']]);
  assert.deepEqual(plainAlternatives('one\\|two'), [['one'], ['two']]);
  for (const pattern of ['plain', 'a|', '|', '.*', 'a[bc]|d', 'a\\d', '^a|b'])
    assert.equal(plainAlternatives(pattern), undefined, pattern);
});

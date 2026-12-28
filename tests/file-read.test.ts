import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import stripAnsi from 'strip-ansi';
import { AgentRuntime } from '../src/runtime.js';
import { readTextContentWindow, readTextPieces } from '../src/file_read.js';
import { Sandbox } from '../src/sandbox.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { prepareToolCall } from '../src/tool_call_compat.js';
import { buildTools } from '../src/tools.js';
import { resultRows } from '../src/tui/tool_rows.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

test('file pagination skips zero-based source lines and accepts CRLF, CR and EOF without a phantom row', async (t) => {
  const root = scratch(t);
  const tools = buildTools(new Sandbox(root));
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  for (const separator of ['\n', '\r\n', '\r']) {
    for (const finalNewline of ['', separator]) {
      writeFileSync(
        join(root, 'lines.txt'),
        ['one', 'two', '', 'four'].join(separator) + finalNewline,
      );
      const read = async (offset: number, limit: number) => {
        const call = prepareToolCall(
          {
            id: 'read',
            name: 'read_file',
            args: { file_path: 'lines.txt', offset, limit },
          },
          tools,
        );
        return call.tool.run(call.call.args, context);
      };
      assert.equal(await read(0, 1), '1\tone');
      assert.equal(await read(1, 2), '2\ttwo\n3\t');
      assert.equal(await read(-2, 1), '1\tone');
      assert.equal(await read(3, 20), '4\tfour');
      assert.match(await read(0, 0), /no lines were read/);
      assert.match(await read(0, -3), /no lines were read/);
      assert.match(await read(4, 1), /offset 4.*4 lines.*0\.\.3/);
      assert.match(await read(120, 1), /offset 120.*4 lines.*0\.\.3/);
    }
  }
});

test('reads retain requested large windows, bound long rows and distinguish blank files from zero-line requests', async (t) => {
  const root = scratch(t);
  const tool = buildTools(new Sandbox(root)).find(
    (tool) => tool.name === 'read_file',
  )!;
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  writeFileSync(
    join(root, 'large.txt'),
    Array.from({ length: 3001 }, (_, i) => `line ${i + 1}`).join('\n'),
  );
  const rows = (
    await tool.run({ file_path: 'large.txt', limit: 3000 }, context)
  ).split('\n');
  assert.equal(rows.length, 3000);
  assert.equal(rows.at(-1), '3000\tline 3000');
  writeFileSync(join(root, 'long.txt'), 'x'.repeat(3000));
  assert.equal(
    await tool.run({ file_path: 'long.txt' }, context),
    `1\t${'x'.repeat(2000)}…\nSystem reminder: long line window (line 1 chars 0..2000 of 3000; pass char_offset=2000 (with char_limit=2000) to continue).`,
  );
  for (const contents of ['', ' \r\n\t']) {
    writeFileSync(join(root, 'blank.txt'), contents);
    assert.match(
      await tool.run({ file_path: 'blank.txt', limit: 0 }, context),
      /File exists but has empty contents/,
    );
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    tool.run(
      { file_path: 'large.txt' },
      { ...context, signal: controller.signal },
    ),
    { name: 'AbortError' },
  );
});

test('paged file results reach the next model request and remain identical after reopening the session', async (t) => {
  const root = scratch(t);
  writeFileSync(join(root, 'source.txt'), 'alpha\nbeta\ngamma\ndelta\n');
  const model = new ScriptedModel([
    {
      message: {
        id: 'read',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'page',
            name: 'read_file',
            args: { file_path: 'source.txt', offset: 2, limit: 2 },
          },
        ],
      },
    },
    { message: { id: 'answer', role: 'assistant', content: 'done' } },
  ]);
  const options = isolatedRuntimeOptions(t, {
    workspace: root,
    home: join(root, 'home'),
    settings: defaultSettings(),
    model,
  });
  const runtime = new AgentRuntime(options);
  cleanup(t, () => runtime.close());
  const harness = runtime.harness;
  await harness.run('Read the last two lines');
  const result = model.requests[1]!.messages.find(
    (message) => message.role === 'tool',
  )!;
  assert.equal(result.content, '3\tgamma\n4\tdelta');
  const sessionId = runtime.session.id;
  await runtime.close();
  const reopened = new AgentRuntime(options);
  cleanup(t, () => reopened.close());
  assert.equal(
    reopened.store
      .messages(sessionId)
      .find((message) => message.role === 'tool')!.content,
    result.content,
  );
});

test('read_file pages long lines by Unicode code points with char_offset and char_limit', async (t) => {
  const root = scratch(t);
  const tool = buildTools(new Sandbox(root)).find(
    (entry) => entry.name === 'read_file',
  )!;
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  const body =
    'a'.repeat(1999) + '😀' + 'middle-marker-' + 'b'.repeat(2980) + 'end!';
  writeFileSync(join(root, 'huge.txt'), body);

  const head = await tool.run({ file_path: 'huge.txt' }, context);
  assert.ok(!head.includes('\uFFFD'));
  assert.equal(
    head,
    `1\t${'a'.repeat(1999)}😀…\nSystem reminder: long line window (line 1 chars 0..2000 of 4998; pass char_offset=2000 (with char_limit=2000) to continue).`,
  );

  const mid = await tool.run(
    { file_path: 'huge.txt', char_offset: 2000, char_limit: 500 },
    context,
  );
  assert.match(mid, /^1\t…middle-marker-b+/);
  assert.match(mid, /char_offset=2500 \(with char_limit=500\)/);

  const tail = await tool.run(
    { file_path: 'huge.txt', char_offset: 4990, char_limit: 50 },
    context,
  );
  assert.equal(
    tail,
    '1\t…bbbbend!\nSystem reminder: long line window (line 1 chars 4990..4998 of 4998).',
  );

  const past = await tool.run(
    { file_path: 'huge.txt', char_offset: 5000, char_limit: 50 },
    context,
  );
  assert.match(
    past,
    /no characters were read.*longest line is 4998 characters/,
  );
});

test('a read that a limit of the tool ends says so and how to go on, and never comes to more than the model is given', async (t) => {
  const root = scratch(t);
  const tool = buildTools(new Sandbox(root)).find(
    (entry) => entry.name === 'read_file',
  )!;
  const context = { signal: new AbortController().signal, sessionId: 'test' };
  const read = (args: Record<string, unknown>) =>
    tool.run({ file_path: 'file.txt', ...args }, context);
  // More lines than a call gives without a limit of its own
  writeFileSync(
    join(root, 'file.txt'),
    Array.from({ length: 2600 }, (_, i) => `row ${i + 1}`).join('\n'),
  );
  let rows = (await read({})).split('\n');
  assert.equal(rows.length, 2001);
  assert.equal(rows[1999], '2000\trow 2000');
  assert.equal(
    rows[2000],
    'System reminder: lines 1-2000 of 2600. Pass offset=2000 to read on.',
  );
  rows = (await read({ offset: 2000 })).split('\n');
  assert.deepEqual(
    [rows[0], rows.at(-1)],
    ['2001\trow 2001', '2600\trow 2600'],
  );
  // A window the call asked for ends where it said, without a word
  rows = (await read({ offset: 10, limit: 20 })).split('\n');
  assert.deepEqual([rows.length, rows.at(-1)], [20, '30\trow 30']);

  // Fewer lines than that, and more characters than an answer holds: the parts are the whole
  // file, and none of them is so long that the model would get its start alone
  const lines = Array.from(
    { length: 1400 },
    (_, i) => `${i + 1} ` + 'word '.repeat(20),
  );
  writeFileSync(join(root, 'file.txt'), lines.join('\n'));
  const seen: string[] = [];
  let parts = 0;
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const answer: string = await read({ offset });
    parts++;
    assert.ok(answer.length <= 80000, String(answer.length));
    const next: RegExpExecArray | null =
      /\nSystem reminder: lines (\d+)-(\d+) of 1400, as many as one answer holds\. Pass offset=(\d+) to read on\.$/.exec(
        answer,
      );
    const body = next ? answer.slice(0, next.index) : answer;
    for (const row of body.split('\n')) {
      const [number, ...text] = row.split('\t');
      assert.equal(Number(number), seen.length + 1);
      seen.push(text.join('\t'));
    }
    if (next) {
      assert.equal(Number(next[1]), offset + 1);
      assert.equal(Number(next[2]), seen.length);
      assert.equal(Number(next[3]), seen.length);
    }
    offset = next ? seen.length : undefined;
  }
  assert.deepEqual(seen, lines);
  assert.ok(parts >= 2 && parts <= 3, String(parts));

  // One line alone is cut the same way, whatever the call asks for
  writeFileSync(join(root, 'file.txt'), 'x'.repeat(200000));
  const long = await read({ char_limit: 200000 });
  assert.ok(long.length <= 80000, String(long.length));
  assert.match(
    long,
    /line 1 chars 0\.\.75000 of 200000; pass char_offset=75000/,
  );
});

test('a folded read counts the lines of the file, not what the tool says after them, also in a session of an earlier version', () => {
  const shown = (content: string) =>
    resultRows(
      { id: 'read', name: 'read_file', args: { file_path: 'a.txt' } },
      { id: 'result', role: 'tool', content, tool_call_id: 'read' },
      { width: 60, expanded: false },
    ).map((row) => stripAnsi(row).trimEnd());
  for (const content of [
    '1\tone\n2\t\tindented\n3\t',
    '1\tone\n2\ttwo\n3\tthree\nSystem reminder: lines 1-3 of 9. Pass offset=3 to read on.',
    '1: one\n2:  two\n3: three',
  ])
    assert.deepEqual(shown(content), ['   ⎿ Read 3 lines · ctrl+o'], content);
});

test('write_file and apply_patch maintain per-session read state for subsequent edits', async (t) => {
  const root = scratch(t);
  const tools = buildTools(new Sandbox(root));
  const byName = new Map(tools.map((entry) => [entry.name, entry]));
  const context = { signal: new AbortController().signal, sessionId: 's1' };
  const other = { signal: new AbortController().signal, sessionId: 's2' };

  await byName
    .get('write_file')!
    .run({ file_path: 'fresh.txt', content: 'hello world\n' }, context);
  await byName.get('edit_file')!.run(
    {
      file_path: 'fresh.txt',
      old_string: 'hello',
      new_string: 'hi',
    },
    context,
  );
  await assert.rejects(
    byName.get('edit_file')!.run(
      {
        file_path: 'fresh.txt',
        old_string: 'hi',
        new_string: 'other',
      },
      other,
    ),
    /read_file must be called before editing/,
  );

  writeFileSync(join(root, 'existing.txt'), 'before\n');
  await byName
    .get('write_file')!
    .run({ file_path: 'existing.txt', content: 'after\n' }, context);
  await byName.get('edit_file')!.run(
    {
      file_path: 'existing.txt',
      old_string: 'after',
      new_string: 'edited',
    },
    context,
  );

  await byName.get('apply_patch')!.run(
    {
      patchText:
        '*** Begin Patch\n*** Add File: created.txt\n+one\n*** End Patch',
    },
    context,
  );
  await byName.get('edit_file')!.run(
    {
      file_path: 'created.txt',
      old_string: 'one',
      new_string: 'two',
    },
    context,
  );
  await byName.get('apply_patch')!.run(
    {
      patchText:
        '*** Begin Patch\n*** Update File: created.txt\n*** Move to: renamed.txt\n@@\n-two\n+three\n*** End Patch',
    },
    context,
  );
  await assert.rejects(
    byName.get('edit_file')!.run(
      {
        file_path: 'created.txt',
        old_string: 'three',
        new_string: 'four',
      },
      context,
    ),
    /read_file must be called/,
  );
  await byName.get('edit_file')!.run(
    {
      file_path: 'renamed.txt',
      old_string: 'three',
      new_string: 'four',
    },
    context,
  );
});

test('a text in pieces gives the lines that the whole text gives, wherever it is cut', async () => {
  async function* cut(text: string, size: number): AsyncGenerator<string> {
    for (let at = 0; at < text.length; at += size)
      yield text.slice(at, at + size);
    yield '';
  }
  for (const text of [
    'one\ntwo\r\nthree\rfour',
    'one\r\n\r\ntwo\r\n',
    '\r\r\n\n',
    'a\n\r',
    ' \n \n',
    'only',
    '\n',
  ])
    for (const size of [1, 2, 3, 100])
      for (const [offset, limit] of [
        [0, undefined],
        [1, 1],
        [9, 2],
      ] as const)
        assert.equal(
          await readTextPieces(cut(text, size), offset, limit),
          readTextContentWindow(text, offset, limit),
          JSON.stringify([text, size, offset]),
        );
});

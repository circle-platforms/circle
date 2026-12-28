import assert from 'node:assert/strict';
import fs, { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { InputParser } from '../src/ink/parse_keypress.js';
import { stripAnsi, stringWidth } from '../src/ink/string_width.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  setPalette,
} from '../src/ink/theme.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  Composer,
  cursorRow,
  visualLines,
  type ComposerHost,
} from '../src/tui/composer.js';
import { renderScreen } from '../src/tui/render.js';
import { SessionApp } from '../src/tui/session_app.js';
import type { Message, ModelResponse } from '../src/types.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

function session(
  t: Parameters<typeof scratch>[0],
  replies: Partial<ModelResponse>[] = [],
) {
  const root = scratch(t);
  const settings = defaultSettings();
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  const app = new SessionApp(root, root, settings);
  app.runtime = runtime;
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  cleanup(t, () => {
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    return ui.sessions?.close();
  });
  const parser = new InputParser();
  /** Bytes as a terminal sends them, through the real parser and key handling. */
  const feed = (bytes: string): void => {
    for (const event of parser.feed(bytes)) ui.handle(event);
  };
  const key = (name: string, char = ''): void =>
    ui.handle({ type: 'key', key: name, char });
  const type = (text: string): void => {
    for (const char of text) key(char, char);
  };
  const box = (): string[] => {
    const rows = rendered.map(stripAnsi);
    const top = rows.findLastIndex((row) => row.startsWith('╭'));
    const bottom = rows.findLastIndex((row) => row.startsWith('╰'));
    return rows.slice(top + 1, bottom).map((row) => row.slice(1, -1));
  };
  return {
    root,
    app,
    ui,
    runtime,
    model,
    feed,
    key,
    type,
    box,
    screen: () => rendered.map(stripAnsi),
    // Read through a call: an assert on the field must not narrow the next read
    list: () => app.state.completion,
    picker: () => app.state.picker,
  };
}
/** The size of the terminal for the rest of the test. */
function terminalSize(
  t: Parameters<typeof cleanup>[0],
  columns: number,
  rows: number,
): void {
  for (const [name, value] of Object.entries({ columns, rows })) {
    const own = Object.getOwnPropertyDescriptor(process.stdout, name);
    Object.defineProperty(process.stdout, name, { value, configurable: true });
    cleanup(t, () => {
      if (own) Object.defineProperty(process.stdout, name, own);
      else delete (process.stdout as any)[name];
    });
  }
}
function key(ui: any, name: string, char = ''): void {
  ui.handle({ type: 'key', key: name, char });
}
const answer = (content: string): Partial<ModelResponse> => ({
  message: { id: crypto.randomUUID(), role: 'assistant', content },
});

test('word keys move and delete by word, ctrl+k and ctrl+u clear, and ctrl+y puts back the last cut', (t) => {
  const { app, feed, type } = session(t);
  type('one two three');
  feed('\x1bb'); // alt+b
  assert.equal(app.state.draftCursor, 8);
  feed('\x17'); // ctrl+w
  assert.equal(app.state.draft, 'one three');
  assert.equal(app.state.draftCursor, 4);
  feed('\x19'); // ctrl+y
  assert.equal(app.state.draft, 'one two three');
  assert.equal(app.state.draftCursor, 8);
  feed('\x1b[1;3D'); // alt+left
  assert.equal(app.state.draftCursor, 4);
  feed('\x1b[1;5D'); // ctrl+left
  assert.equal(app.state.draftCursor, 0);
  feed('\x1bf'); // alt+f
  assert.equal(app.state.draftCursor, 3);
  feed('\x1b[1;5C'); // ctrl+right
  assert.equal(app.state.draftCursor, 7);
  feed('\x1b[1;3C'); // alt+right
  assert.equal(app.state.draftCursor, 13);
  feed('\x1b\x7f'); // alt+backspace
  assert.equal(app.state.draft, 'one two ');
  feed('\x01\x1bd'); // ctrl+a, alt+d
  assert.equal(app.state.draft, ' two ');
  assert.equal(app.state.draftCursor, 0);
  feed('\x1b[1;3C\x0b'); // alt+right, ctrl+k
  assert.equal(app.state.draft, ' two');
  feed('\x01\x19'); // ctrl+a, ctrl+y: the last cut was the trailing space
  assert.equal(app.state.draft, '  two');
  // A line break separates words as a space does
  feed('\x05\x0aline\x17\x17'); // ctrl+e, ctrl+j, "line", ctrl+w twice
  assert.equal(app.state.draft, '  ');
  feed('\x15'); // ctrl+u
  assert.equal(app.state.draft, '');
  assert.equal(app.state.draftCursor, 0);
});

test('ctrl+u deletes back to the start of its line and reads the draft no more often for a longer line', () => {
  const erase = (draft: string, cursor: number) => {
    let text = draft;
    let reads = 0;
    const state = {
      get draft() {
        reads++;
        return text;
      },
      set draft(value: string) {
        text = value;
      },
      draftCursor: cursor,
    };
    new Composer(state, {} as ComposerHost).edit('ctrl+u', '');
    return { text, cursor: state.draftCursor, reads };
  };
  const short = erase('一二 end', 5);
  assert.deepEqual([short.text, short.cursor], ['d', 0]);
  const long = erase('first\n' + '字 x'.repeat(1000) + 'end\nlast', 3006);
  assert.deepEqual([long.text, long.cursor], ['first\nend\nlast', 6]);
  assert.equal(long.reads, short.reads);
});

test('text and cursor keys of one read are drawn once, and any other key finds the frame drawn', async (t) => {
  const { app, ui, root, model, runtime, key, box, list, picker } = session(t, [
    answer('ok'),
  ]);
  // The draft at every frame
  let frames: string[] = [];
  const render = ui.screen.render;
  ui.screen.render = (...args: unknown[]) => {
    frames.push(app.state.draft);
    render(...args);
  };
  const read = (data: string): string[] => {
    frames = [];
    ui.dataListener(data);
    return frames;
  };
  assert.deepEqual(read('检查 the build\x1b[D\x1b[D\x7f\x1bbX'), [
    '检查 the Xbuld',
  ]);
  assert.deepEqual(
    box().map((row) => row.trimEnd()),
    [' › 检查 the X▏buld'],
  );
  // Outside a read, as for an esc the parser waited for, every key is drawn
  frames = [];
  key('a', 'a');
  key('b', 'b');
  assert.deepEqual(frames, ['检查 the Xabuld', '检查 the Xabbuld']);
  // enter, a click and the wheel act on a frame that has the text before them
  assert.equal(read('\x15\x0bsend this\rnext')[0], 'send this');
  assert.equal(app.state.draft, 'next');
  await until(() => model.requests.length === 1 && !runtime.busy);
  assert.equal(model.requests[0]!.messages.at(-1)!.content, 'send this');
  assert.equal(read(' one\x1b[<0;5;5M\x1b[<0;5;5m two')[0], 'next one');
  assert.equal(read(' three\x1b[<64;5;5M')[0], 'next one two three');
  // So do the keys of a list: it opens while its word is typed, and tab takes its entry
  writeFileSync(join(root, 'zebra.txt'), 'x');
  read('\x15see @zeb\t');
  assert.equal(app.state.draft, 'see @zebra.txt ');
  assert.equal(list(), undefined);
  read('\x15/mod');
  assert.ok(list()!.items.length > 1);
  // An empty box: ? shows the shortcuts, and what follows goes in the box
  read('\x15?why');
  assert.match(app.state.notices.at(-1)!, /^Keyboard shortcuts:/);
  assert.equal(app.state.draft, 'why');
  // Typed text goes to a list or a search that an earlier key of the read opened
  read('\x15\x12send');
  assert.equal(app.state.historySearch?.query, 'send');
  assert.equal(app.state.draft, 'send this');
  read('\x1b[27u\x15');
  ui.picker('Pick', [{ key: 'a', label: 'alpha' }], () => {});
  read('alp');
  assert.equal(picker()!.query, 'alp');
  assert.equal(app.state.draft, '');
});

test('the screen after one read is the screen after its keys one by one, with less than half the frames', async (t) => {
  const { app, ui, feed, screen } = session(t, [answer('text\n\n'.repeat(60))]);
  await app.submit('question');
  let frames = 0;
  const render = ui.screen.render;
  ui.screen.render = (...args: unknown[]) => {
    frames++;
    render(...args);
  };
  const words =
    '请检查这个模块的输出 and explain why the build fails, 然后修改 ';
  const [left, right, up, newline] = ['\x1b[D', '\x1b[C', '\x1b[A', '\n'];
  for (const [height, back] of [
    [24, false],
    [24, true],
    [11, true],
  ] as const) {
    terminalSize(t, 40, height);
    for (const keys of [
      words,
      words.repeat(12),
      words.repeat(12) + left.repeat(300) + right.repeat(90),
      newline.repeat(12) + 'x' + left.repeat(9) + 'y' + right.repeat(4),
      words.repeat(9) + up.repeat(7) + '\x1b[3~' + newline + right.repeat(80),
      words.repeat(9) + '\x7f'.repeat(330) + newline.repeat(3) + '\x01',
    ]) {
      const drawn = (send: (data: string) => void) => {
        ui.composer.clear();
        app.state.draftTop = undefined;
        app.state.scroll = 0;
        app.state.promptAnchor = undefined;
        ui.repaint();
        if (back) feed('\x1b[<64;2;2M'.repeat(5));
        frames = 0;
        send(keys);
        const { draft, draftCursor, draftTop, scroll, view } = app.state;
        return { screen: screen(), draft, draftCursor, draftTop, scroll, view };
      };
      const one = drawn(feed);
      const each = frames;
      assert.equal(one.scroll > 0, back);
      assert.deepEqual(
        drawn((data) => ui.dataListener(data)),
        one,
      );
      assert.ok(frames * 2 < each, `${frames} frames for ${each} keys`);
    }
  }
});

test('scrolled back in a short window, one read leaves the conversation where its keys one by one leave it', async (t) => {
  const { app, ui, feed, screen, runtime } = session(t, [
    answer('text\n\n'.repeat(60)),
  ]);
  await app.submit('question');
  terminalSize(t, 40, 11);
  const { messages } = runtime.harness;
  const said = messages.length;
  const draft = 'a\nb\nc\nd';
  const [start, search, right, cut] = ['\x01', '\x12', '\x1b[C', '\x0b'];
  for (const [what, typed, keys, reply] of [
    ['a reply came since the last frame', draft, 'x\n', 'more\n\n'.repeat(9)],
    ['a completion list closes', '', '/ \n', ''],
    ['a history search ends', draft + start, search + right + cut, ''],
  ] as const) {
    const after = (send: (data: string) => void) => {
      ui.composer.clear();
      messages.length = said;
      app.state.draftTop = undefined;
      app.state.scroll = 0;
      app.state.promptAnchor = undefined;
      feed(typed + '\x1b[<64;2;2M'.repeat(5));
      if (reply) messages.push(answer(reply).message as Message);
      send(keys);
      const { draft, scroll, viewport } = app.state;
      return { screen: screen(), draft, scroll, viewport };
    };
    const one = after(feed);
    assert.ok(one.scroll > 0);
    assert.deepEqual(
      after((data) => ui.dataListener(data)),
      one,
      what,
    );
  }
});

test('backslash then enter breaks the line and enter then sends the draft with the break', async (t) => {
  const { app, model, feed, type, runtime } = session(t, [answer('ok')]);
  type('first\\');
  feed('\r');
  assert.equal(app.state.draft, 'first\n');
  assert.equal(model.requests.length, 0);
  type('second');
  feed('\r');
  await until(() => model.requests.length === 1 && !runtime.busy);
  assert.equal(model.requests[0]!.messages.at(-1)!.content, 'first\nsecond');
  assert.equal(app.state.draft, '');
});

test('up and down move between the rows of a multiline draft and browse the history only from the first or last row', async (t) => {
  const { app, key, type, feed, runtime, model } = session(t, [answer('ok')]);
  type('older');
  key('enter', '\r');
  await until(() => model.requests.length === 1 && !runtime.busy);
  type('abcdef');
  feed('\x0a'); // ctrl+j
  type('xy');
  feed('\x0a');
  type('last line');
  assert.equal(app.state.draft, 'abcdef\nxy\nlast line');
  key('left');
  key('left'); // column 7 of the last row
  key('up'); // "xy" is shorter: its end
  assert.equal(app.state.draftCursor, 9);
  key('up'); // back to column 2 of the first row
  assert.equal(app.state.draftCursor, 2);
  key('up'); // the first row: the history
  assert.equal(app.state.draft, 'older');
  key('down'); // browsing: ↓ goes back to the draft, not down a row
  assert.equal(app.state.draft, 'abcdef\nxy\nlast line');
  key('ctrl+a');
  key('down');
  assert.equal(app.state.draftCursor, 7);
  key('down');
  key('down'); // the last row going down: nothing to browse, the draft stays
  assert.equal(app.state.draft, 'abcdef\nxy\nlast line');
  // ctrl+u deletes back to the start of the current line, not the lines above it
  key('ctrl+e');
  key('ctrl+u');
  assert.equal(app.state.draft, 'abcdef\nxy\n');
  key('ctrl+a');
  key('ctrl+k');
  assert.equal(app.state.draft, '');
  const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  type(words);
  const before = app.state.draftCursor;
  key('up');
  assert.ok(app.state.draftCursor < before);
  assert.equal(app.state.draft, words);
});

test('the box wraps long lines at spaces and follows the cursor instead of always showing the last rows', (t) => {
  const { app, ui, box, key, type } = session(t);
  const words = Array.from({ length: 40 }, (_, i) => `w${i}xyz`).join(' ');
  type(words);
  ui.repaint();
  const wrapped = box();
  assert.ok(wrapped.length > 1);
  const text = wrapped.map((row) => row.slice(3).replace('▏', '').trimEnd());
  for (const row of text)
    assert.match(row, /^(w\d+xyz)( w\d+xyz)*$/, `cut inside a word: ${row}`);
  assert.equal(text.join(' '), words);
  for (const row of ui.frameRows) assert.equal(stringWidth(row), 80);
  key('ctrl+u');
  for (let line = 1; line <= 12; line++) {
    type(`line ${line}`);
    if (line < 12) key('ctrl+j');
  }
  ui.repaint();
  // 24 rows: at most 7 in the box (30%), the last ones while the cursor is at the end
  let rows = box();
  assert.equal(rows.length, 7);
  assert.equal(rows.at(-1), '   line 12▏'.padEnd(78));
  assert.ok(rows[0]!.startsWith('   line 6'));
  key('ctrl+a');
  ui.repaint();
  rows = box();
  assert.equal(rows[0], ' › ▏line 1'.padEnd(78));
  assert.ok(rows.at(-1)!.startsWith('   line 7'));
  // Going down only scrolls once the cursor leaves the view
  for (let i = 0; i < 7; i++) key('down');
  ui.repaint();
  rows = box();
  assert.ok(rows[0]!.startsWith('   line 2'));
  assert.ok(rows.at(-1)!.startsWith('   ▏line 8'));
  assert.equal(app.state.draftTop, 1);
});

test('rows break after the last space that fits and the cursor at a wrap shows on the next row', () => {
  const chars = Array.from('alpha beta gamma');
  const text = (rows: [number, number][]): string[] =>
    rows.map(([start, end]) => chars.slice(start, end).join(''));
  assert.deepEqual(text(visualLines(chars, 11)), ['alpha beta ', 'gamma']);
  assert.deepEqual(text(visualLines(chars, 10)), ['alpha beta', 'gamma']);
  assert.deepEqual(text(visualLines(chars, 8)), ['alpha ', 'beta ', 'gamma']);
  // The space at the break starts no row; a word longer than the row is cut
  const long = Array.from('abcdefghij klm');
  assert.deepEqual(
    visualLines(long, 4).map(([s, e]) => long.slice(s, e).join('')),
    ['abcd', 'efgh', 'ij ', 'klm'],
  );
  const cut = visualLines(Array.from('abcdefgh'), 4);
  assert.equal(cursorRow(cut, 4), 1);
  const broken = visualLines(Array.from('ab\ncd'), 10);
  assert.equal(cursorRow(broken, 2), 0);
  assert.equal(cursorRow(broken, 3), 1);
  // Chinese takes two columns
  const wide = Array.from('中文中文');
  assert.deepEqual(visualLines(wide, 5), [
    [0, 2],
    [2, 4],
  ]);
});

test('draft wrapping keeps CJK punctuation with its text and preserves cursor indexes', () => {
  for (const [text, width, expected] of [
    ['中文，后', 4, ['中', '文，', '后']],
    ['中中中中，。后', 8, ['中中中', '中，。后']],
    ['甲（乙丙丁', 4, ['甲', '（乙', '丙丁']],
    ['中文，\n后文。', 4, ['中', '文，', '后', '文。']],
  ] as const) {
    const chars = Array.from(text);
    const rows = visualLines(chars, width);
    assert.deepEqual(
      rows.map(([start, end]) => chars.slice(start, end).join('')),
      expected,
    );
    for (const [start, end] of rows)
      assert.ok(stringWidth(chars.slice(start, end).join('')) <= width);
  }
  const rows = visualLines(Array.from('中文，后'), 4);
  assert.equal(cursorRow(rows, 1), 1);
  assert.equal(cursorRow(rows, 2), 1);
  assert.equal(cursorRow(rows, 3), 2);
  // Even a console narrower than a punctuation pair must terminate.
  assert.deepEqual(visualLines(Array.from('中，'), 2), [
    [0, 1],
    [1, 2],
  ]);
  // Moving the break back never makes the next row wider than the box, and never
  // crosses a space, where a mark may start the row
  for (const [text, width] of [
    ['ok' + '！'.repeat(30), 44],
    ['a中，，', 5],
    ['ab！」）', 6],
    ['ab 。中', 3],
  ] as const) {
    const chars = Array.from(text);
    for (const [start, end] of visualLines(chars, width))
      assert.ok(
        stringWidth(chars.slice(start, end).join('')) <= width,
        `${text} at ${width}`,
      );
  }
  const spaced = Array.from('ab 。中');
  assert.deepEqual(
    visualLines(spaced, 3).map(([start, end]) =>
      spaced.slice(start, end).join(''),
    ),
    ['ab ', '。', '中'],
  );
});

test('typed and pasted Chinese wrap inside a narrow draft on both palettes and reach the model unchanged', async (t) => {
  const columns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'columns', {
    configurable: true,
    value: 50,
  });
  t.after(() => {
    if (columns) Object.defineProperty(process.stdout, 'columns', columns);
    else Reflect.deleteProperty(process.stdout, 'columns');
    setPalette(buildPalette(...DEFAULT_DARK));
  });
  const text = '中'.repeat(22) + '，。后文';
  for (const palette of [DEFAULT_DARK, DEFAULT_LIGHT]) {
    setPalette(buildPalette(...palette));
    for (const paste of [false, true]) {
      const f = session(t, [answer('received')]);
      if (paste) f.feed('\x1b[200~' + text + '\x1b[201~');
      else f.type(text);
      f.ui.repaint();
      const rows = f.box();
      assert.equal(rows.length, 2);
      assert.ok(
        rows.every((row) => stringWidth(row) === 48),
        rows.join('\n'),
      );
      assert.ok(
        rows.every((row) => !/^\s*[，。]/u.test(row)),
        rows.join('\n'),
      );
      assert.equal(f.app.state.draft, text);
      f.feed('\r');
      await until(() => f.model.requests.length === 1 && !f.runtime.busy);
      assert.equal(f.model.requests[0]!.messages.at(-1)!.content, text);
      assert.equal(
        f.runtime.store.messages(f.runtime.session.id)[0]!.content,
        text,
      );
    }
  }
});

test('a long paste becomes a placeholder: the model reads the paste, the transcript and history keep the placeholder, and /fork brings both back', async (t) => {
  const { app, ui, model, feed, type, runtime, screen, picker } = session(t, [
    answer('first'),
    answer('second'),
    answer('again'),
  ]);
  const pasted = 'line a\r\nline b\nline c\nline d';
  feed('\x1b[200~' + pasted + '\x1b[201~');
  assert.equal(app.state.draft, '[Pasted text #1 +3 lines]');
  type(' explain');
  feed('\x1b[200~short\npaste\x1b[201~');
  assert.equal(
    app.state.draft,
    '[Pasted text #1 +3 lines] explainshort\npaste',
  );
  key(ui, 'ctrl+a');
  key(ui, 'ctrl+k');
  feed('\x1b[200~' + 'x'.repeat(801) + '\x1b[201~');
  assert.equal(app.state.draft, '[Pasted text #2]');
  key(ui, 'ctrl+u');
  feed('\x1b[200~' + pasted + '\x1b[201~');
  type(' explain');
  feed('\r');
  await until(() => model.requests.length === 1 && !runtime.busy);
  assert.equal(
    model.requests[0]!.messages.at(-1)!.content,
    'line a\nline b\nline c\nline d explain',
  );
  const stored = runtime.harness.messages.find(
    (message) => message.role === 'user',
  )!;
  assert.equal(stored.display, '[Pasted text #3 +3 lines] explain');
  assert.deepEqual(stored.pastes, { '3': 'line a\nline b\nline c\nline d' });
  ui.repaint();
  assert.ok(
    screen().some((row) => row.includes('› [Pasted text #3 +3 lines] explain')),
  );
  assert.ok(!screen().some((row) => row.includes('line b')));
  assert.equal(
    (ui.history.items as string[]).at(-1),
    '[Pasted text #3 +3 lines] explain',
  );
  // Another message first, so the paste is known only from the stored message
  type('thanks');
  feed('\r');
  await until(() => model.requests.length === 2 && !runtime.busy);
  // /fork puts your message back with its paste, and sending it again sends the paste
  await app.command('fork', '');
  assert.match(picker()!.items[0]!.label, /Pasted text #3/);
  // the list starts on your last message; the paste is the one before it
  picker()!.handle('up', '');
  picker()!.handle('enter', '');
  await until(() => app.state.draft === '[Pasted text #3 +3 lines] explain');
  feed('\r');
  await until(() => model.requests.length === 3 && !app.runtime!.busy);
  assert.equal(
    model.requests[2]!.messages.at(-1)!.content,
    'line a\nline b\nline c\nline d explain',
  );
});

test('typing / or @ lists completions above the box: arrows move, tab takes, enter runs a command, esc hides it until the text changes', async (t) => {
  const { app, ui, root, model, feed, type, screen, list } = session(t);
  type('/hotk');
  assert.deepEqual(
    list()?.items.map((item) => item.value),
    ['/hotkeys'],
  );
  ui.repaint();
  const rows = screen();
  const title = rows.findIndex((row) => row.trim() === 'commands');
  assert.ok(title >= 0);
  assert.match(rows[title + 1]!, /^ {3}\/hotkeys {5}Show keyboard shortcuts/);
  assert.ok(rows[title + 2]!.startsWith('╭'));
  // esc closes the list and keeps the text; it opens again when the text changes
  key(ui, 'escape');
  assert.equal(list(), undefined);
  assert.equal(app.state.draft, '/hotk');
  type('e');
  assert.equal(list()?.items[0]!.value, '/hotkeys');
  feed('\r');
  assert.equal(app.state.draft, '');
  assert.match(app.state.notices.at(-1)!, /^Keyboard shortcuts:/);
  assert.equal(model.requests.length, 0);
  // ↑ ↓ wrap around the list; tab takes the marked entry
  type('/e');
  const names = list()!.items.map((item) => item.value);
  assert.ok(names.includes('/editor') && names.includes('/effort'));
  key(ui, 'up');
  assert.equal(list()!.focus, names.length - 1);
  key(ui, 'down');
  key(ui, 'down');
  assert.equal(list()!.focus, 1);
  key(ui, 'tab', '\t');
  assert.equal(app.state.draft, names[1] + ' ');
  assert.equal(list(), undefined);
  // Files: a folder lists what is in it, enter takes a file without sending
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'alpha.ts'), '');
  writeFileSync(join(root, 'src', 'beta.ts'), '');
  key(ui, 'ctrl+u');
  type('see @sr');
  assert.deepEqual(
    list()?.items.map((item) => item.label),
    ['src/'],
  );
  key(ui, 'tab', '\t');
  assert.equal(app.state.draft, 'see @src/');
  assert.deepEqual(
    list()?.items.map((item) => item.label),
    ['src/alpha.ts', 'src/beta.ts'],
  );
  ui.repaint();
  assert.ok(screen().some((row) => row.trim() === 'files'));
  key(ui, 'down');
  feed('\r');
  assert.equal(app.state.draft, 'see @src/beta.ts ');
  assert.equal(list(), undefined);
  assert.equal(model.requests.length, 0);
  // With the list closed, tab completes as far as the matches agree
  key(ui, 'ctrl+u');
  type('@src/a');
  key(ui, 'escape');
  key(ui, 'tab', '\t');
  assert.equal(app.state.draft, '@src/alpha.ts ');
  // The cursor sits on the space tab just added. Another tab must not add a second.
  key(ui, 'left');
  key(ui, 'tab', '\t');
  assert.equal(app.state.draft, '@src/alpha.ts ');
});

test('typing on in one @ word reads the folders of the project once, and the next word sees what was made since', (t) => {
  const { app, ui, root, feed, type, list } = session(t);
  for (let i = 0; i < 6; i++) {
    mkdirSync(join(root, `part${i}`, 'src'), { recursive: true });
    writeFileSync(join(root, `part${i}`, 'src', `widget_${i}.ts`), '');
  }
  const folders: string[] = [];
  const read = fs.readdirSync;
  const patch = (value: typeof read) => {
    fs.readdirSync = value;
    syncBuiltinESMExports();
  };
  patch(((path: string, ...rest: []) => {
    folders.push(relative(root, path));
    return read(path, ...rest);
  }) as typeof read);
  cleanup(t, () => patch(read));
  const walks = () =>
    folders.filter((path) => path === join('part3', 'src')).length;
  const labels = () =>
    list()?.items.map((item) => item.label.replaceAll('\\', '/')) ?? [];
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  type('see @widget');
  assert.equal(labels().length, 6);
  writeFileSync(join(root, 'part0', 'src', 'widget_new.ts'), '');
  type('_3');
  assert.deepEqual(labels(), ['part3/src/widget_3.ts']);
  feed('\x1b[D\x1b[D'); // ← ←
  assert.equal(labels().length, 6);
  feed('\x1b[C\x7f'); // →, backspace: `@widget3` with the cursor before the 3
  type('_');
  assert.equal(labels().length, 6);
  assert.equal(walks(), 1);
  // The top of the folder is read for every key: what is made there is offered at once
  writeFileSync(join(root, 'widget_top.md'), '');
  type('t');
  assert.deepEqual(labels(), ['widget_top.md']);
  feed('\x7f\x7f\x7f'); // backspace over `_t` and the `t` before it
  rmSync(join(root, 'widget_top.md'));
  now = 1999;
  type('t');
  assert.equal(walks(), 1);
  now = 2000;
  feed('\x7f');
  assert.equal(labels().length, 7);
  assert.equal(walks(), 2);
  // The word ends: the next one walks again
  feed('\x05');
  type(' @widget');
  assert.equal(labels().length, 7);
  assert.equal(walks(), 3);
  // So does a word in a box that was sent or cleared, and one in another folder
  for (const walked of [4, 5]) {
    ui.composer.clear();
    type('@widget');
    assert.equal(walks(), walked);
  }
  const other = scratch(t);
  mkdirSync(join(other, 'lib'));
  writeFileSync(join(other, 'lib', 'widget_other.ts'), '');
  ui.view.folder = other;
  type('_');
  assert.deepEqual(labels(), ['lib/widget_other.ts']);
  assert.equal(app.state.draft, '@widget_');
});

test('the completion list draws on the panel at full width on dark and light palettes', (t) => {
  const { app, ui, type } = session(t);
  type('/');
  for (const palette of [
    buildPalette(...DEFAULT_DARK),
    buildPalette(...DEFAULT_LIGHT),
  ]) {
    setPalette(palette);
    ui.repaint();
    const rows: string[] = ui.frameRows;
    const title = rows.findIndex((row) =>
      stripAnsi(row).startsWith(' commands'),
    );
    assert.ok(title >= 0);
    assert.match(stripAnsi(rows[title]!), /^ commands · 1\/\d+/);
    const background = (sgr: string): string => sgr.slice(2, -1);
    for (const row of rows.slice(title, title + 7)) {
      assert.equal(stringWidth(row), 80);
      assert.ok(
        row.includes(background(palette.panel_bg)) !==
          row.includes(background(palette.sel_bg)),
      );
    }
    assert.ok(rows[title + 1]!.includes(background(palette.sel_bg)));
    // A narrow screen cuts the labels, never past the width
    for (const width of [24, 40]) {
      const narrow = renderScreen({ ...app.state, welcome: [] }, width, 24);
      const at = narrow.findIndex((row) =>
        stripAnsi(row).startsWith(' commands'),
      );
      assert.ok(at >= 0);
      for (const row of narrow.slice(at))
        assert.equal(stringWidth(row), width, stripAnsi(row));
    }
  }
  setPalette(buildPalette(...DEFAULT_DARK));
});

test('an empty box shows the shortcuts on ? at once, and its scroll keys and arrows scroll the conversation', async (t) => {
  const { app, ui, type } = session(t);
  key(ui, '?', '?');
  assert.equal(app.state.draft, '');
  assert.match(app.state.notices.at(-1)!, /^Keyboard shortcuts:/);
  type('why?');
  assert.equal(app.state.draft, 'why?');
  key(ui, 'ctrl+u');
  app.state.notices.length = 0;
  app.state.notices.push(
    Array.from({ length: 80 }, (_, i) => `note ${i}`).join('\n'),
  );
  ui.repaint();
  const top = app.state.view!.maxScroll;
  assert.ok(top > 20);
  const shown = (note: string): boolean =>
    ui.frameRows.some((row: string) => stripAnsi(row).trim() === note);
  assert.ok(shown('note 79') && !shown('note 0'));
  key(ui, 'home');
  assert.equal(app.state.scroll, top);
  assert.ok(shown('note 0') && !shown('note 79'));
  key(ui, 'end');
  assert.equal(app.state.scroll, 0);
  assert.ok(shown('note 79'));
  key(ui, 'pageup');
  const half = Math.floor(app.state.view!.rows / 2);
  assert.equal(app.state.scroll, half);
  key(ui, 'pagedown');
  assert.equal(app.state.scroll, 0);
  // No history: ↑ ↓ scroll by 3 rows
  key(ui, 'up');
  assert.equal(app.state.scroll, 3);
  key(ui, 'down');
  assert.equal(app.state.scroll, 0);
  // With text, home and end move the cursor and the conversation stays
  type('abc');
  key(ui, 'home');
  assert.equal(app.state.draftCursor, 0);
  key(ui, 'pageup');
  assert.equal(app.state.scroll, 0);
  key(ui, 'end');
  assert.equal(app.state.draftCursor, 3);
});

test('esc esc clears the box and ctrl+y puts it back; only esc esc on an empty box opens the tree, and ctrl+c clears it but keeps it in the history', (t) => {
  const { app, ui, type, picker } = session(t);
  type('draft one');
  key(ui, 'escape');
  assert.equal(app.state.draft, 'draft one');
  assert.match(app.state.flash ?? '', /press esc again to clear/);
  // The hint stays for 1.8s. A second esc after the old 0.8s window still clears.
  ui.lastEscape = Date.now() - 1400;
  key(ui, 'escape');
  assert.equal(app.state.draft, '');
  assert.match(app.state.flash ?? '', /ctrl\+y restores/);
  key(ui, 'ctrl+y');
  assert.equal(app.state.draft, 'draft one');
  assert.equal(app.state.flash, '');
  key(ui, 'ctrl+u');
  assert.equal(app.state.draft, '');
  key(ui, 'escape'); // the first esc on an empty box: no tree yet
  assert.equal(picker(), undefined);
  key(ui, 'escape');
  // esc esc ran /tree, which has nothing to show in a new session
  assert.equal(app.state.flash, 'Nothing in this session yet');
  assert.equal(picker(), undefined);
  type('draft two');
  key(ui, 'ctrl+c');
  assert.equal(app.state.draft, '');
  assert.deepEqual(ui.history.items, ['draft two']);
  key(ui, 'up');
  assert.equal(app.state.draft, 'draft two');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import { ScreenRenderer } from '../src/ink/screen.js';
import { stripAnsi } from '../src/ink/string_width.js';
import { renderScreen, type ScreenState } from '../src/tui/render.js';
import { emptyUsage } from '../src/types.js';

function screenState(draft: string, draftCursor: number): ScreenState {
  return {
    messages: [],
    notices: [],
    welcome: [],
    draft,
    draftCursor,
    model: 'model-x',
    workspace: '/project/app',
    version: '1.0.0',
    busy: false,
    waiting: false,
    planMode: false,
    autoMode: false,
    todos: [],
    showThinking: true,
    showTools: false,
    streaming: '',
    thinking: '',
    usage: emptyUsage(),
    flash: '',
    started: Date.now(),
    scroll: 0,
    hiddenTurns: 0,
  };
}

test('a changed row is erased before it is written, so a full-width row keeps its last cell', () => {
  const writes: string[] = [];
  const screen = new ScreenRenderer((text) => writes.push(text));
  // A row as wide as the screen: after its last character the cursor sits on the last cell
  // with the wrap pending, and an EL there would erase that cell (the input box's right
  // border lost its ╮ │ ╯ that way).
  const row = 'x'.repeat(160);
  screen.render([row], { row: 1, col: 5 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0], `\x1b[1;1H\x1b[K${row}\x1b[1;5H\x1b[?25h`);
});

test('only changed rows are painted, and a row that went away is erased', () => {
  const writes: string[] = [];
  const screen = new ScreenRenderer((text) => writes.push(text));
  screen.render(['one', 'two']);
  screen.render(['one', 'two']);
  assert.equal(writes.length, 1);
  screen.render(['one']);
  assert.equal(writes.length, 2);
  assert.equal(writes[1], '\x1b[2;1H\x1b[K\x1b[?25l');
});

// What a terminal shows after the writes of a renderer: rows written whole, erased, and moved inside a scroll region.
class Shown {
  rows: string[];
  bytes = 0;
  constructor(height: number) {
    this.rows = Array.from({ length: height }, () => '');
  }
  write(text: string): void {
    this.bytes += Buffer.byteLength(text);
    let row = 0;
    let region = [0, this.rows.length - 1];
    for (const part of text.split(/(\x1b\[[?\d;]*[A-Za-z])/)) {
      const code = /^\x1b\[([?\d;]*)([A-Za-z])$/.exec(part);
      if (!code || code[2] === 'm') {
        this.rows[row] += part;
        continue;
      }
      const numbers = code[1]!.split(';').map(Number);
      if (code[2] === 'H') row = numbers[0]! - 1;
      else if (code[2] === 'K') this.rows[row] = '';
      else if (code[2] === 'r') {
        region = code[1]
          ? [numbers[0]! - 1, numbers[1]! - 1]
          : [0, this.rows.length - 1];
        row = 0;
      } else if (code[2] === 'S' || code[2] === 'T') {
        const [top, bottom] = region as [number, number];
        const moved = this.rows.slice(top, bottom + 1);
        const blank = Array.from({ length: numbers[0]! }, () => '');
        if (code[2] === 'S')
          (moved.splice(0, numbers[0]!), moved.push(...blank));
        else (moved.splice(-numbers[0]!), moved.unshift(...blank));
        this.rows.splice(top, bottom - top + 1, ...moved);
      } else assert.ok(['h', 'l'].includes(code[2]!), part);
    }
  }
}
const colourless = (rows: string[]) =>
  rows.map((row) => row.replace(/\x1b\[[\d;]*m/g, ''));

test('rows that moved are moved by the terminal, and what it shows is the frame after every one of them', () => {
  // A seeded sequence: the conversation turned both ways by any number of rows, with empty and
  // repeated rows in it, a head and a foot that stay or change, and a window that changes its height.
  let seed = 20261223;
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % below;
  };
  const story = Array.from({ length: 400 }, (_, index) =>
    index % 5 === 0
      ? ''
      : index % 7 === 0
        ? '  same row'
        : `\x1b[38;2;1;2;3m line ${index}\x1b[0m ${'·'.repeat(index % 40)}`,
  );
  for (const height of [6, 24, 60]) {
    const shown = new Shown(height);
    const screen = new ScreenRenderer((text) => shown.write(text));
    let at = 200;
    let tick = 0;
    for (let step = 0; step < 400; step++) {
      at = Math.max(0, Math.min(400 - height, at + random(13) - 6));
      if (random(3) === 0) tick++;
      const rows = [
        'head',
        ...story.slice(at, at + height - 3),
        `busy ${tick}`,
        '╰ foot ╯',
      ];
      // Something in the middle of the conversation changes while it moves.
      if (random(4) === 0) rows[1 + random(height - 3)] = `changed ${step}`;
      screen.render(rows, { row: height, col: 3 });
      assert.deepEqual(
        colourless(shown.rows),
        colourless(rows),
        `step ${step}`,
      );
    }
  }
});

test('one turn of the wheel writes the rows that came in, not the screen', () => {
  const height = 120;
  const story = Array.from({ length: 300 }, (_, index) =>
    ` ${index} `.padEnd(200, '─'),
  );
  const shown = new Shown(height);
  const screen = new ScreenRenderer((text) => shown.write(text));
  const frame = (at: number) => [...story.slice(at, at + height - 1), 'foot'];
  screen.render(frame(100));
  const whole = shown.bytes;
  for (const at of [97, 100]) {
    shown.bytes = 0;
    screen.render(frame(at));
    assert.deepEqual(colourless(shown.rows), frame(at));
    assert.ok(shown.bytes < whole / 20, `${shown.bytes} of ${whole} bytes`);
  }
});

test('a frame of several rows is marked as one, so that no terminal shows a row erased and not yet written', () => {
  const writes: string[] = [];
  const screen = new ScreenRenderer((text) => writes.push(text));
  screen.render(['one', 'two', 'three']);
  assert.ok(writes[0]!.startsWith('\x1b[?2026h'));
  assert.ok(writes[0]!.endsWith('\x1b[?2026l'));
  screen.render(['one', 'two', 'four']);
  assert.ok(!writes[1]!.includes('2026'));
});

test('the real cursor parks on the given cell and hides when no cell is given, re-parked after every paint', () => {
  const writes: string[] = [];
  const screen = new ScreenRenderer((text) => writes.push(text));
  screen.render(['a'], { row: 1, col: 5 });
  assert.ok(writes[0]!.endsWith('\x1b[1;5H\x1b[?25h'));
  // Nothing new to paint and the same cell: nothing is written.
  screen.render(['a'], { row: 1, col: 5 });
  assert.equal(writes.length, 1);
  // The cell moved: re-parked without repainting the rows.
  screen.render(['a'], { row: 1, col: 7 });
  assert.equal(writes.length, 2);
  assert.equal(writes[1], '\x1b[1;7H\x1b[?25h');
  // A paint moves the cursor, so the park is re-issued even when the cell is unchanged.
  screen.render(['b'], { row: 1, col: 7 });
  assert.ok(writes[2]!.endsWith('\x1b[1;7H\x1b[?25h'));
  // No composer on screen (a dialog owns it): the cursor hides.
  screen.render(['b'], undefined);
  assert.equal(writes[3], '\x1b[?25l');
});

test('while the conversation scrolls, the cursor shows nowhere but in the composer, wherever a frame is cut', async () => {
  // A terminal reads a frame in pieces and may draw after any character of it.
  const height = 24;
  const terminal = new xterm.Terminal({
    cols: 80,
    rows: height,
    allowProposedApi: true,
  });
  const story = Array.from({ length: 200 }, (_, index) =>
    ` line ${index} `.padEnd(20 + (index % 50), '·'),
  );
  const cell = { row: height - 1, col: 10 };
  const astray: string[] = [];
  let step = 0;
  let sent = '';
  let shown = false;
  let seen = 0;
  const screen = new ScreenRenderer((frame) => {
    for (const char of frame) {
      sent = (sent + char).slice(-6);
      if (sent === '\x1b[?25h') shown = true;
      if (sent === '\x1b[?25l') shown = false;
      if (!shown) {
        terminal.write(char);
        continue;
      }
      const during = step;
      // Called once this character is on the terminal, before the next one is.
      terminal.write(char, () => {
        seen++;
        const { cursorX, cursorY } = terminal.buffer.active;
        if (cursorY + 1 !== cell.row || cursorX + 1 !== cell.col)
          astray.push(`step ${during}: ${cursorY + 1};${cursorX + 1}`);
      });
    }
  });
  for (; step < 24; step++) {
    // Down through the conversation, then with one row changing at its end; once drawn anew.
    const at = Math.min(step * 3, 48);
    if (step === 10) screen.invalidate();
    screen.render(
      [...story.slice(at, at + height - 3), `busy ${step}`, '│ › hello │', ''],
      cell,
    );
  }
  await new Promise<void>((done) => terminal.write('', done));
  assert.deepEqual(astray.slice(0, 5), []);
  assert.ok(seen >= 24, 'the cursor is back after every frame');
  terminal.dispose();
});

test('the parked cell is the composer cursor: the ▏ cell of its draft line', () => {
  const cursor: { value?: { row: number; col: number } } = {};
  const rows = renderScreen(screenState('hello', 2), 40, 24, cursor);
  assert.ok(cursor.value, 'the composer is on screen');
  const line = stripAnsi(rows[cursor.value!.row - 1]!);
  assert.ok(line.includes('he▏llo'), line);
  assert.equal(cursor.value!.col, line.indexOf('▏') + 1);
});

test('a dialog owns the screen: no cell is parked', () => {
  const cursor: { value?: { row: number; col: number } } = {};
  const state = screenState('hello', 2);
  state.dialog = {
    title: 'question',
    body: 'pick one',
    options: ['yes', 'no'],
    focus: 0,
  };
  renderScreen(state, 40, 24, cursor);
  assert.equal(cursor.value, undefined);
});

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

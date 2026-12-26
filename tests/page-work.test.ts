// The pages that take over the screen, and the strip under all of them, are drawn on every beat
// and key: what a frame costs is counted here, without a clock, and what it shows is checked.
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Lexer } from 'marked';
import { stringWidth, stripAnsi, wrap } from '../src/ink/string_width.js';
import {
  buildPalette,
  contrastRatio,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  rgbToHex,
  setPalette,
  sgrJoin,
  terminalAnsiBg,
  terminalAnsiFg,
  terminalColorSlot,
  terminalTextOver,
  type RGB,
} from '../src/ink/theme.js';
import { renderScreen, type ScreenState } from '../src/tui/render.js';
import { jobRows } from '../src/tui/strip_rows.js';
import { TranscriptFind } from '../src/tui/transcript_find.js';
import { detailRows } from '../src/tui/agent_rows.js';
import type { SubagentView } from '../src/tui/subagents.js';
import { TerminalSession } from '../src/terminal/sessions.js';
import type { Job } from '../src/jobs.js';
import { emptyUsage } from '../src/types.js';
import { secretRedactor } from '../src/secrets.js';
import { cleanup, scratch } from './helpers.js';

/** How many characters were cut into glyphs while `run` ran. */
function counted(t: TestContext): (run: () => void) => number {
  let read = 0;
  const segment = Intl.Segmenter.prototype.segment;
  t.mock.method(
    Intl.Segmenter.prototype,
    'segment',
    function (this: Intl.Segmenter, text: string) {
      read += text.length;
      return segment.call(this, text);
    },
  );
  return (run) => {
    read = 0;
    run();
    return read;
  };
}
function screen(over: Partial<ScreenState> = {}): ScreenState {
  return {
    messages: [],
    notices: [],
    welcome: [],
    draft: '',
    draftCursor: 0,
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
    ...over,
  };
}
function job(over: Partial<Job> = {}): Job {
  return {
    id: 'j1',
    kind: 'shell',
    title: 'npm run build',
    status: 'running',
    reason: '',
    started: Date.now() - 72_000,
    outputPath: '',
    virtualPath: '/jobs/j1.log',
    sessionId: 's',
    ...over,
  };
}

test('a line far wider than the strip is cut to it in one pass', (t) => {
  // How long a job has run is on its row
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const work = counted(t);
  const line = Array.from({ length: 300 }, (_, i) => `编译 ${i} ok`).join('，');
  let row = '';
  const read = work(() => {
    [row] = jobRows([job({ kind: 'watch', detail: line })], { width: 100 }) as [
      string,
    ];
  });
  assert.ok(read < line.length * 4, `${read} for ${line.length}`);
  assert.equal(stringWidth(row), 100);
  const shown = /build {2}(.*…) +1m 12s $/.exec(stripAnsi(row))![1]!;
  assert.ok(line.startsWith(shown.slice(0, -1)));
  assert.ok(stringWidth(shown) >= 69, shown);
  // Wide, joined and combining characters: never past the edge, none cut in two
  for (const glyph of ['中', '👨‍👩‍👧', '🇨🇳', 'e\u0301', '1️⃣'])
    for (let width = 40; width < 50; width++) {
      const [cut] = jobRows(
        [job({ kind: 'watch', detail: glyph.repeat(80) })],
        { width },
      );
      assert.equal(stringWidth(cut!), width);
      assert.match(
        stripAnsi(cut!),
        new RegExp(`build {2}(${glyph})+… +1m 12s $`, 'u'),
      );
    }
});

/** A console of 100 by 30 and what makes the device print on it. */
function device(
  t: TestContext,
): [TerminalSession, (text: string) => Promise<void>] {
  // How long the device has been quiet is on the page
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let feed: (bytes: Buffer) => void = () => {};
  const session = new TerminalSession(
    't1',
    'switch',
    'sw1.lan',
    'ssh',
    100,
    30,
    {
      onData: (handler) => {
        feed = handler;
      },
      onEnd: () => {},
      write: () => {},
      resize: () => {},
      close: () => {},
    },
    () => {},
  );
  cleanup(t, () => session.dispose());
  session.state = 'ready';
  return [
    session,
    (text) => {
      feed(Buffer.from(text));
      return new Promise((done) => session.screen.write('', done));
    },
  ];
}

test("a device's page draws the rows in view, and works a colour out once for a theme", async (t) => {
  const [session, print] = device(t);
  await print(
    Array.from(
      { length: 400 },
      (_, i) =>
        `\x1b[32mport ${i}\x1b[0m \x1b[1;33mup\x1b[0m \x1b[41mdown\x1b[0m \x1b[38;2;200;80;${i % 256}m描述\x1b[0m\r\n`,
    ).join(''),
  );
  let lines = 0;
  const buffer = Object.getPrototypeOf(session.screen.buffer.active) as {
    getLine(y: number): unknown;
  };
  const { getLine } = buffer;
  t.mock.method(buffer, 'getLine', function (this: unknown, y: number) {
    lines++;
    return getLine.call(this as never, y);
  });
  const parse = t.mock.method(globalThis, 'parseInt');
  const state = screen({ terminalDetail: session });
  const draw = (): string[] => renderScreen(state, 100, 40);
  setPalette(buildPalette(...DEFAULT_DARK));
  const dark = draw();
  assert.ok(dark.some((row) => stripAnsi(row).startsWith('port 399 up down')));
  lines = 0;
  parse.mock.resetCalls();
  assert.deepEqual(draw(), dark);
  assert.ok(lines <= 40, `${lines} lines read`);
  assert.equal(parse.mock.callCount(), 0, 'colours worked out again');
  // Another theme has its own colours, and the first one's come back with it
  setPalette(buildPalette(...DEFAULT_LIGHT));
  const light = draw();
  assert.notDeepEqual(light, dark);
  assert.deepEqual(light.map(stripAnsi), dark.map(stripAnsi));
  setPalette(buildPalette(...DEFAULT_DARK));
  assert.deepEqual(draw(), dark);
  // The rows out of view are there to scroll to, and to find
  const { maxScroll } = state.view!;
  assert.equal(maxScroll + state.view!.rows, 120);
  state.scroll = maxScroll;
  const top = draw().map(stripAnsi);
  assert.ok(top.some((row) => row.startsWith('port 281 ')));
  state.scroll = 0;
  state.find = new TranscriptFind();
  draw();
  state.find.query = 'port 300';
  state.find.retype();
  assert.equal(state.find.matches.length, 1);
  assert.ok(draw().some((row) => stripAnsi(row).startsWith('port 300 ')));
  state.find = undefined;
  // What the device prints next is on the next frame
  await print('sw1# \x1b[7mshow\x1b[0m');
  assert.ok(draw().some((row) => stripAnsi(row).startsWith('sw1# show')));
});

test("a device's cells have the colours of the theme in effect, and each its own attributes", async (t) => {
  const [session, print] = device(t);
  // What the device asks for, each unlike another in one thing, and the codes it is drawn
  // with. Bright colours: the plain ones are the same in every theme.
  const cells: [string, () => string[]][] = [
    ['92', () => [terminalAnsiFg(10)]],
    ['93', () => [terminalAnsiFg(11)]],
    ['1;92', () => ['\x1b[1m', terminalAnsiFg(10)]],
    ['2;92', () => ['\x1b[2m', terminalAnsiFg(10)]],
    ['4;92', () => ['\x1b[4m', terminalAnsiFg(10)]],
    ['7;92', () => ['\x1b[7m', terminalAnsiFg(10)]],
    ['92;101', () => [terminalAnsiFg(10), terminalAnsiBg(9)]],
    ['92;104', () => [terminalAnsiFg(10), terminalAnsiBg(12)]],
  ];
  await print(
    cells.map(([codes], i) => `\x1b[${codes}mc${i}\x1b[0m`).join('') + '\r\n',
  );
  const state = screen({ terminalDetail: session });
  const seen = new Set<string>();
  for (const theme of [DEFAULT_DARK, DEFAULT_LIGHT, DEFAULT_DARK]) {
    setPalette(buildPalette(...theme));
    const drawn = renderScreen(state, 100, 40).find((row) =>
      stripAnsi(row).startsWith('c0c1'),
    )!;
    const expected = cells.map(
      ([, codes], i) => `${sgrJoin(...codes())}c${i}${palette().reset}`,
    );
    assert.equal(drawn.trimEnd(), expected.join(''));
    for (const cell of expected) seen.add(cell);
  }
  // No cell reads the same in both themes, so one kept from the other theme would show
  assert.equal(seen.size, cells.length * 2);
  // The cursor turns the cell it stands on, also one that the device had turned
  await print('\x1b[A\x1b[11G');
  state.terminalAttached = true;
  const green = terminalAnsiFg(10);
  const { reset } = palette();
  const turned = `${sgrJoin('\x1b[27m', green)}c${reset}${sgrJoin('\x1b[7m', green)}5${reset}`;
  assert.ok(renderScreen(state, 100, 40).some((row) => row.includes(turned)));
});

/** What `print` leaves on the last line that starts with `>`, as it is drawn. */
function drawnLine(state: ScreenState): string {
  return renderScreen(state, 100, 40)
    .findLast((row) => stripAnsi(row).startsWith('>'))!
    .trimEnd()
    .slice(1);
}
/** Text in the colour of a background slot. */
const asBg = (slot: number): string =>
  terminalAnsiBg(slot).replace('[48;', '[38;');
const over = (slot: number, bg: number): string[] => {
  const ink = terminalTextOver(slot, bg);
  return ink ? [ink, terminalAnsiBg(bg)] : [terminalAnsiBg(bg)];
};
const hexOf = (sgr: string): string =>
  rgbToHex(sgr.slice(2, -1).split(';').slice(2).map(Number) as RGB);
const GREYS = [0, 7, 8, 15];

test("a device's 256 colours are drawn, as the same colours sent in full are", async (t) => {
  const [session, print] = device(t);
  const state = screen({ terminalDetail: session });
  const level = (step: number) => (step === 0 ? 0 : 55 + step * 40);
  const rgb = (n: number): RGB =>
    n < 232
      ? [
          level(Math.floor((n - 16) / 36)),
          level(Math.floor((n - 16) / 6) % 6),
          level((n - 16) % 6),
        ]
      : [8 + (n - 232) * 10, 8 + (n - 232) * 10, 8 + (n - 232) * 10];
  // By number, in both spellings, and the first sixteen as their own codes
  await print(
    '>\x1b[38;5;196mred\x1b[38:5:28mgreen\x1b[38;5;9mbright\x1b[0;48;5;22mbar\x1b[0m',
  );
  for (const [theme, green, bar] of [
    [DEFAULT_LIGHT, 10, 2],
    [DEFAULT_DARK, 2, 10],
  ] as const) {
    setPalette(buildPalette(...theme));
    const { reset } = palette();
    assert.equal(
      drawnLine(state),
      `${terminalAnsiFg(1)}red${reset}${terminalAnsiFg(green)}green${reset}` +
        `${terminalAnsiFg(9)}bright${reset}${sgrJoin(...over(-1, bar))}bar${reset}`,
    );
    for (const layer of ['text', 'background'] as const) {
      const slot = (n: number): number =>
        terminalColorSlot(0x02000000, n, layer);
      for (let n = 0; n < 16; n++) {
        assert.equal(slot(n), n);
        assert.equal(terminalColorSlot(0x01000000, n, layer), n);
      }
      for (let n = 16; n < 256; n++) {
        const [r, g, b] = rgb(n);
        const full = terminalColorSlot(
          0x03000000,
          (r << 16) | (g << 8) | b,
          layer,
        );
        assert.equal(slot(n), full, `${n} by number and in full`);
        // A colour is not drawn as a grey, nor a grey as a colour
        const span = Math.max(r, g, b) - Math.min(r, g, b);
        if (span >= 64) assert.ok(!GREYS.includes(slot(n)), `${n} is grey`);
        if (span === 0) assert.ok(GREYS.includes(slot(n)), `${n} is no grey`);
      }
      // Red goes on past the end of the wheel, and a tint as weak as an editor theme's
      // plain text is a grey
      assert.equal(slot(197) % 8, 1);
      assert.ok(
        GREYS.includes(terminalColorSlot(0x03000000, 0xabb2bf, layer)),
        layer,
      );
      // Dark ones keep their hue: red, green, yellow, blue, magenta and cyan
      assert.deepEqual(
        [88, 22, 58, 17, 90, 23].map((n) => slot(n) % 8),
        [1, 2, 3, 4, 5, 6],
        layer,
      );
      // and pale ones
      assert.deepEqual(
        [217, 157, 223, 153, 219, 159].map((n) => slot(n) % 8),
        [1, 2, 3, 4, 5, 6],
        layer,
      );
    }
  }
});

test('text on a device page reads, and a colour is kept while it can be told', () => {
  const themes: [string, string][] = [
    DEFAULT_DARK,
    DEFAULT_LIGHT,
    ['#000000', '#ffffff'],
    ['#ffffff', '#000000'],
    ['#abb2bf', '#282c34'],
  ];
  for (const theme of themes) {
    const p = buildPalette(...theme);
    setPalette(p);
    for (let bg = -1; bg < 16; bg++) {
      const ground = bg < 0 ? p.bg_hex : hexOf(terminalAnsiBg(bg));
      const reads = (ink: string): number =>
        contrastRatio(ink ? hexOf(ink) : p.fg_hex, ground);
      const greys = GREYS.map((slot) => reads(terminalAnsiFg(slot)));
      const softest = Math.min(...greys.filter((read) => read >= 3));
      for (let slot = -1; slot < 16; slot++) {
        const name = `${theme.join()}: ${slot} on ${bg}`;
        const own = slot < 0 ? '' : terminalAnsiFg(slot);
        const ink = terminalTextOver(slot, bg);
        const plain = slot < 0 || GREYS.includes(slot);
        const other = plain ? '' : terminalAnsiFg(slot ^ 8);
        if (reads(own) >= (plain ? 3 : 2)) assert.equal(ink, own, name);
        else if (!plain && reads(other) >= 2) assert.equal(ink, other, name);
        else if (plain && softest < Infinity)
          assert.equal(reads(ink), softest, name);
        else if (reads(own) >= (plain ? 2 : 1.6)) assert.equal(ink, own, name);
        else
          assert.equal(
            reads(ink),
            softest < Infinity ? softest : Math.max(...greys),
            name,
          );
      }
    }
  }
  setPalette(buildPalette(...DEFAULT_DARK));
});

test('shapes on a device page go on with the background beside them, and unseen text stays unseen', async (t) => {
  const [session, print] = device(t);
  const state = screen({ terminalDetail: session });
  setPalette(buildPalette(...DEFAULT_DARK));
  const { reset } = palette();
  const cell = (text: string, ...codes: string[]): string =>
    `${sgrJoin(...codes)}${text}${reset}`;
  // A prompt's arrows have the colour of the segment before them, on a segment and after
  // the last one; as text the first would have been too faint here
  await print(
    '>\x1b[44m~\x1b[34;42m\ue0b0\x1b[0;38;5;31;48;5;22m\ue0b0\x1b[0;38;5;22m\ue0b0\x1b[0m',
  );
  assert.equal(
    drawnLine(state),
    cell('~', ...over(-1, 4)) +
      cell('\ue0b0', asBg(4), terminalAnsiBg(2)) +
      cell('\ue0b0', asBg(14), terminalAnsiBg(10)) +
      cell('\ue0b0', asBg(10)),
  );
  // The thin arrow between two parts of a segment is a line: it has to be seen
  await print('\r\n>\x1b[38;5;240;48;5;238m\ue0b1\x1b[0m');
  assert.equal(drawnLine(state), cell('\ue0b1', ...over(0, 0)));
  assert.notEqual(over(0, 0)[0], asBg(0));
  // The halves of a picture's cells match; a bar on the page has the text colour
  await print(
    '\r\n>\x1b[38;2;30;60;110;48;2;32;62;112m▀\x1b[0;92m█\x1b[0;42m▀\x1b[0m',
  );
  assert.equal(
    drawnLine(state),
    cell('▀', asBg(12), terminalAnsiBg(12)) +
      cell('█', terminalAnsiFg(10)) +
      cell('▀', ...over(-1, 2)),
  );
  // Hidden by the device: one colour twice. Red on nearly black is not.
  await print(
    '\r\n>\x1b[97;100ma\x1b[90;100mb\x1b[0;38;5;236;48;5;236mc\x1b[0;91;48;2;0;0;9md\x1b[0m',
  );
  assert.equal(
    drawnLine(state),
    cell('a', terminalAnsiFg(15), terminalAnsiBg(8)) +
      cell('bc', asBg(8), terminalAnsiBg(8)) +
      cell('d', terminalAnsiFg(9), terminalAnsiBg(8)),
  );
  // Bold may be brighter than the background, and the cursor is seen where it stands
  await print('\r\n>\x1b[1;30;40mb\x1b[0;90;100m█\x1b[0m\x1b[D');
  state.terminalAttached = true;
  assert.equal(
    drawnLine(state),
    cell('b', '\x1b[1m', ...over(0, 0)) + cell('█', '\x1b[7m', ...over(8, 8)),
  );
});

test("a job's page lays out the lines that are new to it, and a secret saved meanwhile reads as its name", (t) => {
  // How long the job has run is on the page
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  setPalette(buildPalette(...DEFAULT_DARK));
  const outputPath = join(scratch(t), 'j1.log');
  const line = (name: string): string =>
    `${name} 正在编译 token-4711 ${'words of the output '.repeat(12)}\n`;
  writeFileSync(
    outputPath,
    Array.from({ length: 200 }, (_, i) => line(`line ${i}`)).join(''),
  );
  let secrets: Record<string, string> = {};
  const redact = secretRedactor(() => secrets);
  const state = screen({
    jobDetail: job({ outputPath }),
    jobText: (text) => redact(text),
  });
  const work = counted(t);
  let rows: string[] = [];
  const frame = (width = 100): number =>
    work(() => {
      rows = renderScreen(state, width, 40);
    });
  const plain = (): string => rows.map(stripAnsi).join('\n');
  const whole = frame();
  const first = rows;
  assert.match(plain(), /line 199 正在编译 token-4711/);
  assert.ok(whole > 80 * line('').length, `${whole}`);
  assert.ok(frame() < whole / 50);
  assert.deepEqual(rows, first);
  // A line more costs that line
  appendFileSync(outputPath, line('\x1b[32mthe newest\x1b[0m'));
  const one = frame();
  assert.ok(one < whole / 20, `${one} of ${whole}`);
  assert.match(plain(), /\nthe newest 正在编译 token-4711/);
  // Nothing on the page is from before the secret was saved
  secrets = { TOKEN: 'token-4711' };
  frame();
  assert.match(plain(), /the newest 正在编译 %TOKEN%/);
  assert.doesNotMatch(plain(), /4711/);
  const hidden = rows;
  // Another width and another theme have rows of their own
  frame(50);
  assert.ok(rows.every((row) => stringWidth(row) === 50));
  const newest = line('the newest').trimEnd().replace('token-4711', '%TOKEN%');
  const narrow = wrap(newest, 50);
  const at = rows.findIndex((row) => stripAnsi(row).startsWith('the newest'));
  assert.deepEqual(
    rows.slice(at, at + narrow.length).map((row) => stripAnsi(row).trimEnd()),
    narrow.map((row) => row.trimEnd()),
  );
  setPalette(buildPalette(...DEFAULT_LIGHT));
  frame();
  assert.notDeepEqual(rows, hidden);
  assert.deepEqual(rows.map(stripAnsi), hidden.map(stripAnsi));
  setPalette(buildPalette(...DEFAULT_DARK));
});

test('what a subagent is writing is read again when a piece of it has come, not on every beat', (t) => {
  setPalette(buildPalette(...DEFAULT_DARK));
  const lex = t.mock.method(Lexer, 'lex');
  const agent: SubagentView = {
    id: 'g1',
    name: 'explore',
    description: 'explore: look',
    messages: [],
    state: 'running',
    started: 0,
    tokens: 0,
    liveThinking: 'First the **parser**, then the rows.',
    liveStreaming: 'The first point.\n\n- the second',
  };
  const draw = (width = 80, expanded = true): [string[], number] => {
    lex.mock.resetCalls();
    const rows = detailRows(agent, { width, expanded, now: 1000 });
    return [rows, lex.mock.callCount()];
  };
  const [first, whole] = draw();
  assert.equal(whole, 2);
  assert.deepEqual(draw(), [first, 0]);
  agent.liveStreaming += ' and a third';
  const [longer, one] = draw();
  assert.equal(one, 1);
  assert.ok(
    longer.some((row) => stripAnsi(row).endsWith('the second and a third')),
  );
  agent.liveThinking += ' And the end.';
  assert.ok(draw()[0].some((row) => stripAnsi(row).includes('And the end.')));
  // The fold, the width and the theme have rows of their own
  const [open] = draw();
  const [folded] = draw(80, false);
  assert.ok(folded.length < open.length);
  assert.ok(draw(24)[0].every((row) => stringWidth(row) <= 24));
  setPalette(buildPalette(...DEFAULT_LIGHT));
  const [light] = draw();
  assert.notDeepEqual(light, open);
  assert.deepEqual(light.map(stripAnsi), open.map(stripAnsi));
  setPalette(buildPalette(...DEFAULT_DARK));
  assert.deepEqual(draw()[0], open);
});

// The goal and the loops on screen: the line above the input box and the words on its top edge,
// drawn as the terminal draws them, on a dark and on a light palette and at the widths people use.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
} from '../src/ink/theme.js';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import { renderScreen, type ScreenState } from '../src/tui/render.js';
import type { AutomationView } from '../src/session_automation.js';
import { emptyUsage } from '../src/types.js';

const PALETTES = [
  buildPalette(...DEFAULT_DARK),
  buildPalette(...DEFAULT_LIGHT),
];
type Goal = NonNullable<AutomationView['goal']>;
const goal = (over: Partial<Goal> = {}): Goal => ({
  id: 'g',
  objective: 'Move the parser to the new API',
  title: 'Move the parser to the new API',
  status: 'active',
  outOfBudget: false,
  doing: 'next',
  turns: 2,
  tokens: 12_300,
  ms: 134_000,
  ...over,
});
const paused = (by: 'user' | 'budget', over: Partial<Goal> = {}): Goal =>
  goal({ status: 'paused', pause: { by, reason: '', at: 1 }, ...over });
/** Loops whose next runs are so many minutes away. */
const loops = (...minutes: number[]): AutomationView['loops'] =>
  minutes.map((away, index) => ({
    id: `l${index}`,
    prompt: 'check the build',
    phase: 'waiting',
    next: Date.now() + away * 60_000,
  }));
function draw(
  automation: AutomationView | undefined,
  width: number,
  over: Partial<ScreenState> = {},
  height = 24,
) {
  const rows = renderScreen(
    {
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
      ...(automation ? { automation } : {}),
      ...over,
    },
    width,
    height,
  );
  const plain = rows.map((row) => stripAnsi(row));
  const box = plain.findIndex((row) => row.startsWith('╭'));
  for (const row of plain)
    assert.ok(stringWidth(row) <= width, `${width}: ${row}`);
  return {
    rows,
    line: plain[box - 1]!.trimEnd(),
    raw: rows[box - 1]!,
    edge: plain[box]!,
    text: plain.join('\n'),
  };
}
const clock = (at: number): string => {
  const two = (value: number) => String(value).padStart(2, '0');
  const time = new Date(at);
  return `${two(time.getHours())}:${two(time.getMinutes())}`;
};

test('the line has two words for a goal and one for loops, whatever they do, and times leave first', (t) => {
  const noon = new Date(2026, 5, 1, 12).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: noon });
  const two = loops(90, 30);
  const at = clock(two[1]!.next);
  for (const doing of ['turn', 'review', 'jobs', 'next'] as const)
    assert.equal(
      draw({ goal: goal({ doing }), loops: [] }, 80).line,
      ' ◎ goal active · 2m 14s',
    );
  for (const outOfBudget of [true, false])
    assert.equal(
      draw({ goal: paused('budget', { outOfBudget }), loops: [] }, 80).line,
      ' ◎ goal paused · 2m 14s',
    );
  const all = { goal: goal(), loops: two };
  assert.equal(
    draw(all, 120).line,
    ` ◎ goal active · 2m 14s   ↻ 2 loops active · next run ${at}`,
  );
  assert.equal(
    draw(all, 44).line,
    ' ◎ goal active · 2m 14s   ↻ 2 loops active',
  );
  assert.equal(draw(all, 36).line, ' ◎ goal active   ↻ 2 loops active');
  assert.equal(draw(all, 24).line, ' ◎ goal active');
  assert.equal(
    draw({ loops: loops(30) }, 80).line,
    ` ↻ loop active · next run ${at}`,
  );
  // Midnight between now and the next run puts the day before the time
  assert.equal(
    draw({ loops: loops(13 * 60) }, 80).line,
    ' ↻ loop active · next run 06-02 01:00',
  );
  // One that runs, or waits for the turn to end, has no next time
  assert.equal(draw({ loops: loops(-1) }, 80).line, ' ↻ loop active');
  assert.equal(draw({ loops: [] }, 80).line, '', 'nothing without either');
  // Tokens, the review and a spent budget are told by /goal and the conversation
  assert.doesNotMatch(draw(all, 120).text, /12\.3k|check|review|budget|turns/);
});
test('a goal that waits for background jobs says for which and when it looks at them, and the name of the job is cut for it', () => {
  const next = Date.now() + 33 * 60_000;
  const waits = (...jobs: string[]) => ({
    goal: goal({ doing: 'jobs', waits: { jobs, next } }),
    loops: [],
  });
  const at = clock(next);
  assert.equal(
    draw(waits('j3 npm test'), 80).line,
    ` ◎ goal active · 2m 14s · waits for j3 npm test · next look ${at}`,
  );
  const long =
    'j3 npm run stress -- --cases 75 --workers 6 --minutes 55 --queue';
  assert.equal(
    draw(waits(long, 'j4 x', 'j5 y'), 80).line,
    ` ◎ goal active · 2m 14s · waits for j3 npm run st… and 2 more · next look ${at}`,
  );
  assert.equal(
    draw(waits(long), 140).line,
    ` ◎ goal active · 2m 14s · waits for j3 npm run stress -- --cases 75 --worke… · next look ${at}`,
  );
  // Beside loops their time gives way first, then they do
  const both = { ...waits('j3 npm test'), loops: loops(30) };
  assert.match(
    draw(both, 120).line,
    /next look .* {3}↻ loop active · next run/,
  );
  assert.match(draw(both, 90).line, /next look \d\d:\d\d {3}↻ loop active$/);
  assert.equal(
    draw(both, 80).line,
    ` ◎ goal active · 2m 14s · waits for j3 npm test · next look ${at}`,
  );
  // Then the name is the number alone, and what it waits for leaves after everything else
  assert.equal(
    draw(both, 62).line,
    ` ◎ goal active · 2m 14s · waits for j3 · next look ${at}`,
  );
  assert.equal(
    draw(waits(long, 'j4 x'), 60).line,
    ` ◎ goal active · waits for j3 and 1 more · next look ${at}`,
  );
  assert.equal(
    draw(waits(long), 50).line,
    ` ◎ goal active · waits for j3 · next look ${at}`,
  );
  assert.equal(draw(waits(long), 40).line, ' ◎ goal active · waits for j3');
  assert.equal(draw(waits(long), 24).line, ' ◎ goal active · 2m 14s');
  // A request that is made again: what it failed on is cut, and leaves before the time does
  const failed = {
    goal: goal({
      doing: 'retry',
      waits: { jobs: [], trouble: 'Connection error.', next },
    }),
    loops: loops(30),
  };
  assert.match(
    draw(failed, 120).line,
    / · Connection error\. · tries again \d\d:\d\d {3}↻ loop active/,
  );
  assert.equal(
    draw(failed, 60).line,
    ` ◎ goal active · 2m 14s · Connection e… · tries again ${at}`,
  );
  assert.equal(
    draw(failed, 58).line,
    ` ◎ goal active · 2m 14s · tries again ${at}`,
  );
  assert.equal(draw(failed, 40).line, ` ◎ goal active · tries again ${at}`);
  // Nothing looks at them any more
  assert.equal(
    draw(
      {
        goal: goal({ doing: 'jobs', waits: { jobs: ['j3 make'] } }),
        loops: [],
      },
      80,
    ).line,
    ' ◎ goal active · 2m 14s · waits for j3 make',
  );
});
test('the top edge names the goal and what to do now; the hint leaves first, then the words are cut', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const words = 'goal: Move the parser to the new API';
  const edge = (one: Goal, width: number, over: Partial<ScreenState> = {}) =>
    draw({ goal: one, loops: loops(5) }, width, over).edge;
  assert.ok(edge(goal(), 80).endsWith(`─ ${words} · esc pauses ─╮`));
  assert.ok(edge(paused('user'), 80).endsWith(`─ ${words} · /goal resume ─╮`));
  // How a paused goal goes on stays in view: a long one is cut for it, down to nothing
  const long = '把所有失败的单元测试修好，并让整个测试集连续通过两次';
  for (const [by, command, over] of [
    ['user', '/goal resume', { title: long }],
    ['budget', '/goal edit --budget N', { title: long, outOfBudget: true }],
  ] as const) {
    assert.match(
      edge(paused(by, over), 80),
      new RegExp(`─ goal: 把所有失败的单元测试.*… · ${command} ─╮$`),
    );
    for (const width of [36, 32])
      assert.ok(edge(paused(by, over), width).endsWith(` ${command} ─╮`));
  }
  assert.doesNotMatch(edge(goal({ title: long }), 78), /esc pauses/);
  assert.ok(
    edge(paused('budget', { outOfBudget: true }), 80).endsWith(
      `─ ${words} · /goal edit --budget N ─╮`,
    ),
  );
  assert.ok(edge(goal(), 50).endsWith(`─ ${words} ─╮`));
  assert.ok(edge(goal(), 40).endsWith('─ goal: Move the parser to the ne… ─╮'));
  // The busy word keeps its place, and what is left is the goal's
  assert.match(
    edge(goal({ doing: 'turn' }), 60, { busy: true, busyVerb: 'Brewing' }),
    /^╭──Brewing… · 0s · ↓ 0── goal: Move the parser .*… ─╮$/,
  );
  assert.ok(
    draw({ loops: loops(5) }, 80).edge.endsWith('─ /loop lists them ─╮'),
  );
  assert.match(draw(undefined, 80).edge, /^╭─+╮$/);
});
test('the words are not cut anew each time the clock of the busy word gains or loses a digit', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const title = 'Port the parser and the printer to the new API of the library';
  const over = { busy: true, busyVerb: 'Brewing', started: 0 };
  const seen = new Set<string>();
  for (let second = 0; second < 200; second++) {
    t.mock.timers.setTime(second * 1000);
    const { edge } = draw(
      { goal: goal({ doing: 'turn', title }), loops: [] },
      80,
      over,
    );
    seen.add(/goal: .*…/.exec(edge)![0]);
  }
  assert.equal(seen.size, 2, 'once, when the first minute is over');
});
test('a long objective shows only the hint until its few words have come', () => {
  const objective = 'Migrate every caller of the old parser, then '.repeat(3);
  const waiting = draw({ goal: goal({ objective, title: '' }), loops: [] }, 80);
  assert.ok(waiting.edge.endsWith('── esc pauses ─╮'));
  assert.doesNotMatch(waiting.text, /Migrate/);
  assert.ok(
    draw(
      { goal: goal({ objective, title: 'Migrate the parser' }), loops: [] },
      80,
    ).edge.endsWith('─ goal: Migrate the parser · esc pauses ─╮'),
  );
});
test('under a card the goal stays in view without a hint, because the card has the keys', () => {
  const dialog = {
    title: 'Bash needs your permission',
    body: 'npm test',
    options: ['Allow once', 'Reject and explain'],
    focus: 0,
  } as unknown as NonNullable<ScreenState['dialog']>;
  const { line, edge, text } = draw({ goal: goal(), loops: loops(5) }, 80, {
    dialog,
    waiting: true,
    busy: true,
  });
  assert.match(line, /◎ goal active · 2m 14s {3}↻ loop active/);
  assert.ok(edge.endsWith('─ goal: Move the parser to the new API ─╮'));
  assert.doesNotMatch(text, /esc pauses/);
  assert.match(draw({ loops: loops(5) }, 80, { dialog }).edge, /^╭─+╮$/);
});
test('a card longer than the screen leaves the header in view, with a goal as without', () => {
  const dialog = {
    title: 'Edit needs your permission',
    body: Array.from({ length: 60 }, (_, line) => `+ line ${line}`).join('\n'),
    options: ['Allow once', 'Reject'],
    focus: 0,
  } as unknown as NonNullable<ScreenState['dialog']>;
  for (const automation of [undefined, { goal: goal(), loops: [] }])
    for (const height of [16, 24, 50])
      assert.match(
        draw(
          automation,
          80,
          {
            dialog,
            waiting: true,
            busy: true,
            messages: [{ id: 'u', role: 'user', content: 'hello there' }],
          },
          height,
        ).text,
        /^ circle 1\.0\.0 · model-x/,
        `${height} rows`,
      );
});
test('esc is named only where it pauses the goal, and a command to type stays', () => {
  const edge = (one: Goal, over: Partial<ScreenState>) =>
    draw({ goal: one, loops: [] }, 80, over).edge;
  const draft = { draft: 'half a message' };
  for (const over of [
    draft,
    { selected: true },
    { historySearch: { query: 'x', match: false } },
    { planFocused: true },
    { selectedAgent: 'a1' },
    { completion: { title: 'commands', items: [], focus: 0 } },
  ] as unknown as Partial<ScreenState>[]) {
    const name = Object.keys(over).join();
    assert.doesNotMatch(edge(goal(), over), /esc pauses/, name);
    assert.match(edge(goal(), over), /goal: Move the parser/, name);
    assert.match(edge(paused('user'), over), /\/goal resume/, name);
  }
  // While a turn runs esc stops it first, with a draft or without
  assert.match(edge(goal(), { ...draft, busy: true }), /esc pauses/);
});
test('a list that opens over the input box does not move the line', () => {
  const { line } = draw({ goal: goal(), loops: [] }, 80, {
    completion: {
      title: 'commands',
      items: [{ value: '/goal', label: '/goal' }],
      focus: 0,
    } as unknown as ScreenState['completion'],
  });
  assert.equal(line, ' ◎ goal active · 2m 14s');
});
test('the lamps follow the palette: yellow at work, cyan waiting for you, green for a loop that waits, and only a turn blinks', (t) => {
  t.after(() => setPalette(PALETTES[0]!));
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  for (const colours of PALETTES) {
    setPalette(colours);
    const p = palette();
    const raw = (view: AutomationView, over: Partial<ScreenState> = {}) => {
      t.mock.timers.setTime(0);
      const bright = draw(view, 80, over).raw;
      t.mock.timers.setTime(600);
      return [bright, draw(view, 80, over).raw] as const;
    };
    const still = (view: AutomationView, over: Partial<ScreenState> = {}) => {
      const [first, second] = raw(view, over);
      assert.equal(first, second);
      return first;
    };
    const [bright, dim] = raw({ goal: goal({ doing: 'turn' }), loops: [] });
    assert.ok(bright.includes(p.yellow + '◎'));
    assert.notEqual(bright, dim, 'a turn blinks');
    for (const doing of ['review', 'jobs', 'next'] as const)
      assert.ok(
        still({ goal: goal({ doing }), loops: [] }).includes(p.yellow + '◎'),
      );
    assert.ok(
      still(
        { goal: goal({ doing: 'turn' }), loops: [] },
        { waiting: true },
      ).includes(p.yellow + '◎'),
    );
    assert.ok(
      still({ goal: paused('user'), loops: [] }).includes(p.blue + '◎'),
    );
    const loop = { id: 'l', prompt: 'look', next: 86_400_000 };
    assert.ok(
      still({ loops: [{ ...loop, phase: 'waiting' }] }).includes(p.green + '↻'),
    );
    const [ran, ranLater] = raw({ loops: [{ ...loop, phase: 'running' }] });
    assert.ok(ran.includes(p.yellow + '↻'));
    assert.notEqual(ran, ranLater);
  }
});

// The goal and the loops on screen: the line above the input box and the words on its top edge,
// drawn as the terminal draws them, on a dark and on a light palette and at the widths people use.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import { renderScreen, type ScreenState } from '../src/tui/render.js';
import type { AutomationView } from '../src/session_automation.js';
import { emptyUsage } from '../src/types.js';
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

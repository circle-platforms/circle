import test from 'node:test';
import assert from 'node:assert/strict';
import {
  editArgs,
  editStanding,
  goalActions,
  goalMs,
  goalRef,
  loopWords,
  nextRun,
  pausedWhy,
  stoppedItself,
  timed,
  waitsFor,
  typed,
  type EditRefused,
  type GoalEdit,
} from '../src/model/goal.ts';
import { setLanguage } from '../src/i18n/index.ts';
import type { GoalState } from '../src/model/types.ts';
import {
  parseGoalCommand,
  PAUSE_REASONS,
  type PauseCause,
} from '../../../src/session_goal.ts';

const goal = (over: Partial<GoalState> = {}): GoalState => ({
  id: 'g1',
  objective: 'port the parser',
  title: 'port the parser',
  status: 'paused',
  pause: { by: 'user', reason: PAUSE_REASONS.user },
  ms: 134_000,
  ...over,
});
const edit = (of: GoalState, change: Partial<GoalEdit> = {}): GoalEdit => ({
  of: goalRef(of),
  ...change,
});

test('a goal offers what its state allows, the one that moves it on first', () => {
  assert.deepEqual(goalActions(goal({ status: 'active' })), ['pause', 'clear']);
  assert.deepEqual(goalActions(goal()), ['resume', 'edit', 'clear']);
  assert.deepEqual(goalActions(goal({ outOfBudget: true })), [
    'raise',
    'edit',
    'clear',
  ]);
});

test('what an edit sends is read by /goal as what was typed, whatever it looks like', () => {
  for (const objective of [
    'port the printer',
    '--budget 7 is a flag',
    '-- dashes first',
    '--',
    'pause',
    'edit clear status',
    'two\nlines  and  spaces',
    '目标：移植解析器',
  ]) {
    assert.deepEqual(
      parseGoalCommand(editArgs(edit(goal(), { text: objective }), goal())),
      { do: 'edit', objective },
    );
    const with5 = goal({ budget: 5 });
    assert.deepEqual(
      parseGoalCommand(
        editArgs(edit(with5, { text: ` ${objective} `, budget: '90' }), with5),
      ),
      { do: 'edit', objective, budget: 90 },
    );
  }
  const with5 = goal({ budget: 5 });
  assert.deepEqual(
    parseGoalCommand(editArgs(edit(with5, { budget: ' 90 ' }), with5)),
    { do: 'edit', budget: 90 },
  );
  // Nothing typed, or typed and taken back: nothing is sent
  assert.equal(editArgs(edit(with5), with5), '');
  assert.equal(
    editArgs(edit(with5, { text: 'port the parser ', budget: '5' }), with5),
    '',
  );
});

test('a text or a budget that cannot be is refused with the reason in the language of the window', (context) => {
  context.after(() => setLanguage('en'));
  const with5 = goal({ budget: 5 });
  const refused = (change: Partial<GoalEdit>, reason: RegExp) =>
    assert.throws(
      () => editArgs(edit(with5, change), with5),
      (error: EditRefused) => {
        assert.match(String(error), reason);
        // Said of the field that is wrong
        assert.equal(
          error.field,
          change.text === undefined ? 'budget' : 'text',
        );
        return true;
      },
    );
  refused({ text: ' \n ' }, /^AutomationRefused: a goal cannot be empty$/);
  refused({ text: 'x'.repeat(8_001) }, /at most 8,000 characters/);
  for (const budget of ['', '0', '-3', '1.5', '1e5', '99999999999999999999'])
    refused({ budget }, /a budget is a whole number of tokens$/);
  // As many characters as the runtime counts, not as many units of UTF-16
  assert.ok(editArgs(edit(with5, { text: '😀'.repeat(8_000) }), with5));
  setLanguage('zh-CN');
  refused({ text: '' }, /目标不能为空/);
  refused({ text: 'x'.repeat(8_001) }, /目标最多 8,000 个字符/);
});

test('an edit knows what became of its goal, and only what was typed is saved over a change', () => {
  const before = goal({ budget: 5 });
  const text = edit(before, { text: 'my words' });
  assert.equal(typed(edit(before)), false);
  assert.equal(typed(edit(before, { text: 'port the parser' })), false);
  assert.equal(typed(text), true);
  assert.equal(editStanding(text, before), 'open');
  assert.equal(editStanding(text, undefined), 'apart');
  assert.equal(editStanding(text, goal({ id: 'g2' })), 'apart');
  assert.equal(
    editStanding(text, { ...before, status: 'active' }),
    'active',
    'an active goal is not changed',
  );
  const now = goal({ objective: 'their words', budget: 9 });
  assert.equal(editStanding(text, now), 'changed');
  assert.equal(editArgs(text, now), 'edit -- my words', 'their budget stays');
  const budget = edit(before, { budget: '70' });
  assert.equal(editStanding(budget, now), 'changed');
  assert.equal(editArgs(budget, now), 'edit --budget 70', 'their words stay');
  assert.equal(
    editStanding(budget, goal({ objective: 'their words', budget: 5 })),
    'open',
    'what they changed is not what is saved',
  );
  assert.equal(editStanding(edit(before), now), 'open', 'its fields follow');
});

test('the clock counts from the time given while the goal is active and stands still while it is paused', () => {
  assert.equal(goalMs(goal(), 1), 134_000);
  const active = goal({ status: 'active', ms: undefined, since: 1_000 });
  assert.equal(goalMs(active, 61_000), 60_000);
  assert.equal(goalMs(active, 0), 0);
});

test('a pause says why in the words of the conversation, and the row leaves out what the person did', (context) => {
  context.after(() => setLanguage('en'));
  setLanguage('zh-CN');
  const why = (by: PauseCause, reason: string) => {
    const paused = goal({ pause: { by, reason } });
    return [pausedWhy(paused), stoppedItself(paused)];
  };
  assert.deepEqual(why('user', PAUSE_REASONS.user), ['已手动暂停', false]);
  assert.deepEqual(why('closed', PAUSE_REASONS.closed), [
    'Circle 已关闭',
    false,
  ]);
  assert.deepEqual(why('crashed', PAUSE_REASONS.crashed), [
    'Circle 意外停止',
    true,
  ]);
  assert.deepEqual(why('budget', PAUSE_REASONS.budget), [
    '已达到 token 预算',
    true,
  ]);
  assert.deepEqual(why('error', '429 quota'), ['429 quota', true]);
  assert.deepEqual(why('stalled', PAUSE_REASONS.stalled + ' · no key'), [
    '连续 3 轮没有成功的工具调用 · no key',
    true,
  ]);
});

test('the loops say how many there are and when the next one runs', (context) => {
  context.after(() => setLanguage('en'));
  const now = new Date(2026, 11, 24, 15, 0).getTime();
  const loops = [
    { id: 'a', prompt: 'one', next: now + 60 * 60_000 },
    { id: 'b', prompt: 'two', next: now + 52 * 60_000 },
    { id: 'c', prompt: 'at work', next: now - 1 },
  ];
  assert.equal(nextRun(loops, now), now + 52 * 60_000);
  assert.equal(loopWords(loops, now), '3 loops · next 15:52');
  assert.equal(loopWords([loops[2]!], now), '1 loop · due now');
  setLanguage('zh-CN');
  assert.equal(loopWords(loops.slice(0, 2), now), '2 个循环 · 下次 15:52');
});

test('a goal that waits says for which background job and when it looks at it next', (context) => {
  context.after(() => setLanguage('en'));
  const next = new Date().setHours(23, 58, 0, 0);
  const waits = (jobs: string[], at?: number) =>
    waitsFor(goal({ waits: { jobs, ...(at ? { next: at } : {}) } }));
  assert.equal(waitsFor(goal()), '');
  assert.equal(waits(['j3 make'], next), 'waits for j3 make · next look 23:58');
  assert.equal(
    waits(['j3 make', 'j4 x', 'j5 y']),
    'waits for j3 make and 2 more',
  );
  setLanguage('zh-CN');
  assert.equal(
    waits(['j3 make', 'j4 x', 'j5 y'], next),
    '在等后台任务 j3 make，另有 2 个 · 23:58 再看一次',
  );
  const failed = { jobs: [], trouble: 'Connection error.', next };
  assert.equal(
    waitsFor(goal({ waits: failed })),
    'Connection error. · 23:58 再试',
  );
});

test('the time of a goal is left out where its record has none', () => {
  assert.equal(timed(goal({ status: 'paused', ms: 0 })), false);
  assert.equal(timed(goal({ status: 'paused', ms: 61_000 })), true);
  assert.equal(timed(goal({ status: 'active', since: Date.now() })), true);
});

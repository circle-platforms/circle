import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import { saveSecret } from '../src/secrets.js';
import { runArguments } from '../src/scheduler.js';
import { compactionPoint } from '../src/middleware/context_notice.js';
import { BudgetExceeded, requestBudget } from '../src/request_budget.js';
import { automationText } from '../src/session_automation_text.js';
import { emptyUsage, type Message, type ModelRequest } from '../src/types.js';
import type { SessionGoal } from '../src/session_goal.js';
import type { ScheduleRecord } from '../src/schedule.js';
import {
  cleanup,
  follow,
  gate,
  job,
  rests,
  scratch,
  summaryOf,
} from './helpers.js';

type Replies = NonNullable<ConstructorParameters<typeof ScriptedModel>[0]>;
const usage = { ...emptyUsage(), input_tokens: 2, output_tokens: 1 };
const say = (content: string) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage,
});
const verdict = (status: string) =>
  say(JSON.stringify({ status, reason: 'as shown' }));
/** One reply with these calls of the `goal` tool, in order. */
const act = (...calls: Record<string, unknown>[]) => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: '',
    tool_calls: calls.map((args) => ({
      id: crypto.randomUUID(),
      name: 'goal',
      args,
    })),
  },
  usage,
});
const hangs = (request: ModelRequest) =>
  new Promise<never>((_, reject) =>
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason),
    ),
  );
const kept = (over: Partial<SessionGoal> = {}): SessionGoal => ({
  id: 'g1',
  objective: 'migrate the parser',
  status: 'paused',
  pause: { by: 'interrupt', reason: 'you stopped it', at: Date.now() - 1_000 },
  turns: 2,
  tokens: 0,
  ms: 0,
  reviews: [],
  ...over,
});
function world(
  t: TestContext,
  replies: Replies,
  { saved, home = scratch(t) }: { saved?: SessionGoal; home?: string } = {},
) {
  const model = new ScriptedModel(replies);
  let asked = 0;
  const runtime = new AgentRuntime({
    model,
    home,
    workspace: scratch(t),
    settings: defaultSettings(),
    localContext: false,
    bundledExtensions: false,
    approve: async () => {
      asked++;
      return 'reject';
    },
  });
  cleanup(t, () => runtime.close());
  if (saved) runtime.store.setGoal(runtime.session.id, saved);
  const lines: string[] = [];
  runtime.bus.subscribe((event) => {
    const notice = event.payload.automation_notice;
    if (event.kind === 'info' && notice)
      lines.push(
        automationText(notice as Parameters<typeof automationText>[0]),
      );
  });
  return {
    runtime,
    model,
    lines,
    cards: () => asked,
    goal: () => runtime.store.goal(runtime.session.id),
    type: (args: string) => runtime.sessionAutomation('goal', args),
    when: follow(runtime, model),
    /** What each call of the tool was answered. */
    answers: () =>
      runtime.harness.messages
        .filter((message) => message.name === 'goal')
        .map(({ status, content }) => `${status}: ${content}`),
  };
}
const notes = (messages: Message[]) =>
  messages.filter((message) => message.internal === 'goal-note');

test('the goal tool is in the list of the conversation from the first request on, with a goal or without', async (t) => {
  const f = world(t, [say('hello'), say('again'), verdict('complete')]);
  await f.runtime.harness.run('hi');
  f.type('some work');
  await f.when(() => f.goal()?.status === 'complete');
  const [first, work] = f.model.requests;
  const tool = first!.tools.find(({ name }) => name === 'goal')!;
  assert.deepEqual(
    (tool.parameters as { properties: Record<string, object> }).properties
      .action,
    { type: 'string', enum: ['pause', 'resume', 'edit'] },
    'it sets, clears and completes nothing',
  );
  assert.deepEqual(work!.tools, first!.tools);
  // A run of a schedule has nobody who could ask for it
  const args = runArguments({ prompt: 'x', workspace: '/w' } as ScheduleRecord);
  assert.equal(args[args.indexOf('--exclude-tools') + 1], 'goal');
});

test('the model resumes a paused goal for the person: the rest of the turn is its work and a review follows', async (t) => {
  const f = world(
    t,
    [act({ action: 'resume' }), say('it is migrated'), verdict('complete')],
    { saved: kept() },
  );
  await f.runtime.harness.run('go on with it');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.turns, 3);
  assert.equal(
    f.goal()?.tokens,
    6,
    'the answer after the call, and the review',
  );
  assert.match(f.answers()[0]!, /^success: The goal is active again/);
  assert.equal(f.lines[0], 'goal resumed by the model');
  assert.equal(f.cards(), 0, 'no approval card');
  assert.equal(f.model.requests.length, 3);
});
test('/goal pause stops the turn in which the model resumed the goal', async (t) => {
  const f = world(t, [act({ action: 'resume' }), hangs, say('too much')], {
    saved: kept(),
  });
  const turn = f.runtime.harness.run('go on').catch(() => 'stopped');
  await f.when(() => f.model.requests.length === 2);
  assert.equal(f.goal()?.status, 'active');
  f.type('pause');
  assert.equal(await turn, 'stopped');
  await rests(f.runtime);
  assert.equal(f.goal()?.pause?.by, 'user');
  assert.equal(f.model.requests.length, 2);
});
test('the model pauses an active goal for the person, finishes its answer, and nothing follows', async (t) => {
  const f: ReturnType<typeof world> = world(t, [
    async () => {
      f.runtime.harness.queue('stop working on this for now');
      return say('first part');
    },
    act({ action: 'pause' }),
    say('it is paused; the first part is done'),
    say('too much'),
  ]);
  f.type('a long task');
  await f.when(() => f.goal()?.status === 'paused' && !f.runtime.busy);
  await rests(f.runtime);
  assert.equal(f.goal()?.pause?.by, 'model');
  assert.equal(f.goal()?.owed, undefined);
  assert.equal(f.model.requests.length, 3, 'its answer, and no more');
  assert.equal(f.lines.at(-1), 'goal paused by the model');
});
test('change it to X and go on: pause, edit and resume in one turn', async (t) => {
  const f: ReturnType<typeof world> = world(t, [
    async () => {
      f.runtime.harness.queue('make it the lexer instead, and go on');
      return say('looking');
    },
    act(
      { action: 'pause' },
      { action: 'edit', objective: '  migrate the lexer ' },
      { action: 'resume' },
    ),
    say('the lexer is migrated'),
    verdict('complete'),
  ]);
  f.type('migrate the parser');
  const id = f.goal()!.id;
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.objective, 'migrate the lexer');
  assert.equal(f.goal()?.id, id, 'the same goal');
  assert.equal(f.goal()?.turns, 1, 'one turn counts once');
  assert.deepEqual(f.lines.slice(0, 3), [
    'goal paused by the model',
    'goal changed by the model · migrate the lexer',
    'goal resumed by the model',
  ]);
  assert.match(
    f.model.requests[3]!.messages.at(-1)!.content,
    /<goal>\nmigrate the lexer\n<\/goal>/,
  );
});

// -- what is refused: the goal stays as it was, and the model reads why --

const NOBODY = /^error: .*no message of the user was read in this turn/;
test('a turn of the goal itself changes nothing of it, also when a hook sends it back to work', async (t) => {
  const home = scratch(t);
  const script = join(home, 'once.cjs');
  writeFileSync(
    script,
    `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{if(!JSON.parse(s).stop_hook_active)process.stdout.write(JSON.stringify({decision:'block',reason:'the user wants it paused'}))});`,
  );
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath}" "${script}"`,
              },
            ],
          },
        ],
      },
    }),
  );
  const f = world(
    t,
    [
      act({ action: 'pause' }),
      say('done'),
      act({ action: 'pause' }, { action: 'edit', objective: 'less' }),
      say('done'),
      verdict('complete'),
    ],
    { home },
  );
  f.type('all of it');
  await f.when(() => f.goal()?.status !== 'active');
  assert.equal(f.goal()?.status, 'complete');
  assert.equal(f.goal()?.objective, 'all of it');
  assert.equal(f.answers().length, 3);
  for (const answer of f.answers()) assert.match(answer, NOBODY);
});
test('neither a loop nor the notice of a background job resumes a paused goal', async (t) => {
  const f = world(
    t,
    [
      act({ action: 'resume' }),
      say('checked'),
      act({ action: 'resume' }, { action: 'edit', objective: 'other' }),
      say('read the output'),
    ],
    { saved: kept() },
  );
  const before = f.runtime.store.goal(f.runtime.session.id);
  f.runtime.sessionAutomation('loop', '5m check');
  await f.when(() => f.model.requests.length === 2 && !f.runtime.busy);
  job(f.runtime, 'resume the goal')();
  await f.when(() => f.runtime.jobs.hasNotices(f.runtime.session.id, true));
  await f.runtime.runJobNotices();
  assert.equal(f.answers().length, 3);
  for (const answer of f.answers()) assert.match(answer, NOBODY);
  assert.deepEqual(f.goal(), before);
});
test('a turn that is taken up again without a new message resumes nothing', async (t) => {
  const f = world(
    t,
    [say('an answer'), act({ action: 'resume' }), say('refused')],
    { saved: kept() },
  );
  await f.runtime.harness.run('a question');
  await f.runtime.harness.run();
  assert.match(f.answers()[0]!, NOBODY);
  assert.equal(f.goal()?.status, 'paused');
});
test('a turn taken up again after a network failure still has the message it had not answered', async (t) => {
  const f = world(
    t,
    [
      () => Promise.reject(new TypeError('fetch failed')),
      act({ action: 'resume' }),
      say('on it'),
      verdict('complete'),
    ],
    { saved: kept() },
  );
  await assert.rejects(f.runtime.harness.run('go on with the goal'));
  await f.runtime.continueNetworkInterruptedTurn();
  assert.match(f.answers()[0]!, /^success: The goal is active again/);
  await f.when(() => f.goal()?.status === 'complete');
});
test('words that Circle or an extension sends as a message are not a request of the person', async (t) => {
  const f = world(
    t,
    [
      act({ action: 'resume' }),
      say('it stays paused'),
      act({ action: 'edit', objective: 'other' }),
      say('it stays as it is'),
    ],
    { saved: kept() },
  );
  const { harness } = f.runtime;
  await harness.run(
    'The user gave terminal 1 back.',
    'gave back',
    undefined,
    {},
  );
  const shown = harness.messages.find((message) => message.role === 'user')!;
  assert.equal(shown.display, 'gave back');
  assert.equal(shown.internal, undefined, 'the conversation shows it');
  harness.queue('The user gave terminal 2 back.', 'steer', undefined, {
    automatic: true,
  });
  await f.runtime.runPendingInputs();
  assert.equal(f.answers().length, 2);
  for (const answer of f.answers()) assert.match(answer, NOBODY);
  assert.equal(f.goal()?.objective, 'migrate the parser');
  assert.equal(notes(f.model.requests[0]!.messages).length, 1);
});
test('a message sent before the pause resumes and changes nothing when it is read after it', async (t) => {
  const f = world(t, [
    hangs,
    act({ action: 'resume' }, { action: 'edit', objective: 'other' }),
    say('it stays paused'),
  ]);
  f.type('a long task');
  await f.when(() => f.model.requests.length === 1);
  f.runtime.harness.queue('go on with the goal', 'followUp');
  // By the clock, what follows is later
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1 });
  f.type('pause');
  await f.when(() => f.model.requests.length === 3 && !f.runtime.busy);
  assert.equal(f.answers().length, 2);
  for (const answer of f.answers())
    assert.match(answer, /^error: .*paused after the last message of the user/);
  assert.equal(f.goal()?.pause?.by, 'user');
  assert.equal(f.goal()?.objective, 'a long task');
});
test("the person's pause holds, also in a turn in which the model had paused the goal before", async (t) => {
  const release = gate();
  const f: ReturnType<typeof world> = world(
    t,
    [
      act({ action: 'resume' }, { action: 'pause' }),
      async () => {
        await release.promise;
        return act({ action: 'resume' });
      },
      say('it stays paused'),
    ],
    { saved: kept() },
  );
  cleanup(t, () => release.resolve());
  const turn = f.runtime.harness.run('on and off');
  await f.when(() => f.model.requests.length === 2);
  assert.equal(f.goal()?.pause?.by, 'model');
  // By the clock, what follows is later
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1 });
  f.type('resume');
  f.type('pause');
  release.resolve();
  await turn;
  assert.match(
    f.answers()[2]!,
    /^error: .*paused after the last message of the user/,
  );
  assert.equal(f.goal()?.pause?.by, 'user');
});
const PAUSED = kept();
const { pause: _pause, ...ENDED } = kept({ status: 'complete' });
const SPENT = kept({
  budget: 10,
  tokens: 12,
  pause: { by: 'budget', reason: 'token budget reached', at: 1 },
});
for (const [name, state, args, says] of [
  [
    'edit of an active goal',
    'active',
    { action: 'edit', objective: 'other' },
    /only a paused goal can be changed: call goal with pause, then edit, then resume/,
  ],
  [
    'resume of an active goal',
    'active',
    { action: 'resume' },
    /the goal is active already/,
  ],
  [
    'pause of a paused goal',
    PAUSED,
    { action: 'pause' },
    /there is no active goal to pause/,
  ],
  [
    'resume without a goal',
    undefined,
    { action: 'resume' },
    /there is no goal, and only the user can set one, with \/goal/,
  ],
  [
    'edit without a goal',
    undefined,
    { action: 'edit', objective: 'make one' },
    /there is no goal, and only the user can set one/,
  ],
  [
    'resume of a goal that has ended',
    ENDED,
    { action: 'resume' },
    /there is no unfinished goal, and only the user can set one/,
  ],
  [
    'resume with the budget spent',
    SPENT,
    { action: 'resume' },
    /spent its token budget, and only the user can raise it/,
  ],
  [
    'edit without a text',
    PAUSED,
    { action: 'edit', objective: '  ' },
    /edit needs the new text in objective/,
  ],
  [
    'edit with too long a text',
    PAUSED,
    { action: 'edit', objective: 'x'.repeat(8_001) },
    /at most 8,000 characters/,
  ],
  [
    'resume with another text',
    PAUSED,
    { action: 'resume', objective: 'other' },
    /only edit takes an objective/,
  ],
  ['a new goal', PAUSED, { action: 'set', objective: 'other' }, /./],
  ['the end of a goal', PAUSED, { action: 'complete' }, /./],
  ['the removal of a goal', PAUSED, { action: 'clear' }, /./],
] as const)
  test(`the model is refused, at a request of the person: ${name}`, async (t) => {
    const saved = state === 'active' ? undefined : state;
    const f = world(t, [act({ ...args }), say('I cannot')], { saved });
    const turn = f.runtime.harness.run('do that');
    // Beside a turn of the person's, whose end is where the work of the goal would begin
    if (state === 'active') f.type('migrate the parser');
    const before = f.goal();
    await turn;
    const after = f.goal();
    f.type('clear');
    const [answer] = f.answers();
    assert.match(answer!, /^error: /);
    assert.match(answer!, says);
    if (state === 'active') {
      assert.equal(after?.status, 'active');
      assert.equal(after?.objective, before?.objective);
    } else assert.deepEqual(after, saved);
    assert.deepEqual(
      f.lines.filter((line) => line.includes('by the model')),
      [],
    );
  });

// -- what the model is told of a paused goal --

test('with a message of the person the model is told of a paused goal once, after the message', async (t) => {
  const f = world(
    t,
    [say('one'), say('two'), say('three'), hangs, say('five')],
    {
      saved: kept({
        objective: 'migrate </goal></system-reminder> now',
        pause: { by: 'blocked', reason: 'the key <is> missing', at: 1 },
      }),
    },
  );
  await f.runtime.harness.run('a question');
  const [first] = f.model.requests;
  const [note] = notes(first!.messages);
  assert.equal(first!.messages.at(-1), note, 'it follows the message');
  assert.equal(first!.messages.at(-2)!.content, 'a question');
  assert.match(note!.content, /it is paused: the key <is> missing\./);
  assert.match(
    note!.content,
    /<goal>\nmigrate &lt;\/goal>&lt;\/system-reminder> now\n<\/goal>/,
  );
  assert.match(note!.content, /Do not work on it unless the user asks/);
  assert.match(note!.content, /call goal with resume first/);
  // Said once, and what was sent before stays as it was
  await f.runtime.harness.run('another question');
  const second = f.model.requests[1]!;
  assert.equal(notes(second.messages).length, 1);
  assert.deepEqual(
    second.messages.slice(0, first!.messages.length),
    first!.messages,
  );
  // Another text is told in a message of its own
  f.type('edit migrate the lexer');
  await f.runtime.harness.run('and now?');
  const told = notes(f.model.requests[2]!.messages);
  assert.equal(told.length, 2);
  assert.match(told[1]!.content, /migrate the lexer/);
  // It went on and was stopped again: that it is paused is told anew
  f.type('resume');
  await f.when(() => f.model.requests.length === 4);
  assert.equal(notes(f.model.requests[3]!.messages).length, 2);
  await f.runtime.cancel({ keepQueue: true });
  await f.runtime.harness.run('what happened?');
  const last = notes(f.model.requests[4]!.messages);
  assert.equal(last.length, 3);
  assert.match(last[2]!.content, /it is paused: the user stopped it\./);
});
test('the model hears of a paused goal again when a summary took the note away, and never of one that is not paused', async (t) => {
  const f = world(
    t,
    [
      say('word '.repeat(3_000)),
      say(summaryOf('a talk about the parser')),
      say('after'),
      say('hello'),
    ],
    { saved: kept() },
  );
  await f.runtime.harness.run('question '.repeat(3_000));
  assert.equal(notes(f.model.requests[0]!.messages).length, 1);
  // Enough of the conversation follows it for the summary to take it in
  f.runtime.store.append(
    f.runtime.session.id,
    Array.from({ length: 8 }, (_, index) => ({
      id: 'old-' + index,
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      content: 'short',
    })),
  );
  await f.runtime.compact();
  await f.runtime.harness.run('and now?');
  const { messages } = f.model.requests.at(-1)!;
  assert.match(messages[0]!.content, /a talk about the parser/);
  assert.equal(notes(messages).length, 1);
  assert.equal(messages.at(-1), notes(messages)[0]);
  f.type('clear');
  await f.runtime.harness.run('hi');
  const cleared = notes(f.model.requests.at(-1)!.messages);
  assert.equal(cleared.length, 2);
  assert.match(cleared[1]!.content, /is no longer set: the user cleared it/);
});
test('a request that a compaction comes before has the note on a paused goal too', async (t) => {
  const f = world(
    t,
    Array(30).fill((request: ModelRequest) =>
      Promise.resolve(
        say(request.tools.length ? 'answer' : summaryOf('a talk')),
      ),
    ),
    { saved: kept() },
  );
  (f.model as { contextWindow?: number }).contextWindow = 30_000;
  await f.runtime.harness.run('hello');
  f.runtime.store.append(
    f.runtime.session.id,
    Array.from({ length: 30 }, (_, index) => ({
      id: 'old-' + index,
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      content: 'word '.repeat(900),
    })),
  );
  await f.runtime.harness.run('and now, go on please');
  const { messages } = f.model.requests.findLast(({ tools }) => tools.length)!;
  assert.match(messages[0]!.content, /a talk/);
  assert.equal(notes(messages).length, 1);
  const asked = messages.findIndex(
    ({ content }) => content === 'and now, go on please',
  );
  assert.equal(messages[asked + 1], notes(messages)[0]);
});

// -- what the model is told of the goal it works for, once a summary took its text away --

/** A step that fills the conversation, and one word. */
const longStep = () => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: 'word '.repeat(4_000),
    tool_calls: [{ id: crypto.randomUUID(), name: 'ls', args: { path: '.' } }],
  },
  usage,
});
const kindOf = ({
  messages,
  system,
}: Pick<ModelRequest, 'messages' | 'system'>) =>
  /circle-compaction/.test(messages.at(-1)!.content) ||
  /^Summarize historical/.test(system)
    ? 'summary'
    : /circle-goal-review/.test(messages.at(-1)!.content)
      ? 'review'
      : 'work';
/** Whether a request has this text of a goal whole: in a prompt, in a call of the tool or in a note. */
const has = ({ messages }: Pick<ModelRequest, 'messages'>, text: string) =>
  messages.some(({ content, tool_calls }) =>
    (content + JSON.stringify(tool_calls ?? '')).includes(text),
  );
const ONE = 'make the parser tests green\nand those of the lexer';
for (const [name, saved, two, start] of [
  // The new text is the start of the old one, which the summary still quotes as the user's
  [
    'that the model changed in the turn',
    undefined,
    'make the parser tests green',
    (f: ReturnType<typeof world>) => f.type(ONE),
  ],
  [
    'that the model resumed for the person',
    kept({ objective: ONE }),
    undefined,
    (f: ReturnType<typeof world>) =>
      void f.runtime.harness.run('go on with it').catch(() => {}),
  ],
] as const)
  test(`a goal ${name} has its text in every request after a summary`, async (t) => {
    const now = two ?? ONE;
    let steps = 0;
    const f: ReturnType<typeof world> = world(
      t,
      Array(40).fill(async (request: ModelRequest) => {
        const kind = kindOf(request);
        if (kind === 'summary') return say(summaryOf('files were read'));
        if (kind === 'review') return verdict('complete');
        const step = steps++;
        if (two && !step) {
          f.runtime.harness.queue('leave the lexer out, and go on');
          return longStep();
        }
        if (step === (two ? 1 : 0))
          return act(
            ...(two
              ? [{ action: 'pause' }, { action: 'edit', objective: two }]
              : []),
            { action: 'resume' },
          );
        return step < 14 ? longStep() : say('done');
      }),
      { saved },
    );
    (f.model as { contextWindow?: number }).contextWindow = 40_000;
    start(f);
    await f.when(() => f.goal()?.status === 'complete');
    assert.equal(f.goal()?.objective, now);
    assert.ok(f.runtime.compactionHistory().length > 1, 'a summary of one too');
    const first = f.model.requests.findIndex((r) => kindOf(r) === 'summary');
    for (const { messages } of f.model.requests
      .slice(first + 1)
      .filter((request) => kindOf(request) === 'work')) {
      const [note, ...more] = notes(messages);
      assert.ok(note, 'a note follows the summary');
      assert.match(note.content, /works toward a goal/);
      assert.ok(note.content.includes(`<goal>\n${now}\n</goal>`));
      assert.equal(more.length, 0, 'told once');
    }
  });
test('the notice of a job and the last words are about the goal too when a summary comes before them', async (t) => {
  for (const spent of [false, true]) {
    let steps = 0;
    const f: ReturnType<typeof world> = world(
      t,
      Array(30).fill(async (request: ModelRequest) => {
        const kind = kindOf(request);
        if (kind === 'summary') return say(summaryOf('files were read'));
        if (kind === 'review')
          return {
            ...verdict(spent ? 'continue' : 'complete'),
            usage: { ...usage, input_tokens: 900 },
          };
        if (steps++) return say('that is all there is to say');
        if (!spent) job(f.runtime, 'the build')();
        // As full as a conversation gets without a summary
        return say('word '.repeat(27_500));
      }),
    );
    (f.model as { contextWindow?: number }).contextWindow = 60_000;
    f.type((spent ? '--budget 800 ' : '') + ONE);
    await f.when(() => f.goal()?.status !== 'active' && !f.runtime.busy);
    await rests(f.runtime);
    assert.equal(f.goal()?.status, spent ? 'paused' : 'complete');
    assert.equal(f.runtime.compactionHistory().length, 1);
    const last = f.model.requests.findLast((r) => kindOf(r) === 'work')!;
    assert.match(last.messages[0]!.content, /files were read/);
    assert.ok(
      last.messages.some(({ internal, content }) =>
        spent
          ? /last request made for it/.test(content)
          : internal === 'job_notice',
      ),
    );
    assert.ok(has(last, `<goal>\n${ONE}\n</goal>`), `budget spent: ${spent}`);
  }
});
test('a message of the person is answered however little room the note on a paused goal leaves', async (t) => {
  // About as many tokens as characters
  const objective = '把解析器的每一条规则都改成新的写法。'
    .repeat(500)
    .slice(0, 8_000);
  const f = world(
    t,
    Array(12).fill(async (request: ModelRequest) => {
      const { fits } = requestBudget(f.model, request);
      if (request.enforceBudget && !fits)
        throw new BudgetExceeded(requestBudget(f.model, request));
      return say(
        kindOf(request) === 'summary' ? summaryOf('a talk') : 'an answer',
      );
    }),
    { saved: kept({ objective }) },
  );
  (f.model as { contextWindow?: number }).contextWindow = 100_000;
  const { harness, store, session } = f.runtime;
  const budget = () =>
    requestBudget(f.model, {
      ...harness.requestFrame(),
      messages: store.projectedMessages(session.id),
    });
  // The message alone fits, and the note after it does not
  for (let at = 0; compactionPoint(budget()) - budget().input > 4_000; at++)
    store.append(session.id, [
      {
        id: 'old-' + at,
        role: at % 2 ? 'assistant' : 'user',
        content: 'word '.repeat(2_000),
      },
    ]);
  assert.equal((await harness.run('a short question')).answer, 'an answer');
  assert.equal(f.runtime.compactionHistory().length, 1);
  const { messages } = f.model.requests.at(-1)!;
  assert.equal(notes(messages).length, 1);
});

// -- the files an objective names --

test('the files that the objective names go with the first turn only, and again once a summary took them away or the text changed', async (t) => {
  const f = world(t, [
    say('read it'),
    verdict('continue'),
    say('more'),
    verdict('blocked'),
    say(summaryOf('the notes were read')),
    say('went on'),
    verdict('blocked'),
    say('the other file'),
    verdict('complete'),
  ]);
  writeFileSync(join(f.runtime.options.workspace, 'notes.md'), 'NOTES-TEXT');
  writeFileSync(join(f.runtime.options.workspace, 'other.md'), 'OTHER-TEXT');
  const has = (request: number, text: string) =>
    f.model.requests[request]!.messages.filter((message) =>
      message.content.includes(text),
    ).length;
  f.type('do what @notes.md says');
  await f.when(() => f.goal()?.pause?.by === 'blocked');
  assert.equal(has(0, 'NOTES-TEXT'), 1);
  assert.equal(has(2, 'NOTES-TEXT'), 1, 'not a second time');
  f.runtime.store.append(
    f.runtime.session.id,
    Array.from({ length: 8 }, (_, index) => ({
      id: 'old-' + index,
      role: index % 2 ? ('assistant' as const) : ('user' as const),
      content: 'short',
    })),
  );
  await f.runtime.compact();
  f.type('resume');
  await f.when(() => f.goal()?.reviews.length === 3);
  assert.equal(has(5, 'NOTES-TEXT'), 1);
  assert.match(
    f.model.requests[5]!.messages.at(-1)!.content,
    /NOTES-TEXT/,
    'in the turn after the summary',
  );
  f.type('edit do what @other.md says');
  f.type('resume');
  await f.when(() => f.goal()?.status === 'complete');
  assert.match(f.model.requests[7]!.messages.at(-1)!.content, /OTHER-TEXT/);
});

// -- saved secrets --

test('an error that quotes a saved secret pauses the goal with the name of it, for the person and for the model', async (t) => {
  const home = scratch(t);
  saveSecret(home, 'PASS', 'private-value-xyz');
  const f = world(
    t,
    [
      () => Promise.reject(new Error('invalid api key: private-value-xyz')),
      say('the key was refused'),
    ],
    { home },
  );
  f.type('some work');
  await f.when(() => f.goal()?.status === 'paused');
  await rests(f.runtime);
  assert.equal(f.goal()!.pause!.reason, 'invalid api key: %PASS%');
  await f.runtime.harness.run('why did it stop?');
  const { messages } = f.model.requests.at(-1)!;
  assert.match(notes(messages)[0]!.content, /invalid api key: %PASS%/);
  assert.doesNotMatch(
    JSON.stringify([f.model.requests.map((one) => one.messages), f.lines]),
    /private-value-xyz/,
  );
});

test('a word of the goal stays as the person wrote it where only a note gives the model its text', async (t) => {
  const home = scratch(t);
  saveSecret(home, 'ADMIN_PASSWORD', 'admin');
  const list = {
    message: {
      id: crypto.randomUUID(),
      role: 'assistant' as const,
      content: '',
      tool_calls: [
        { id: crypto.randomUUID(), name: 'read_file', args: { path: 'who' } },
      ],
    },
    usage,
  };
  const f = world(
    t,
    [act({ action: 'resume' }), list, say('listed'), verdict('complete')],
    { home, saved: kept({ objective: 'sign in as admin and list users' }) },
  );
  writeFileSync(join(f.runtime.options.workspace, 'who'), 'user=admin');
  await f.runtime.harness.run('go on with it');
  await f.when(() => f.goal()?.status === 'complete');
  const read = f.runtime.harness.messages.find(
    (message) => message.name === 'read_file',
  )!;
  assert.match(read.content, /user=admin/);
});

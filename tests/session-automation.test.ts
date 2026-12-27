import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type Usage,
} from '../src/types.js';
import { JobWake } from '../src/job_wake.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import {
  SessionAutomation,
  type AutomaticTurn,
  type AutomationHost,
} from '../src/session_automation.js';
import {
  automationText,
  type AutomationNotice,
} from '../src/session_automation_text.js';
import {
  goalTokens,
  parseGoalCommand,
  readGoal,
  type GoalReview,
  type SessionGoal,
} from '../src/session_goal.js';
import { PlanLimitReached, RetriesExhausted } from '../src/model_guard.js';
import { ModelCompletionFailure } from '../src/model_completion.js';
import {
  cleanup,
  dueTimers,
  follow,
  gate,
  job,
  onRequest,
  rests,
  scratch,
  summaryOf,
  waits,
} from './helpers.js';

type Replies = ConstructorParameters<typeof ScriptedModel>[0];
const reply = (content: string, tokens = 2) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 1 },
});
const verdict = (status: string, reason: string) =>
  reply(JSON.stringify({ status, reason }));
const call = (
  name: string,
  args: Record<string, unknown>,
  tokens = 2,
  id: string = crypto.randomUUID(),
) => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id, name, args }],
  },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 1 },
});
// A request that only ends when its turn is stopped.
const hangs = (request: { signal: AbortSignal }) =>
  new Promise<never>((_, reject) =>
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason),
    ),
  );
function fixture(
  t: TestContext,
  replies: Replies,
  home = scratch(t),
  workspace = scratch(t),
  session?: string,
) {
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime({
    model,
    home,
    workspace,
    session,
    settings: defaultSettings(),
    headless: true,
  });
  cleanup(t, () => runtime.close());
  const goal = () => runtime.store.goal(runtime.session.id);
  const type = (args: string) => runtime.sessionAutomation('goal', args);
  /** The last message of each request, which is what started or followed the turn. */
  const asked = () => model.requests.map((r) => r.messages.at(-1)!.content);
  const when = follow(runtime, model);
  return { runtime, model, home, workspace, goal, type, asked, when };
}
/** The notice of a background job that ended waits to be read. */
const noticeWaits = ({ runtime, when }: ReturnType<typeof fixture>) =>
  when(() => runtime.jobs.hasNotices(runtime.session.id, true));
/** The driver alone, over a store of its own: its host answers what the test sets. */
function driver(
  t: TestContext,
  over: Partial<AutomationHost> & {
    replies?: Replies;
    saved?: SessionGoal;
    asksBeside?: boolean;
  } = {},
) {
  const { replies = [], saved, asksBeside = false, ...host } = over;
  const store = new CheckpointStore();
  cleanup(t, () => store.close());
  const id = store.create(scratch(t), 'scripted').id;
  if (saved) store.setGoal(id, saved);
  const model = new ScriptedModel(replies);
  const { happened, when } = waits();
  onRequest(model, happened);
  const state: {
    busy: boolean;
    message: boolean;
    jobs: string[];
    /** What happens in a turn that this host runs. */
    does?: () => void;
    /** What such a turn fails with. */
    fails?: Error;
  } = { busy: false, message: false, jobs: [] };
  const runs: AutomaticTurn[] = [];
  const told: string[] = [];
  let stops = 0;
  /** What was asked of a goal beside jobs that run: answered with `wait`, unless `replies` are for it. */
  const beside: string[] = [];
  const automation: SessionAutomation = new SessionAutomation({
    sessionId: id,
    store,
    model: () => model.model,
    context: () => [],
    ask: async ({ content, signal, effort, spend }) => {
      if (/^Background jobs .* still run:$/m.test(content) && !asksBeside) {
        beside.push(content);
        return verdict('wait', 'a job still runs');
      }
      const response = await model.complete({
        system: '',
        messages: [{ id: 'question', role: 'user', content }],
        tools: [],
        signal,
        token: () => {},
        ...(effort === undefined ? {} : { effort }),
      });
      spend(response.usage);
      signal.throwIfAborted();
      return response;
    },
    writable: () => true,
    messageWaits: () => state.message,
    busy: () => state.busy,
    jobs: () => state.jobs,
    jobNames: () => state.jobs.map((job) => job.split(' · ')[0]!),
    noticeWaits: () => false,
    sendWaiting: async () => {},
    run: async (turn) => {
      runs.push(turn);
      automation.turnStarted({ source: turn.source });
      state.does?.();
      const { fails } = state;
      if (fails) {
        automation.turnFailed({
          interrupted: false,
          message: fails.message,
          error: fails,
        });
        throw fails;
      }
      automation.turnEnded();
    },
    stopTurn: () => stops++,
    notice: (message) => {
      told.push(automationText(message));
      happened();
    },
    changed: happened,
    redact: (text) => text,
    ...host,
  });
  cleanup(t, () => automation.disarm());
  return {
    automation,
    store,
    model,
    state,
    runs,
    beside,
    told,
    goal: () => store.goal(id),
    stops: () => stops,
    when,
  };
}
const saved = (over: Partial<SessionGoal> = {}): SessionGoal => ({
  id: 'g1',
  objective: 'kept',
  status: 'paused',
  pause: { by: 'user', reason: 'you paused it', at: 1 },
  turns: 0,
  tokens: 0,
  ms: 0,
  reviews: [],
  ...over,
});
const cost = (input: number, output = 0, cached = 0): Usage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: cached,
});
/** A mocked clock, and the ticks that let what a timer started settle. */
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
  };
}

// -- the record --

test('a goal that cannot be saved leaves the accepted one and its continuation intact', async (t) => {
  const f = fixture(t, [
    reply('verified the first objective'),
    verdict('complete', 'verified'),
  ]);
  f.type('first objective');
  const failure = t.mock.method(f.runtime.store, 'setGoal', () => {
    throw Error('fixture write failed');
  });
  try {
    for (const args of ['pause', 'clear']) {
      assert.throws(() => f.type(args), /fixture write failed/);
      assert.equal(f.runtime.goal?.objective, 'first objective');
      assert.equal(f.runtime.goal?.status, 'active');
    }
  } finally {
    failure.mock.restore();
  }
  await f.when(() => f.goal()?.status === 'complete');
  assert.match(f.asked()[0]!, /first objective/);
  assert.equal(f.model.requests.length, 2);
});
test('a failed review write pauses in memory without announcing an unsaved completion', async (t) => {
  const entered = gate(),
    release = gate();
  const f = fixture(t, [
    reply('evidence'),
    async () => {
      entered.resolve();
      await release.promise;
      return verdict('complete', 'evidence');
    },
  ]);
  cleanup(t, () => release.resolve());
  f.type('check work');
  await entered.promise;
  const store = f.runtime.store,
    save = store.setGoal.bind(store);
  const attempted = gate();
  t.mock.method(
    store,
    'setGoal',
    (id: string, value?: Parameters<typeof save>[1]) => {
      if (value?.status === 'complete') {
        attempted.resolve();
        throw Error('fixture verdict write failed');
      }
      save(id, value);
    },
  );
  release.resolve();
  await attempted.promise;
  assert.equal(f.runtime.goal?.status, 'paused');
  assert.deepEqual(f.runtime.goal?.pause?.by, 'error');
  assert.match(f.runtime.goal!.pause!.reason, /fixture verdict write failed/);
  assert.deepEqual(f.goal()?.reviews, []);
  assert.equal(f.model.requests.length, 2);
});
test('a failed goal pause write during shutdown still closes owned jobs and the session store', async (t) => {
  const runtime = new AgentRuntime({
    home: scratch(t),
    workspace: scratch(t),
    settings: defaultSettings(),
    model: new ScriptedModel(),
    headless: true,
  });
  const closeJobs = t.mock.method(runtime.jobs, 'close'),
    closeStore = t.mock.method(runtime.store, 'close');
  runtime.sessionAutomation('goal', 'unfinished work');
  t.mock.method(runtime.store, 'setGoal', () => {
    throw Error('fixture shutdown write failed');
  });
  try {
    await assert.rejects(runtime.close(), /fixture shutdown write failed/);
    assert.equal(closeJobs.mock.callCount(), 1);
    assert.equal(closeStore.mock.callCount(), 1);
  } finally {
    if (!closeJobs.mock.callCount()) await runtime.jobs.close();
    if (!closeStore.mock.callCount()) runtime.store.close();
  }
});
test('records of earlier versions are read, and one that cannot be read leaves a conversation without a goal', async (t) => {
  const old = {
    objective: 'ship it',
    status: 'budget',
    reason: 'token budget reached',
    budget: 50,
    tokens: 60,
    turns: 3,
    reviews: [{ turn: 1, model: 'm', verdict: 'continue', reason: 'more' }],
  };
  const read = readGoal(JSON.stringify(old))!;
  assert.equal(read.status, 'paused');
  assert.equal(read.pause?.by, 'budget');
  assert.equal(read.tokens, 60);
  assert.ok(read.id);
  // One `reason` said why a goal was paused and what its last review found
  for (const [reason, by, words] of [
    ['stopped by the user', 'interrupt', 'you stopped it'],
    [
      'the work turn stopped',
      'closed',
      'paused in an earlier version of Circle',
    ],
    ['invalid goal review', 'review', 'invalid goal review'],
    ['fetch failed', 'error', 'fetch failed'],
    ['more', 'closed', 'paused in an earlier version of Circle'],
  ]) {
    const { pause } = readGoal(
      JSON.stringify({ ...old, status: 'paused', reason }),
    )!;
    assert.deepEqual([pause?.by, pause?.reason], [by, words]);
  }
  // What a review said that only the person can give is still said
  const blocked = { ...old.reviews[0], verdict: 'blocked', reason: 'a key' };
  assert.deepEqual(
    readGoal(
      JSON.stringify({
        ...old,
        status: 'paused',
        reason: 'a key',
        reviews: [blocked],
      }),
    )?.pause,
    { by: 'blocked', reason: 'a key', at: 0 },
  );
  // 1.27 kept what a later version had written of a pause, and wrote its own reason beside it
  const back = readGoal(
    JSON.stringify({
      ...old,
      status: 'paused',
      pause: { by: 'user', reason: 'you paused it', at: 5 },
      cut: true,
      reason: 'a key',
      reviews: [blocked],
    }),
  );
  assert.deepEqual(back?.pause, { by: 'blocked', reason: 'a key', at: 0 });
  assert.equal(back?.cut, undefined);
  for (const broken of [
    '',
    'null',
    '[]',
    '{}',
    '{"objective":"x","status":"?"}',
  ])
    assert.equal(readGoal(broken), undefined, broken);

  const first = fixture(t, []);
  first.type('ship it');
  const id = first.runtime.session.id;
  await first.runtime.close();
  const db = new CheckpointStore(first.home);
  (db as unknown as { db: import('node:sqlite').DatabaseSync }).db
    .prepare('UPDATE session_goals SET goal=? WHERE session_id=?')
    .run('{"objective":', id);
  db.close();
  const f = fixture(t, [reply('hello')], first.home, first.workspace, id);
  assert.equal(f.goal(), undefined);
  assert.equal((await f.runtime.harness.run('hi')).answer, 'hello');
});

// -- commands --

test('what is typed after /goal is a command, a budget or an objective', () => {
  assert.deepEqual(parseGoalCommand(''), { do: 'status' });
  assert.deepEqual(parseGoalCommand(' status '), { do: 'status' });
  for (const word of ['clear', 'stop', 'off', 'reset', 'none', 'cancel'])
    assert.deepEqual(parseGoalCommand(word), { do: 'clear' });
  assert.deepEqual(parseGoalCommand('fix the build'), {
    do: 'set',
    objective: 'fix the build',
  });
  assert.deepEqual(parseGoalCommand('--budget 50 fix it'), {
    do: 'set',
    objective: 'fix it',
    budget: 50,
  });
  assert.deepEqual(parseGoalCommand('-- stop the leak'), {
    do: 'set',
    objective: 'stop the leak',
  });
  assert.deepEqual(parseGoalCommand('--budget 9 -- edit the docs'), {
    do: 'set',
    objective: 'edit the docs',
    budget: 9,
  });
  assert.deepEqual(parseGoalCommand('edit --budget none'), {
    do: 'edit',
    budget: null,
  });
  assert.deepEqual(parseGoalCommand('edit --budget 70 the new text'), {
    do: 'edit',
    objective: 'the new text',
    budget: 70,
  });
  // The typed line of each of these goes back to the input box
  for (const refused of [
    '--budget x fix it',
    '--budget 0 fix it',
    '--budget=5 fix it',
    '--budget 5',
    '--',
    'edit',
    'edit --budget soon',
    'resume please',
    'x'.repeat(8_001),
  ])
    assert.throws(
      () => parseGoalCommand(refused),
      { name: 'AutomationRefused', typed: true },
      refused.slice(0, 30),
    );
  assert.equal(parseGoalCommand('-- ' + '字'.repeat(8_000)).do, 'set');
});
test('control words end or show a goal and list loops; none becomes an objective or a prompt', (t) => {
  for (const word of ['stop', 'off', 'reset', 'none', 'cancel', 'clear']) {
    const d = driver(t, { saved: saved() });
    d.automation.goalCommand('status');
    assert.equal(d.goal()?.objective, 'kept');
    assert.equal(
      automationText(d.automation.goalCommand(word)),
      'goal cleared · kept',
    );
    assert.equal(d.goal(), undefined, word);
    assert.deepEqual(d.automation.loopCommand('list'), {
      kind: 'loops',
      loops: [],
    });
  }
});
test('/goal says how a goal stands, why it is paused and what can be done, also once it has ended', (t) => {
  const review = {
    turn: 2,
    model: 'm',
    verdict: 'continue' as const,
    reason: 'no test result yet',
  };
  const of = (over: Partial<SessionGoal>) =>
    automationText(
      driver(t, { saved: saved(over) }).automation.goalCommand(''),
    );
  assert.equal(
    of({ turns: 2, tokens: 12_345, ms: 134_000, reviews: [review] }),
    'goal paused · kept\n2 turns · 12.3k tokens · 2m 14s\nyou paused it\nlast review · no test result yet\n/goal resume · /goal edit · /goal clear',
  );
  assert.match(
    of({
      budget: 10,
      tokens: 12,
      pause: { by: 'budget', reason: 'token budget reached', at: 1 },
    }),
    /0 turns · 12\/10 tokens\ntoken budget reached\n\/goal edit --budget N · \/goal clear$/,
  );
  assert.equal(
    of({
      status: 'complete',
      pause: undefined,
      turns: 1,
      reviews: [{ ...review, verdict: 'limit', reason: '20 turns are over' }],
    }),
    'goal complete · kept\n1 turn · 0 tokens\nended by its own limit\nlast review · 20 turns are over\n/goal OBJECTIVE · /goal clear',
  );
  assert.equal(automationText(driver(t).automation.goalCommand('')), 'no goal');
});
test('a review says a long goal in a few words, and /goal all of it', async (t) => {
  const objective = 'Migrate every caller of the old parser. '
    .repeat(20)
    .trim();
  const d = driver(t, {
    replies: [verdict('continue', 'one caller is left')],
    run: async (turn) => {
      if (d.model.requests.length) return;
      d.automation.turnStarted({ source: turn.source });
      d.automation.turnEnded();
    },
  });
  d.automation.goalCommand(objective);
  await d.when(() => d.told.length === 1);
  assert.equal(
    d.told[0],
    'goal active · Migrate every caller of the old parser…\n1 turn · 3 tokens\none caller is left',
  );
  d.automation.goalCommand('pause');
  assert.ok(
    automationText(d.automation.goalCommand('')).startsWith(
      `goal paused · ${objective}\n`,
    ),
  );
});
test('a new objective is refused while a goal is active, and the running turn goes on', async (t) => {
  const release = gate();
  const f = fixture(t, [
    async () => {
      await release.promise;
      return reply('first work');
    },
    verdict('complete', 'done'),
  ]);
  cleanup(t, () => release.resolve());
  f.type('old objective');
  await f.when(() => f.model.requests.length === 1);
  const before = f.goal();
  assert.throws(() => f.type('new objective'), {
    message: 'a goal is active · /goal pause or /goal clear first',
    typed: true,
  });
  assert.throws(() => f.type('edit new objective'), {
    message: 'a goal is active · /goal pause first',
  });
  assert.throws(() => f.type('resume'), /the goal is active/);
  assert.deepEqual(f.goal(), before);
  assert.equal(f.runtime.busy, true);
  release.resolve();
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.objective, 'old objective');
  assert.equal(f.model.requests.length, 2);
});
test('a new objective takes the place of a paused goal and names it, and gets an id of its own', async (t) => {
  const f = fixture(t, [
    hangs,
    reply('answer to the message'),
    reply('new work'),
    verdict('complete', 'done'),
  ]);
  f.type('old objective');
  await f.when(() => f.model.requests.length === 1);
  const old = f.goal()!;
  f.runtime.harness.queue('my question', 'followUp');
  f.type('pause');
  assert.equal(
    automationText(f.type('new objective')),
    'goal active · new objective\nreplaced the paused goal · old objective',
  );
  assert.notEqual(f.goal()?.id, old.id);
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.objective, 'new objective');
  assert.ok(f.asked().some((text) => text.includes('my question')));
});
test('/goal edit changes a paused goal and nothing else: its counts stay, its title and review go', (t) => {
  const review = {
    turn: 2,
    model: 'm',
    verdict: 'continue' as const,
    reason: 'of the old text',
  };
  const d = driver(t, {
    saved: saved({
      title: 'short',
      turns: 2,
      tokens: 40,
      ms: 5_000,
      budget: 30,
      owed: true,
      reviews: [review],
      pause: { by: 'budget', reason: 'token budget reached', at: 1 },
    }),
  });
  assert.throws(() => d.automation.goalCommand('resume'), {
    message: 'out of budget · /goal edit --budget N',
  });
  assert.equal(
    automationText(d.automation.goalCommand('edit --budget 100')),
    'goal paused · kept\n2 turns · 40/100 tokens\n/goal resume · /goal edit · /goal clear',
  );
  assert.equal(d.goal()?.status, 'paused');
  assert.equal(d.goal()?.owed, true, 'the same text still owes its review');
  assert.equal(d.goal()?.reviews.length, 1);
  assert.equal(d.automation.view.goal?.outOfBudget, false);
  d.automation.goalCommand('edit another text');
  const goal = d.goal()!;
  assert.equal(goal.status, 'paused');
  assert.equal(goal.id, 'g1');
  assert.equal(goal.objective, 'another text');
  assert.deepEqual(
    [goal.turns, goal.tokens, goal.ms, goal.budget],
    [2, 40, 5_000, 100],
  );
  assert.equal(goal.title, undefined);
  assert.equal(goal.owed, undefined);
  assert.deepEqual(goal.reviews, []);
  d.automation.goalCommand('edit --budget none');
  assert.equal(d.goal()?.budget, undefined);
  assert.throws(() => driver(t).automation.goalCommand('edit x'), /no goal/);
});
test('a long objective is shown once its few words come, or cut when they do not', async (t) => {
  const long =
    'Migrate every call site of the parser to the new API until npm test exits 0 and nothing else changed';
  let give = (_title: string) => {};
  const named = driver(t, {
    busy: () => true,
    summary: () => new Promise<string>((done) => (give = done)),
  });
  const title = () => named.automation.view.goal?.title;
  named.automation.goalCommand(long);
  assert.equal(title(), '', 'nothing that would be replaced');
  give('Move the parser to the new API');
  await named.when(() => title() !== '');
  assert.equal(title(), 'Move the parser to the new API');
  assert.equal(named.goal()?.title, 'Move the parser to the new API');
  // Words for a text that has been changed since are not the new one's
  named.automation.goalCommand('pause');
  named.automation.goalCommand('edit ' + long + ' at all');
  const late = give;
  named.automation.goalCommand('edit fix the build');
  assert.equal(title(), 'fix the build', 'short words are whole');
  late('Too late');
  await dueTimers();
  assert.equal(title(), 'fix the build');
  for (const summary of [
    undefined,
    () => Promise.reject(new Error('offline')),
  ]) {
    const cut = driver(t, { busy: () => true, summary });
    cut.automation.goalCommand(long);
    await cut.when(() => cut.automation.view.goal?.title !== '');
    assert.match(cut.automation.view.goal!.title, /^Migrate every .*…$/);
  }
});

// -- reviews --

test('a verdict that asks for more goes to the next turn, and each review and turn counts', async (t) => {
  const f = fixture(t, [
    reply('first check failed'),
    verdict('continue', 'first check failed; inspect again'),
    reply('second check passed'),
    verdict('complete', 'second check passed'),
  ]);
  f.type('verify the result');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.model.requests.length, 4);
  assert.equal(f.model.requests[1]!.effort, undefined);
  assert.equal(
    f.model.requests[1]!.messages.at(-2)!.content,
    'first check failed',
  );
  assert(
    f.model.requests[2]!.messages.some(
      (row) =>
        row.internal === 'goal' &&
        row.content.includes('first check failed; inspect again'),
    ),
  );
  const g = f.goal()!;
  assert.equal(g.tokens, 12);
  assert.equal(g.reviews.length, 2);
  assert.equal(g.turns, 2);
  assert.equal(g.owed, undefined);
});
test('the review of a goal thinks as the conversation does, but where the model alone decides for how long', async (t) => {
  for (const thinkingSwitch of [false, true]) {
    const f = fixture(t, [
      reply('done'),
      reply('{"status":"complete","reason":"done"}'),
    ]);
    Object.assign(f.model, {
      modelFacts: { model: 'x', thinkingSwitch },
      outputBudget: 32_000,
    });
    const asked: (number | undefined)[] = [];
    const complete = f.model.complete.bind(f.model);
    f.model.complete = (request) => {
      asked.push(request.maxTokens);
      return complete(request);
    };
    f.type('verify the result');
    await f.when(() => f.goal()?.status === 'complete');
    assert.equal(f.model.requests[1]!.effort, thinkingSwitch ? '' : undefined);
    assert.equal(asked[1], 8192, 'room to reason in');
  }
});

// The reviewer's thinking used up its output cap: the reply has no verdict.
const cutShort = () => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant' as const,
    content: '',
    truncated: true,
    completion: { reason: 'length' as const, complete: false },
  },
  usage: { ...emptyUsage(), input_tokens: 2, output_tokens: 1 },
});
test('a goal review cut short by its output cap is asked once more without thinking', async (t) => {
  const f = fixture(t, [
    reply('work evidence'),
    cutShort(),
    verdict('complete', 'the evidence shows it'),
  ]);
  f.type('check evidence');
  await f.when(() => f.goal()?.status === 'complete');
  assert.deepEqual(
    f.model.requests.map((request) => request.effort),
    [undefined, undefined, ''],
  );
  assert.equal(f.goal()?.tokens, 9, 'both review requests count');
});
test('a review that cannot be read, also when it is asked for once more, lets the goal go on as not met, and what it said is kept', async (t) => {
  const f = fixture(t, [
    reply('work evidence'),
    verdict('continue', 'the check is missing'),
    reply('more evidence'),
    reply(`no verdict ${'字'.repeat(3000)}`),
    reply('{"status":["complete"],"reason":"not a scalar verdict"}'),
    call('ls', { path: '.' }),
    reply('last evidence'),
    // Words around the verdict do not spoil it
    reply('So:\n```json\n{"status":"complete","reason":"seen"}\n```\nDone.'),
  ]);
  const told: string[] = [];
  f.runtime.bus.subscribe(({ payload }) => {
    const notice = payload.automation_notice as AutomationNotice | undefined;
    if (notice) told.push(automationText(notice, (key) => `<${key}>`));
  });
  f.type('check evidence');
  await f.when(() => f.goal()?.status === 'complete');
  assert.deepEqual(
    f.goal()?.reviews.map(({ turn, verdict }) => [turn, verdict]),
    [
      [1, 'continue'],
      [3, 'complete'],
    ],
  );
  assert.equal(f.goal()?.unread, undefined);
  assert.match(
    told.find((text) => text.includes('could not be read'))!,
    /^<goal active> · check evidence\n.*\n<the review could not be read, so the goal goes on>$/,
  );
  // The turn after it is not told what a review said of an earlier one
  assert.match(f.asked()[2]!, /Last review: the check is missing/);
  assert.match(f.asked()[5]!, /^Work toward this goal: check evidence/);
  assert.doesNotMatch(f.asked()[5]!, /Last review/);
  const { store, session } = f.runtime;
  const kept = store.calls(session.id).flatMap((one) => one.unusable ?? []);
  assert.deepEqual(
    kept.map(({ why }) => why),
    ['invalid goal review', 'invalid goal review'],
  );
  assert.equal(kept[0]!.said, `no verdict ${'字'.repeat(3000)}`.slice(0, 2000));
  assert.match(kept[1]!.said, /not a scalar verdict/);
  assert.doesNotMatch(
    JSON.stringify([
      f.model.requests.map(({ messages }) => messages),
      f.runtime.harness.messages,
    ]),
    /no verdict 字|not a scalar verdict/,
    'neither the model nor the conversation is given it',
  );
});
test('three reviews in a row that cannot be read pause the goal, which says why and how it goes on, and one that can starts the count anew', async (t) => {
  const unread = [reply('not JSON'), reply('still not JSON')];
  const work = () => [call('ls', { path: '.' }), reply('evidence')];
  const first = fixture(t, [
    ...work(),
    ...unread,
    ...work(),
    ...unread,
    ...work(),
    verdict('continue', 'go on'),
    ...work(),
    ...unread,
    ...work(),
    ...unread,
    ...work(),
    cutShort(),
    cutShort(),
  ]);
  first.type('check evidence');
  await first.when(() => first.goal()?.status === 'paused');
  assert.equal(first.goal()?.turns, 6);
  assert.equal(first.goal()?.pause?.by, 'review');
  assert.match(
    first.goal()!.pause!.reason,
    /^3 reviews in a row could not be read · review failed · model output limit reached.* · \/goal resume goes on with it$/,
  );
  const id = first.runtime.session.id;
  await first.runtime.close();
  // The review is still owed, also after the conversation was closed, and comes before more work.
  // Resumed, the goal has three again
  const f = fixture(
    t,
    [
      ...unread,
      ...work(),
      ...unread,
      ...work(),
      verdict('blocked', 'invalid goal review'),
    ],
    first.home,
    first.workspace,
    id,
  );
  assert.equal(f.goal()?.pause?.by, 'review');
  f.type('resume');
  await f.when(() => f.goal()?.status === 'paused');
  assert.match(f.asked()[0]!, /circle-goal-review/);
  assert.equal(f.goal()?.turns, 8);
  assert.equal(f.goal()?.pause?.by, 'blocked');
  assert.match(
    automationText(f.type(''), (key) => `<${key}>`),
    /\ninvalid goal review\n/,
    'the words of the reviewer are not translated',
  );
});
test('a verdict in a code fence counts, and one unreadable reply is asked for again', async (t) => {
  const f = fixture(t, [
    reply('work evidence'),
    reply('I looked at the evidence.'),
    reply('```json\n{"status":"complete","reason":"shown"}\n```'),
  ]);
  f.type('check evidence');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.reviews.at(-1)?.reason, 'shown');
});
test('a limit in the objective ends a goal as complete and says so', async (t) => {
  const f = fixture(t, [reply('tried'), verdict('limit', 'one turn is over')]);
  f.type('fix the test, or stop after 1 turn');
  await f.when(() => f.goal()?.status === 'complete');
  assert.match(automationText(f.type('')), /\nended by its own limit\n/);
});
test('three turns of the goal without a successful tool call pause it and say why; a message of the person counts anew', async (t) => {
  const turn = [reply('thinking'), verdict('continue', 'nothing was run')];
  const f = fixture(t, [
    ...turn,
    ...turn,
    async () => {
      // The person writes in the third turn: the count starts again
      f.runtime.harness.queue('and mind the docs');
      return reply('thinking');
    },
    reply('noted'),
    verdict('continue', 'nothing was run'),
    ...turn,
    ...turn,
    ...turn,
  ]);
  f.type('make it work');
  await f.when(() => f.goal()?.status === 'paused');
  assert.equal(f.goal()?.pause?.by, 'stalled');
  assert.equal(
    f.goal()?.pause?.reason,
    '3 turns in a row without a successful tool call · nothing was run',
  );
  assert.equal(f.goal()?.turns, 5);
  await rests(f.runtime);
  assert.equal(f.goal()?.turns, 5, 'no turn follows');
});
test('input preempts an in-flight goal review and its stale verdict cannot finish the goal', async (t) => {
  const entered = gate(),
    release = gate();
  const f = fixture(t, [
    reply('old result'),
    async () => {
      entered.resolve();
      await release.promise;
      return verdict('complete', 'stale');
    },
    reply('new evidence'),
    verdict('blocked', 'need the acceptance result'),
  ]);
  cleanup(t, () => release.resolve());
  f.type('check the result');
  await entered.promise;
  await f.runtime.harness.run('use the corrected input');
  assert.equal(f.asked()[2], 'use the corrected input');
  release.resolve();
  await f.when(() => f.goal()?.status === 'paused');
  assert.deepEqual(
    [f.goal()?.pause?.by, f.goal()?.pause?.reason],
    ['blocked', 'need the acceptance result'],
  );
  assert.equal(f.model.requests[3]!.messages.at(-2)!.content, 'new evidence');
  assert.equal(f.goal()!.reviews.length, 1);
});
test('a verdict for a goal that was replaced or changed meanwhile changes nothing', async (t) => {
  for (const change of ['another goal', 'edit another text']) {
    const entered = gate(),
      release = gate();
    const d = driver(t, {
      replies: [
        async () => {
          entered.resolve();
          await release.promise;
          return verdict('complete', 'of the old one');
        },
      ],
    });
    d.automation.goalCommand('first goal');
    await entered.promise;
    d.state.busy = true;
    d.automation.goalCommand('pause');
    d.automation.goalCommand(change);
    release.resolve();
    await dueTimers();
    assert.deepEqual(d.goal()?.reviews, [], change);
    assert.notEqual(d.goal()?.status, 'complete', change);
    // What the late request cost was still spent for the goal it asked about
    assert.equal(d.goal()?.tokens, change.startsWith('edit') ? 3 : 0, change);
  }
});

// -- who stops and resumes --

for (const [word, left] of [
  ['pause', 'paused'],
  ['clear', undefined],
] as const)
  test(`/goal ${word} stops the turn the goal is working in`, async (t) => {
    const f = fixture(t, [hangs, reply('too late')]);
    f.type('long work');
    await f.when(() => f.model.requests.length === 1);
    f.type(word);
    await f.when(() => !f.runtime.busy);
    await rests(f.runtime);
    assert.equal(f.goal()?.status, left);
    assert.equal(
      f.goal()?.pause?.by,
      left && 'user',
      'the stop is not told as a failure',
    );
    assert.equal(f.model.requests.length, 1);
  });
test('pausing a goal leaves a turn of the person alone; stopping a loop stops its run', async (t) => {
  const release = gate();
  const f = fixture(t, [
    async () => {
      await release.promise;
      return reply('my answer');
    },
    hangs,
  ]);
  cleanup(t, () => release.resolve());
  const mine = f.runtime.harness.run('my own question');
  await f.when(() => f.model.requests.length === 1);
  f.type('later work');
  f.type('pause');
  assert.equal(f.runtime.busy, true);
  release.resolve();
  assert.equal((await mine).answer, 'my answer');
  const started = f.runtime.sessionAutomation('loop', '5m check');
  await f.when(() => f.model.requests.length === 2);
  assert.ok(started.kind === 'started');
  f.runtime.sessionAutomation('loop', 'stop ' + started.id);
  await f.when(() => !f.runtime.busy);
  assert.deepEqual(f.runtime.automationView().loops, []);
});
test('an interrupt pauses a goal in its turn, in a review and while it waits, until it is resumed', async (t) => {
  const f = fixture(t, [
    hangs,
    reply('an answer'),
    reply('work'),
    hangs,
    verdict('complete', 'done'),
  ]);
  f.type('long work');
  await f.when(() => f.model.requests.length === 1);
  await f.runtime.cancel({ keepQueue: true });
  assert.deepEqual(
    [f.goal()?.status, f.goal()?.pause?.by, f.goal()?.pause?.reason],
    ['paused', 'interrupt', 'you stopped it'],
  );
  // Another message does not resume it
  await f.runtime.harness.run('what did you do?');
  await rests(f.runtime);
  assert.equal(f.goal()?.status, 'paused');
  assert.equal(f.model.requests.length, 2);
  f.type('resume');
  // In the review, where no turn runs
  await f.when(() => f.model.requests.length === 4);
  assert.equal(f.runtime.automationView().goal?.doing, 'review');
  assert.equal(f.runtime.busy, false);
  assert.equal(f.runtime.interruptGoal(), true);
  assert.equal(f.goal()?.pause?.by, 'interrupt');
  assert.equal(f.runtime.interruptGoal(), false, 'there is none to pause');
  await rests(f.runtime);
  assert.equal(f.model.requests.length, 4);
  // The review that was cut short comes before more work
  f.type('resume');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.turns, 2);
});
test('the runtime names what paused a goal: the endpoint, a hook, a folder that is gone', async (t) => {
  const f = fixture(t, [
    () =>
      Promise.reject(
        Object.assign(new Error('403 insufficient balance'), { status: 403 }),
      ),
    reply('too late'),
  ]);
  f.type('work');
  await f.when(() => f.goal()?.status === 'paused');
  assert.equal(f.goal()?.pause?.by, 'error');
  assert.match(f.goal()!.pause!.reason, /insufficient balance/);
  await rests(f.runtime);
  assert.equal(f.model.requests.length, 1, 'nothing is tried again');
  assert.match(automationText(f.type('')), /insufficient balance/);
});
test('the model may resume, change or pause a goal only for a message of the person in this turn', (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const d = driver(t, {
    saved: saved({
      pause: { by: 'interrupt', reason: 'you stopped it', at: 100 },
    }),
  });
  const a = d.automation;
  // A turn that nobody's message started, and one that read a message from before the pause
  a.turnStarted({ source: 'notice' });
  assert.throws(() => a.resume('model'), /no message of the user/);
  assert.throws(() => a.edit('model', { objective: 'x' }), /no message/);
  a.turnEnded();
  a.turnStarted({ personAt: 90 });
  assert.throws(() => a.resume('model'), /paused after the last message/);
  a.turnEnded();
  // A message sent since
  now = 200;
  a.turnStarted({ personAt: 150 });
  a.resume('model');
  assert.equal(d.goal()?.status, 'active');
  assert.equal(d.goal()?.turns, 1, 'the rest of the turn is its work');
  assert.throws(() => a.resume('model'), /active already: go on with it/);
  assert.throws(
    () => a.edit('model', { objective: 'x' }),
    /call goal with pause, then edit, then resume/,
  );
  // Change it and go on: pause, edit and resume in one turn
  now = 300;
  a.pause('model');
  a.edit('model', { objective: 'the other text' });
  a.resume('model');
  assert.equal(d.goal()?.objective, 'the other text');
  assert.equal(d.goal()?.turns, 1, 'one turn counts once');
  assert.deepEqual(d.told, [
    'goal resumed by the model',
    'goal paused by the model',
    'goal changed by the model · the other text',
    'goal resumed by the model',
  ]);
  a.requestStarted();
  a.account(cost(5, 1));
  assert.equal(d.goal()?.tokens, 6);
  a.goalCommand('pause');
  assert.equal(d.stops(), 1, 'the turn it took over stops with it');
});
test('a turn in which the model paused the goal ends without a review or another turn', async (t) => {
  const d = driver(t);
  d.state.busy = true;
  d.automation.goalCommand('some work');
  d.automation.turnStarted({ source: 'goal' });
  d.automation.personRead(Date.now());
  d.automation.pause('model');
  assert.equal(d.stops(), 0, 'it may finish its answer');
  assert.equal(d.automation.turnLimit(), undefined);
  d.automation.turnEnded();
  d.state.busy = false;
  d.automation.wake();
  await dueTimers();
  assert.equal(d.goal()?.pause?.by, 'model');
  assert.equal(d.goal()?.owed, undefined);
  assert.equal(d.runs.length + d.model.requests.length, 0);
});
test('leaving a conversation pauses its goal, stops its turn and leaves the loops their clock', async (t) => {
  const f = fixture(t, [hangs, reply('checked')]);
  f.type('long work');
  await f.when(() => f.model.requests.length === 1);
  f.runtime.sessionAutomation('loop', '5m check');
  f.runtime.leaveAutomation('switch');
  await f.when(() => f.model.requests.length === 2 && !f.runtime.busy);
  assert.equal(f.asked()[1], 'check');
  assert.deepEqual(
    [f.goal()?.status, f.goal()?.pause?.by],
    ['paused', 'switched'],
  );
  assert.equal(f.runtime.automationView().loops.length, 1);
});
test('/new removes the goal and the loops of the conversation it leaves and stops their turn', async (t) => {
  const f = fixture(t, [hangs]);
  f.type('long work');
  f.runtime.sessionAutomation('loop', '5m check');
  await f.when(() => f.model.requests.length === 1);
  f.runtime.leaveAutomation('new');
  await f.when(() => !f.runtime.busy);
  assert.equal(f.goal(), undefined);
  assert.equal(f.runtime.hasSessionAutomation, false);
  // A turn of the person's own goes on
  const release = gate();
  const g = fixture(t, [
    async () => {
      await release.promise;
      return reply('my answer');
    },
  ]);
  const mine = g.runtime.harness.run('my question');
  await g.when(() => g.model.requests.length === 1);
  g.type('later');
  g.runtime.leaveAutomation('new');
  release.resolve();
  assert.equal((await mine).answer, 'my answer');
  assert.equal(g.goal(), undefined);
});
test('one runtime that opens another conversation pauses the goal it leaves, and /new removes it', async (t) => {
  const f = fixture(t, []);
  const store = f.runtime.store;
  const first = f.runtime.session.id;
  store.setGoal(first, saved({ status: 'active', pause: undefined }));
  // Saved as active, it is read as one whose Circle was killed, before anything is typed
  assert.equal(f.runtime.goal?.pause?.by, 'crashed');
  f.type('resume');
  const other = store.create(f.workspace, 'scripted').id;
  await f.runtime.switchSession(other);
  assert.equal(store.goal(first)?.pause?.by, 'switched');
  assert.equal(store.goal(other), undefined);
  store.setGoal(other, saved());
  await f.runtime.switchSession(first);
  await f.runtime.switchSession(other);
  assert.equal(f.runtime.goal?.objective, 'kept');
  await f.runtime.newSession();
  assert.equal(store.goal(other), undefined);
  assert.equal(store.goal(first)?.objective, 'kept', 'only the one it left');
  assert.equal(f.model.requests.length, 0);
});
test('retaking the session lease resumes the goal saved by its latest owner', async (t) => {
  const first = fixture(t, [
    reply('checked the replacement'),
    verdict('complete', 'verified'),
  ]);
  const id = first.runtime.session.id;
  first.type('original objective');
  first.type('pause');
  first.runtime.yieldLease();
  const second = fixture(t, [], first.home, first.workspace, id);
  second.type('replacement objective');
  await second.runtime.close();
  assert.equal(first.runtime.resumeLease(), true);
  first.type('resume');
  await first.when(() => first.runtime.store.goal(id)?.status === 'complete');
  assert.match(first.asked()[0]!, /replacement objective/);
  assert.equal(
    first.runtime.store.goal(id)?.objective,
    'replacement objective',
  );
});
test('a conversation that was closed or killed opens with its goal paused and without its loops', async (t) => {
  const first = fixture(t, []);
  first.type('verify it');
  first.runtime.sessionAutomation('loop', '5m check the build');
  const id = first.runtime.session.id;
  await first.runtime.close();
  const f = fixture(t, [], first.home, first.workspace, id);
  assert.equal(f.goal()?.status, 'paused');
  assert.equal(f.goal()?.pause?.by, 'closed');
  assert.deepEqual(f.runtime.automationView().loops, []);
  assert.equal(f.runtime.automationView().goal?.status, 'paused');
  // Killed: the record still says active
  f.runtime.store.setGoal(
    id,
    saved({ status: 'active', pause: undefined, owed: true }),
  );
  await f.runtime.close();
  const killed = fixture(
    t,
    [verdict('complete', 'it was done')],
    first.home,
    first.workspace,
    id,
  );
  assert.deepEqual(
    [killed.runtime.goal?.pause?.by, killed.runtime.goal?.pause?.reason],
    ['crashed', 'Circle ended unexpectedly'],
  );
  await rests(killed.runtime);
  assert.equal(killed.model.requests.length, 0);
  killed.type('resume');
  await killed.when(() => killed.goal()?.status === 'complete');
});
/** The turns that are a goal's own, with its budget if any: how each starts, and what the model says first. */
const GOALS_OWN: [
  string,
  () => {
    first: NonNullable<Replies>[number];
    start(f: ReturnType<typeof fixture>, budget?: number): Promise<void> | void;
  },
][] = [
  [
    'that read a message of the person',
    () => {
      const sent = gate();
      return {
        first: async () => {
          await sent.promise;
          return call('ls', { path: '.' });
        },
        async start(f, budget) {
          f.type(`${budget ? `--budget ${budget} ` : ''}long work`);
          await f.when(() => f.model.requests.length === 1);
          f.runtime.harness.queue('use tabs please');
          sent.resolve();
        },
      };
    },
  ],
  [
    'that the model resumed the goal in',
    () => ({
      first: call('goal', { action: 'resume' }),
      start(f, budget) {
        f.runtime.store.setGoal(f.runtime.session.id, saved({ budget }));
        f.runtime.harness.run('go on with the goal').catch(() => {});
      },
    }),
  ],
];
for (const [name, scene] of GOALS_OWN) {
  test(`a turn ${name}, which Circle was closed in, is not taken up again once the goal is cleared or left with /new`, async (t) => {
    for (const goes of ['clear', '/new']) {
      const { first, start } = scene();
      const f = fixture(t, [first, hangs]);
      const id = f.runtime.session.id;
      await start(f);
      await f.when(() => f.model.requests.length === 2);
      const atWork = f.goal()!;
      await f.runtime.close();
      // Killed in the turn: its end was not written
      const store = new CheckpointStore(f.home);
      store.setGoal(id, atWork);
      store.close();
      const again = fixture(t, [], f.home, f.workspace, id);
      again.runtime.store.repairInterrupted(id);
      if (goes === 'clear') again.type('clear');
      else assert.equal(again.runtime.leaveAutomation('new').length, 1);
      assert.equal(again.goal(), undefined);
      await again.runtime.close();
      const later = fixture(t, [], f.home, f.workspace, id);
      assert.equal(later.runtime.canContinueInterruptedTurn(), false, goes);
      await later.runtime.close();
    }
  });
  test(`a turn ${name} is not taken up again after Circle was closed or killed in it`, async (t) => {
    const { first, start } = scene();
    const f = fixture(t, [first, hangs]);
    const id = f.runtime.session.id;
    await start(f);
    await f.when(() => f.model.requests.length === 2);
    const atWork = f.goal()!;
    assert.equal(atWork.status, 'active');
    await f.runtime.close();
    for (const killed of [false, true]) {
      if (killed) {
        const store = new CheckpointStore(f.home);
        store.setGoal(id, atWork);
        store.close();
      }
      const again = fixture(t, [], f.home, f.workspace, id);
      assert.equal(
        again.runtime.goal?.pause?.by,
        killed ? 'crashed' : 'closed',
      );
      assert.equal(again.goal()?.status, 'paused', 'saved as such');
      assert.equal(again.runtime.canContinueInterruptedTurn(), false);
      await again.runtime.close();
    }
  });
  test(`a turn ${name} is not taken up again after its request failed, nor once the goal is cleared`, async (t) => {
    for (const status of [402, undefined]) {
      const failure = status
        ? Object.assign(Error('insufficient credits'), { status })
        : new TypeError('fetch failed');
      const { first, start } = scene();
      const f = fixture(t, [first, () => Promise.reject(failure)]);
      await start(f);
      await f.when(() => f.model.requests.length === 2 && !f.runtime.busy);
      const goesOn = () =>
        f.runtime.canResumePausedTurn() ||
        f.runtime.canContinueNetworkInterruptedTurn();
      assert.equal(f.goal()?.pause?.by, 'error');
      assert.equal(goesOn(), false);
      f.type('clear');
      assert.equal(goesOn(), false);
    }
  });
}
test("a turn of the person's own is taken up again beside a paused goal, and the model is told of the pause", async (t) => {
  const f = fixture(t, [hangs, hangs]);
  const id = f.runtime.session.id;
  const mine = f.runtime.harness.run('what is in here').catch(() => {});
  await f.when(() => f.model.requests.length === 1);
  f.type('long work');
  await f.runtime.close();
  await mine;
  const again = fixture(t, [reply('two files')], f.home, f.workspace, id);
  assert.equal(again.runtime.goal?.status, 'paused');
  assert.equal(again.runtime.canContinueInterruptedTurn(), true);
  await again.runtime.continueInterruptedTurn();
  assert.equal(again.model.requests[0]!.messages.at(-1)!.internal, 'goal-note');
  assert.equal(again.goal()?.status, 'paused');
});
test('a goal whose first request fails keeps its conversation and the message that waits, which goes first once it is resumed', async (t) => {
  const asked = gate();
  const f = fixture(t, [
    async () => {
      await asked.promise;
      throw Error('the endpoint is down');
    },
    reply('noted'),
    verdict('complete', 'done'),
  ]);
  cleanup(t, () => asked.resolve());
  f.type('ship it');
  await f.when(() => f.model.requests.length === 1);
  f.runtime.harness.queue('look at this next', 'followUp');
  asked.resolve();
  await f.when(() => f.goal()?.status === 'paused' && !f.runtime.busy);
  assert.deepEqual(
    f.runtime.store.list(f.workspace).map(({ id }) => id),
    [f.runtime.session.id],
  );
  assert.equal(f.runtime.harness.pendingMessageCount, 1);
  f.type('resume');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.asked()[1], 'look at this next');
  assert.equal(f.runtime.harness.pendingMessageCount, 0);
});
test('a loop that is due runs once the message that waited before it is taken back', async (t) => {
  const f = fixture(t, [
    () => Promise.reject(Error('the endpoint is down')),
    reply('checked'),
  ]);
  const { harness } = f.runtime;
  const turn = harness.run('hello').catch(() => {});
  harness.queue('and then this', 'followUp');
  await turn;
  f.runtime.sessionAutomation('loop', '5m check');
  await dueTimers();
  assert.equal(f.runtime.busy, false);
  assert.equal(f.model.requests.length, 1);
  assert.equal(harness.takeBack().length, 1);
  await f.when(() => f.model.requests.length === 2 && !f.runtime.busy);
  assert.equal(f.asked()[1], 'check');
});
test('a conversation that was left hears of its paused goal in the turn of a job that ends there', async (t) => {
  const f = fixture(t, [reply('read')]);
  f.runtime.store.setGoal(f.runtime.session.id, saved());
  job(f.runtime, 'the build')();
  await noticeWaits(f);
  f.runtime.leaveAutomation('switch');
  f.runtime.yieldLease();
  assert.equal(await f.runtime.runJobNotices(), 'read');
  assert.equal(f.model.requests[0]!.messages.at(-1)!.internal, 'goal-note');
  // And the conversation is free again for another Circle
  const other = fixture(t, [], f.home, f.workspace, f.runtime.session.id);
  assert.equal(other.runtime.goal?.objective, 'kept');
});

// -- tokens and budget --

test('what counts is the input that no cache gave, and the output', () => {
  assert.equal(goalTokens(cost(1_000, 50, 900)), 150);
  // An endpoint that counts its cache beside the input
  assert.equal(goalTokens(cost(100, 50, 900)), 150);
  assert.equal(
    goalTokens({ ...cost(100, 50, 900), cache_write_tokens: 30 }),
    180,
  );
});
test('a goal counts its turns, its reviews and the subagents that work for it, each once', async (t) => {
  const d = driver(t);
  d.state.busy = true;
  const a = d.automation;
  a.goalCommand('work');
  a.workerStarted('before');
  a.turnStarted({ source: 'goal' });
  a.account(cost(10));
  a.workerStarted('agent');
  a.workerStarted('nested', 'agent');
  a.workerStarted('stranger', 'unknown');
  a.account(cost(100), 'agent');
  a.turnEnded();
  // In the background, after the turn and beside one of the person's while the goal is paused
  a.goalCommand('pause');
  a.turnStarted({ personAt: Date.now() });
  a.account(cost(1_000), 'nested');
  a.account(cost(7));
  a.workerStarted('of the person');
  for (const other of ['before', 'stranger', 'of the person'])
    a.account(cost(50_000), other);
  a.turnEnded();
  assert.equal(d.goal()?.tokens, 1_110);
  // Those of a goal that is gone are not the next one's
  a.goalCommand('another');
  a.account(cost(9), 'agent');
  assert.equal(d.goal()?.tokens, 0);
});
test('a background subagent counts for the goal that started it', async (t) => {
  const release = gate();
  const f = fixture(t, [
    call('task', {
      description: 'look around',
      subagent_type: 'general-purpose',
      background: true,
    }),
    async (request) => {
      // The subagent and the rest of the turn ask in either order
      if (request.messages[0]!.content.includes('look around')) {
        await release.promise;
        return reply('a report', 500);
      }
      return reply('it runs in the background');
    },
    async (request) => {
      if (request.messages[0]!.content.includes('look around')) {
        await release.promise;
        return reply('a report', 500);
      }
      return reply('it runs in the background');
    },
    verdict('wait', 'the report is on its way'),
    reply('the report is read'),
    verdict('complete', 'reported'),
  ]);
  cleanup(t, () => release.resolve());
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('get a report');
  await f.when(() => f.goal()?.reviews.length === 1);
  await f.when(() => f.model.requests.length === 4);
  assert.equal(f.goal()?.tokens, 6 + 3);
  await dueTimers();
  assert.equal(f.runtime.busy, false);
  assert.equal(f.model.requests.length, 4, 'one review while it runs');
  assert.equal(f.runtime.automationView().goal?.doing, 'jobs');
  release.resolve();
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.goal()?.tokens, 6 + 3 + 501 + 3 + 3);
  assert.equal(f.goal()?.turns, 2, 'the turn of its notice is work too');
});
test('a compaction in the turn of a goal counts once', async (t) => {
  const f = fixture(t, [hangs]);
  const attempt = {
    id: 'summary-1',
    status: 'succeeded',
    usage: cost(1_000, 100, 600),
  };
  const compacted = () =>
    f.runtime.bus.emit('compaction', { payload: { attempt } });
  f.type('long work');
  await f.when(() => f.model.requests.length === 1);
  compacted();
  compacted();
  assert.equal(f.goal()?.tokens, 500);
  f.type('pause');
  await f.when(() => !f.runtime.busy);
});
test('what a stopped goal turn had written counts by an estimate', async (t) => {
  const f = fixture(t, [
    (request) => {
      request.token('half an answer');
      return hangs(request);
    },
  ]);
  f.type('long work');
  await f.when(() => f.model.requests.length === 1);
  f.type('pause');
  await f.when(() => !f.runtime.busy);
  assert.equal(f.goal()?.status, 'paused');
  assert.equal(f.goal()?.tokens, 4, 'its input is not known to be uncached');
});
test('a receipt that arrives after a pause, for a turn that goes on, counts against the budget', (t) => {
  const d = driver(t);
  d.state.busy = true;
  d.automation.goalCommand('--budget 5 check work');
  d.automation.turnStarted({ personAt: Date.now() });
  d.automation.goalCommand('pause');
  assert.equal(d.stops(), 0, 'the person started this turn');
  d.automation.account(cost(6, 1));
  assert.equal(d.goal()?.tokens, 7);
  assert.equal(d.goal()?.status, 'paused');
  assert.equal(d.goal()?.pause?.by, 'budget');
});
test('a spent budget closes every pending call, asks for one last word and pauses the goal', async (t) => {
  const write = (id: string, tokens: number) =>
    call('write_file', { file_path: id, content: 'must not run' }, tokens, id);
  const f = fixture(t, [
    write('first.txt', 5),
    // It asks for a call again instead: that one is not run either, and nothing follows
    write('second.txt', 1),
    reply('too much'),
  ]);
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('--budget 5 run the check');
  await f.when(() => !f.runtime.busy && f.goal()?.status === 'paused');
  await rests(f.runtime);
  assert.equal(f.goal()?.pause?.by, 'budget');
  assert.equal(f.model.requests.length, 2);
  assert.match(f.asked()[1]!, /Say what is done, what is left/);
  for (const id of ['first.txt', 'second.txt']) {
    const tool = f.runtime.harness.messages.find(
      (message) => message.tool_call_id === id,
    );
    assert.equal(tool?.content, 'not run: goal token budget reached');
    assert.equal(existsSync(join(f.workspace, id)), false);
  }
  assert.equal(f.goal()?.tokens, 8, 'the last request counts too');
  assert.throws(() => f.type('resume'), /out of budget/);
});
test('a budget spent by a review pauses after the verdict, with the last word, and goes on once it is raised', async (t) => {
  const f = fixture(t, [
    reply('evidence'),
    verdict('continue', 'more evidence needed'),
    reply('one check is done, one is left'),
    reply('the other check'),
    verdict('complete', 'both are done'),
  ]);
  f.type('--budget 6 verify it');
  await f.when(() => f.model.requests.length === 3 && !f.runtime.busy);
  await rests(f.runtime);
  assert.equal(f.goal()?.pause?.by, 'budget');
  assert.equal(f.goal()?.reviews.length, 1);
  assert.equal(f.goal()?.turns, 1);
  assert.match(f.asked()[2]!, /Say what is done, what is left/);
  f.type('edit --budget 100');
  assert.equal(f.goal()?.status, 'paused');
  f.type('resume');
  await f.when(() => f.goal()?.status === 'complete');
  assert.match(f.asked()[3]!, /Last review: more evidence needed/);
  assert.equal(f.goal()?.tokens, 15);
});
test('a review that spends the budget and finds the goal complete ends it', async (t) => {
  const f = fixture(t, [reply('evidence'), verdict('complete', 'shown')]);
  f.type('--budget 6 verify it');
  await f.when(() => f.goal()?.status === 'complete');
  await rests(f.runtime);
  assert.equal(f.model.requests.length, 2);
});
for (const [name, scene] of GOALS_OWN)
  test(`the budget ends a turn ${name}, after the last request`, async (t) => {
    const { first, start } = scene();
    const f = fixture(t, [
      first,
      call('write_file', { file_path: 'late.txt', content: 'x' }, 60),
      reply('one part is done'),
    ]);
    f.runtime.policy.setYolo(f.runtime.session.id, true);
    await start(f, 50);
    await f.when(() => f.goal()?.pause?.by === 'budget' && !f.runtime.busy);
    await rests(f.runtime);
    assert.match(f.asked().at(-1)!, /Say what is done, what is left/);
    assert.equal(existsSync(join(f.workspace, 'late.txt')), false);
  });
test('a message read once the budget is spent has the rest of the turn for itself', async (t) => {
  const last = gate();
  const f = fixture(t, [
    call('ls', { path: '.' }, 10),
    async () => {
      await last.promise;
      return reply('one part is done');
    },
    call('write_file', { file_path: 'mine.txt', content: 'x' }, 50),
    reply('written'),
  ]);
  cleanup(t, () => last.resolve());
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('--budget 5 long work');
  await f.when(() => f.model.requests.length === 2);
  f.runtime.harness.queue('write my file');
  last.resolve();
  await f.when(() => f.model.requests.length === 4 && !f.runtime.busy);
  assert.equal(existsSync(join(f.workspace, 'mine.txt')), true);
  assert.equal(f.goal()?.tokens, 11 + 3, 'and the goal does not pay for it');
});
test('a spent budget ends a subagent that works for the goal, after one last word', async (t) => {
  const isChild = (request: Pick<ModelRequest, 'messages'>) =>
    request.messages[0]!.content.includes('look around');
  const turn = (request: ModelRequest) => {
    if (/last request made for it/.test(request.messages.at(-1)!.content))
      return Promise.resolve(reply('half of it is read'));
    return Promise.resolve(
      isChild(request)
        ? call('ls', { path: '.' }, 60)
        : call('task', {
            description: 'look around',
            subagent_type: 'general-purpose',
          }),
    );
  };
  const f = fixture(t, Array(12).fill(turn));
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('--budget 100 read all of it');
  await f.when(() => f.goal()?.pause?.by === 'budget' && !f.runtime.busy);
  await rests(f.runtime);
  assert.equal(f.model.requests.filter(isChild).length, 3);
  assert.equal(f.model.requests.length, 5);
});
test('the report of a subagent whose last reply spends the budget reaches its caller as it is, and no hook sends it on', async (t) => {
  const home = scratch(t);
  writeFileSync(
    join(home, 'more.cjs'),
    `process.stdout.write(JSON.stringify({ decision: 'block', reason: 'go on' }));`,
  );
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      hooks: {
        SubagentStop: [
          {
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath}" "${join(home, 'more.cjs')}"`,
              },
            ],
          },
        ],
      },
    }),
  );
  const f = fixture(
    t,
    [
      call('task', {
        description: 'look around',
        subagent_type: 'general-purpose',
      }),
      reply('the bug is in line 12', 60),
      reply('one part is done'),
      reply('too much'),
    ],
    home,
  );
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('--budget 50 find the bug');
  await f.when(() => f.goal()?.pause?.by === 'budget' && !f.runtime.busy);
  await rests(f.runtime);
  assert.equal(
    f.runtime.harness.messages.find(({ name }) => name === 'task')?.content,
    'the bug is in line 12',
  );
  assert.equal(f.model.requests.length, 3);
  assert.match(f.asked()[2]!, /Say what is done, what is left/);
});
for (const [name, first, agents] of [
  [
    'hands its result back with the reply that spends the budget',
    call('structured_output', { count: 3 }, 60),
    [
      ['done', undefined],
      ['failed', 'not run: goal token budget reached'],
    ],
  ],
  [
    'has no result when the budget is spent',
    call('ls', { path: '.' }, 60),
    [
      [
        'failed',
        'the token budget of the goal was spent before the agent handed back a result',
      ],
      ['failed', 'not run: goal token budget reached'],
    ],
  ],
] as const)
  test(`an agent of a workflow that ${name} makes no further request, and no other agent starts`, async (t) => {
    const schema =
      "{ schema: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } } } }";
    const script = `export const meta = { name: 'counts', description: 'Count files', phases: [] }
const got = []
for (const n of ['one', 'two'])
  try { got.push(await agent('count the files ' + n, ${schema})) } catch (error) { got.push(String(error.message)) }
return got`;
    const asksAgent = ({ messages }: Pick<ModelRequest, 'messages'>) =>
      messages[0]!.content.includes('count the files');
    const f = fixture(
      t,
      Array(20).fill(async (request: ModelRequest) =>
        asksAgent(request)
          ? first
          : request.messages.some(({ name }) => name === 'workflow')
            ? reply('it runs')
            : call('workflow', { script }),
      ),
    );
    f.runtime.policy.setYolo(f.runtime.session.id, true);
    f.type('--budget 50 count them all');
    const { jobs, session } = f.runtime;
    await f.when(() => jobs.hasNotices(session.id, true) && !f.runtime.busy);
    assert.equal(f.goal()?.pause?.by, 'budget');
    assert.equal(f.model.requests.filter(asksAgent).length, 1);
    assert.deepEqual(
      f.runtime
        .workflowRunViews()[0]!
        .agents.map(({ state, error }) => [state, error]),
      agents,
    );
  });
test('a summary that spends the budget is followed by the last request, not by more work', async (t) => {
  const isSummary = ({
    messages,
    system,
  }: Pick<ModelRequest, 'messages' | 'system'>) =>
    /circle-compaction/.test(messages.at(-1)!.content) ||
    /^Summarize historical/.test(system);
  const f = fixture(
    t,
    Array(12).fill(async (request: ModelRequest) => {
      if (isSummary(request)) return reply(summaryOf('files were read'), 900);
      if (/last request made for it/.test(request.messages.at(-1)!.content))
        return reply('one part is done');
      const step = call('ls', { path: '.' });
      step.message.content = 'word '.repeat(4_000);
      return step;
    }),
  );
  (f.model as { contextWindow?: number }).contextWindow = 60_000;
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('--budget 800 long work');
  await f.when(() => f.goal()?.pause?.by === 'budget' && !f.runtime.busy);
  await rests(f.runtime);
  const at = f.model.requests.findIndex(isSummary);
  assert.ok(at > 0);
  assert.equal(f.model.requests.length, at + 2);
  assert.match(f.asked().at(-1)!, /Say what is done, what is left/);
});
test('what a turn does after the goal was paused in it is not charged to the goal', (t) => {
  for (const by of ['model', 'user'] as const) {
    const d = driver(t);
    const a = d.automation;
    d.state.busy = true;
    a.goalCommand('--budget 50 check work');
    a.turnStarted(
      by === 'model' ? { source: 'goal' } : { personAt: Date.now() },
    );
    a.requestStarted();
    if (by === 'model') a.personRead(Date.now());
    a.account(cost(10));
    a.pause(by);
    a.requestStarted();
    a.account(cost(100));
    assert.equal(d.goal()?.tokens, 10, by);
    assert.equal(d.goal()?.pause?.by, by);
  }
});
test('a goal that cannot be saved in its turn pauses, and the turn it started stops', async (t) => {
  const f = fixture(
    t,
    Array(8).fill(() => Promise.resolve(call('ls', { path: '.' }))),
  );
  const store = f.runtime.store,
    save = store.setGoal.bind(store);
  t.mock.method(store, 'setGoal', (id: string, value?: SessionGoal) => {
    if (value && value.tokens > 3) throw Error('database is locked');
    save(id, value);
  });
  f.type('long work');
  await f.when(() => f.runtime.goal?.status === 'paused' && !f.runtime.busy);
  await rests(f.runtime);
  assert.equal(f.runtime.goal?.pause?.reason, 'database is locked');
  assert.equal(f.model.requests.length, 2);
});
test('a turn of the person is never cut by the budget of the goal', async (t) => {
  const f = fixture(t, [
    call('write_file', { file_path: 'mine.txt', content: 'written' }, 50),
    reply('written'),
  ]);
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  const mine = f.runtime.harness.run('write my file');
  f.type('--budget 5 later work');
  // The goal is active when the turn starts, so the turn counts for it
  await mine;
  await f.when(() => !f.runtime.busy);
  assert.equal(existsSync(join(f.workspace, 'mine.txt')), true);
  assert.equal(f.goal()?.pause?.by, 'budget');
  await rests(f.runtime);
  assert.equal(f.model.requests.length, 2);
});

// -- background jobs --

test('a goal is reviewed when a turn ends beside a job that runs, and after each look at it, and waits in between', async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.jobs = ['J1 · tests'];
  d.automation.goalCommand('get the tests to pass');
  for (let i = 0; i < 4; i++) await tick(0);
  assert.equal(d.beside.length, 1);
  // The review is told what has no result yet, and that a start is none
  assert.match(d.beside[0]!, /still run:\n- J1\n.*\n- "wait": /s);
  assert.equal(
    d.runs.length,
    1,
    'then it waits, and does not work on beside it',
  );
  assert.equal(d.automation.view.goal?.doing, 'jobs');
  // Time that passes and a wake bring nothing new
  for (let wake = 0; wake < 5; wake++) d.automation.wake();
  await tick(29 * 60_000);
  assert.equal(d.beside.length, 1);
  d.state.does = () => d.automation.toolSucceeded();
  await tick(60_000);
  await tick(0);
  assert.equal(d.runs.length, 2, 'it has looked');
  // What it read can show that the goal is met, though the job runs on
  assert.equal(d.beside.length, 2);
  assert.equal(d.automation.view.goal?.doing, 'jobs');
  await tick(60 * 60_000);
  await tick(0);
  assert.equal(d.runs.length, 3, 'the looks go on as before');
  assert.equal(d.beside.length, 3);
});
test('a goal that a look at a job which never ends finds met ends, and one that is found to need the person pauses', async (t) => {
  const tick = clock(t);
  for (const [status, now] of [
    ['complete', 'complete'],
    ['blocked', 'paused'],
  ] as const) {
    const d = driver(t, {
      asksBeside: true,
      replies: [
        verdict('wait', 'the run is not through'),
        verdict(status, 'the log says so'),
      ],
    });
    d.state.jobs = ['J1 · soak'];
    d.automation.goalCommand('10,000 runs without an error');
    for (let i = 0; i < 3; i++) await tick(0);
    assert.equal(d.automation.view.goal?.doing, 'jobs');
    d.state.does = () => d.automation.toolSucceeded();
    await tick(30 * 60_000);
    await tick(0);
    assert.equal(d.goal()?.status, now);
  }
});
test('a goal that is met ends although a server that it started runs on, one that needs a job waits for it, and one that needs the person pauses', async (t) => {
  const tick = clock(t);
  const met = driver(t, {
    asksBeside: true,
    replies: [verdict('complete', 'the page works')],
  });
  met.state.jobs = ['J1 · dev server'];
  met.automation.goalCommand('mend the login page');
  await tick(0);
  await tick(0);
  assert.equal(met.goal()?.status, 'complete');
  assert.equal(met.goal()?.turns, 1);

  const needs = driver(t, {
    asksBeside: true,
    replies: [verdict('wait', 'the deploy has to end first')],
  });
  needs.state.jobs = ['J1 · deploy'];
  needs.automation.goalCommand('deploy it');
  await tick(0);
  await tick(0);
  assert.equal(needs.goal()?.status, 'active');
  assert.deepEqual(needs.automation.view.goal?.waits?.jobs, ['J1']);
  // Paused and resumed it waits on: no turn and no review for what did not change
  needs.automation.goalCommand('pause');
  needs.automation.goalCommand('resume');
  await tick(0);
  assert.deepEqual(needs.automation.view.goal?.waits?.jobs, ['J1']);
  assert.equal(needs.runs.length, 1);
  assert.equal(needs.model.requests.length, 1);

  // What only the person has is asked for at once, whatever runs
  const locked = driver(t, {
    asksBeside: true,
    replies: [verdict('blocked', 'the password is missing')],
  });
  locked.state.jobs = ['J1 · dev server'];
  locked.automation.goalCommand('mend the login page');
  await tick(0);
  await tick(0);
  assert.equal(locked.goal()?.pause?.by, 'blocked');
  assert.match(
    locked.model.requests[0]!.messages[0]!.content,
    /"wait": .*needs the result of a background job.*\n- "blocked": .*no result of a job that runs will change that/,
  );
});
test('a goal that waits for background jobs looks at them after 30 minutes, 1 hour and 2 hours, and every 2 hours from then on', async (t) => {
  const tick = clock(t);
  const d = driver(t, { replies: [verdict('complete', 'built')] });
  d.state.jobs = [
    'J1 · shell · running · npm run build · output /background_jobs/J1',
    'J2 · shell · running · npm run pack · output /background_jobs/J2',
  ];
  d.automation.goalCommand('build it @notes.md');
  await tick(0);
  await tick(0);
  assert.equal(d.runs.length, 1, 'a new goal starts beside a job');
  assert.equal(d.runs[0]!.mentions, 'build it @notes.md');
  /** What the screen has of the wait: the jobs, and the minutes to the next look. */
  const waits = () => {
    const { doing, waits } = d.automation.view.goal!;
    return [doing, waits?.jobs, (waits!.next! - Date.now()) / 60_000];
  };
  assert.deepEqual(waits(), ['jobs', ['J2', 'J1'], 30]);
  await tick(29 * 60_000);
  assert.equal(d.runs.length, 1);
  await tick(60_000);
  assert.equal(d.runs.length, 2);
  assert.match(d.runs[1]!.prompt!, /still run after 30 minutes:\n- J1 · shell/);
  assert.equal(d.runs[1]!.mentions, '');
  assert.deepEqual(waits(), ['jobs', ['J2', 'J1'], 60]);
  assert.match(
    automationText(d.automation.goalCommand('')),
    /\nwaits for J2 and 1 more · next look (\d\d-\d\d )?\d\d:\d\d\n/,
  );
  await tick(59 * 60_000);
  assert.equal(d.runs.length, 2);
  await tick(60_000);
  assert.match(d.runs[2]!.prompt!, /still run after 90 minutes/);
  for (let looks = 4; looks <= 9; looks++) {
    assert.deepEqual(waits(), ['jobs', ['J2', 'J1'], 120]);
    await tick(119 * 60_000);
    assert.equal(d.runs.length, looks - 1);
    await tick(60_000);
    assert.equal(d.runs.length, looks, 'it does not stop looking');
  }
  // The person writes: their turn ends with the jobs still running, and the wait starts anew
  d.automation.turnStarted({ personAt: Date.now() });
  assert.equal(d.automation.view.goal?.waits, undefined, 'not in a turn');
  d.automation.turnEnded();
  d.automation.wake();
  await tick(0);
  assert.deepEqual(waits(), ['jobs', ['J2', 'J1'], 30]);
  await tick(30 * 60_000);
  assert.equal(d.runs.length, 10);
  // Where nobody attends the run it does not look for ever
  d.automation.alone();
  await tick(0);
  await tick(60 * 60_000);
  await tick(0);
  await tick(120 * 60_000);
  assert.equal(d.runs.length, 12);
  await tick(0);
  await tick(24 * 60 * 60_000);
  assert.equal(d.runs.length, 12);
  assert.deepEqual(d.automation.view.goal?.waits, { jobs: ['J2', 'J1'] });
  assert.equal(d.model.requests.length, 0, 'no review yet');
  d.state.jobs = [];
  d.automation.jobEnded();
  await tick(0);
  await tick(0);
  assert.equal(d.goal()?.status, 'complete');
});
test('a job that ends while others run is read at once, where nothing else starts a turn for it, and the wait starts anew', async (t) => {
  const tick = clock(t);
  let notice = false;
  const d = driver(t, {
    noticeWaits: () => notice,
    replies: [verdict('complete', 'built')],
  });
  const waits = () => {
    const { jobs, next } = d.automation.view.goal!.waits!;
    return [jobs, next === undefined ? next : (next - Date.now()) / 60_000];
  };
  d.state.jobs = ['J1 · server', 'J2 · tests'];
  d.automation.goalCommand('build it');
  await tick(0);
  await tick(0);
  await tick(30 * 60_000);
  assert.deepEqual(waits(), [['J2', 'J1'], 60], 'it has looked once');
  d.state.jobs = ['J1 · server'];
  notice = true;
  d.automation.jobEnded();
  await tick(1_999);
  assert.equal(d.runs.length, 2, 'the conversation itself can read it first');
  await tick(1);
  assert.equal(d.runs.at(-1)!.source, 'notice');
  notice = false;
  d.automation.wake();
  await tick(0);
  assert.deepEqual(waits(), [['J1'], 30]);
  // Another job in the place of the one that a look stopped is another wait, with its own looks
  d.state.does = () => {
    d.state.jobs = ['J3 · server again'];
    d.automation.toolSucceeded();
  };
  await tick(30 * 60_000);
  assert.match(d.runs.at(-1)!.prompt!, /still run after 30 minutes/);
  d.state.does = undefined;
  await tick(0);
  assert.deepEqual(waits(), [['J3'], 30]);
  // Where nobody attends the run each wait has three looks, and not the goal
  d.automation.alone();
  for (const minutes of [30, 60, 120]) {
    await tick(minutes * 60_000);
    await tick(0);
  }
  assert.deepEqual(waits(), [['J3'], undefined]);
  // A job that ended has its notice, whose turn can start another one
  d.state.jobs = [];
  notice = true;
  d.state.does = () => {
    notice = false;
    d.state.jobs = ['J4 · deploy'];
  };
  d.automation.jobEnded();
  await tick(2_000);
  await tick(0);
  assert.deepEqual(waits(), [['J4'], 30]);
});
test('a goal in its review waits for nothing, also beside a job', async (t) => {
  const tick = clock(t);
  const held = gate();
  const d = driver(t, {
    asksBeside: true,
    replies: [() => held.promise.then(() => verdict('complete', 'built'))],
  });
  d.state.jobs = ['J1 · build'];
  d.automation.goalCommand('build it');
  await tick(0);
  await tick(0);
  assert.equal(d.automation.view.goal?.doing, 'review');
  assert.equal(d.automation.view.goal?.waits, undefined);
  held.resolve();
  await tick(0);
  assert.equal(d.goal()?.status, 'complete');
});
test('after a review that could not be read a resumed goal is not told what an earlier one said', async (t) => {
  const f = fixture(t, [
    reply('one'),
    verdict('continue', 'old reason'),
    reply('two'),
    reply('not JSON'),
    reply('still not JSON'),
    hangs,
    reply('three'),
    verdict('complete', 'seen'),
  ]);
  f.type('check evidence');
  await f.when(() => f.model.requests.length === 6);
  f.type('pause');
  f.type('resume');
  await f.when(() => f.goal()?.status === 'complete');
  assert.match(f.asked()[2]!, /Last review: old reason/);
  for (const at of [5, 6]) {
    assert.match(f.asked()[at]!, /^Work toward this goal: check evidence/);
    assert.doesNotMatch(f.asked()[at]!, /Last review/);
  }
});
test('a goal without a message keeps its conversation: the list has it and a start does not remove it', (t) => {
  const store = new CheckpointStore();
  cleanup(t, () => store.close());
  const workspace = scratch(t);
  const [kept, empty] = [
    store.create(workspace, 'scripted').id,
    store.create(workspace, 'scripted').id,
  ];
  store.setGoal(kept, saved());
  assert.deepEqual(
    store.list(workspace).map(({ id }) => id),
    [kept],
  );
  store.purgeEmptySessions();
  assert.ok(store.get(kept));
  assert.equal(store.get(empty), undefined);
});
/** What the model was told of the goal, as the last request has it. */
const goalNotes = ({ model }: ReturnType<typeof fixture>) =>
  model.requests
    .at(-1)!
    .messages.filter(({ internal }) => internal === 'goal-note')
    .map(({ content }) => content);
test('a goal that is resumed is active again for the turn of a job that ends and for the review, whatever was said while it was paused', async (t) => {
  const ends: (() => void)[] = [];
  const f: ReturnType<typeof fixture> = fixture(t, [
    () => {
      ends.push(job(f.runtime, 'device A'));
      return Promise.resolve(reply('it runs'));
    },
    verdict('wait', 'device A runs'),
    reply('half way'),
    reply('the next part'),
    verdict('complete', 'both parts ran'),
  ]);
  f.type('run both parts');
  await f.when(() => f.runtime.automationView().goal?.doing === 'jobs');
  f.runtime.interruptGoal();
  await f.runtime.harness.run('how far are we?');
  assert.match(goalNotes(f).at(-1)!, /it is paused: the user stopped it/);
  f.type('resume');
  ends[0]!();
  await f.when(() => f.goal()?.status === 'complete');
  const notice = f.model.requests[3]!.messages;
  assert.ok(notice.some(({ internal }) => internal === 'job_notice'));
  const said = notice.filter(({ internal }) => internal === 'goal-note');
  assert.match(
    said.at(-1)!.content,
    /it is active again: that it is paused or over no longer holds.*\n<goal>\nrun both parts\n<\/goal>/,
  );
  assert.match(
    f.asked()[4]!,
    /The goal is active: where the conversation says/,
  );
});
test('once a goal is cleared or has ended the turn of a job is told so, once, and a conversation that never had one hears nothing', async (t) => {
  for (const [ends, words] of [
    ['clear', /is no longer set: the user cleared it/],
    ['limit', /has ended: the limit written in it is reached/],
  ] as const) {
    const jobs: (() => void)[] = [];
    const f: ReturnType<typeof fixture> = fixture(t, [
      () => {
        jobs.push(job(f.runtime, 'part 1'));
        return Promise.resolve(reply('part 1 runs'));
      },
      ends === 'limit' ? verdict('limit', 'one turn') : verdict('wait', 'runs'),
      reply('part 1 is done'),
      reply('yes'),
    ]);
    f.type('run the parts one after another');
    await f.when(() =>
      ends === 'limit'
        ? f.goal()?.status === 'complete'
        : f.runtime.automationView().goal?.doing === 'jobs',
    );
    if (ends === 'clear') f.type('clear');
    jobs[0]!();
    await noticeWaits(f);
    await f.runtime.runJobNotices();
    assert.equal(goalNotes(f).length, 1);
    assert.match(goalNotes(f)[0]!, words);
    assert.match(goalNotes(f)[0]!, /start nothing more for it/);
    await f.runtime.harness.run('are you done?');
    assert.equal(goalNotes(f).length, 1, 'it still holds');
  }
  const f = fixture(t, [reply('hello'), reply('again')]);
  const read = t.mock.method(f.runtime.store, 'projectedMessages');
  await f.runtime.harness.run('hi');
  const before = read.mock.callCount();
  await f.runtime.harness.run('hi');
  assert.deepEqual(goalNotes(f), []);
  assert.ok(
    read.mock.callCount() <= before * 2,
    'and is not read for it again',
  );
});
test('a request of the goal that the network breaks is made again, with the error of the harness itself', async (t) => {
  const f = fixture(t, [
    () => Promise.reject(outage()),
    reply('done'),
    verdict('complete', 'done'),
  ]);
  f.type('work');
  await f.when(() => f.runtime.automationView().goal?.doing === 'retry');
  assert.equal(f.goal()?.status, 'active');
  assert.match(
    f.runtime.automationView().goal!.waits!.trouble!,
    /^Connection error\./,
  );
  f.type('pause');
  f.type('resume');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.model.requests.length, 3);
});
test('a review is read also when its text is not quite JSON', async (t) => {
  const tick = clock(t);
  for (const [text, reason] of [
    [
      '{"status": "continue", "reason": "还缺"HTTP/2"的结果"}',
      '还缺"HTTP/2"的结果',
    ],
    ['{"status":"continue","reason":"two\nlines"}', 'two\nlines'],
    ['The set {a, b} is done.\n{"status":"Continue","reason":"c"}', 'c'],
    [
      '{"status":"blocked","reason":"x"}\n{"status":"continue","reason":"y"}',
      'y',
    ],
    [
      '{"reason":"the "wide" case","status":"continue","limit":{"turns":9}}',
      'the "wide" case',
    ],
  ] as const) {
    const d = driver(t, { replies: [reply(text)] });
    d.automation.goalCommand('work');
    await tick(0);
    await tick(0);
    assert.deepEqual(
      d.goal()?.reviews.map((one) => [one.verdict, one.reason]),
      [['continue', reason]],
      text,
    );
    d.automation.disarm();
  }
  // Words about a verdict are none
  const d = driver(t, {
    replies: [reply('It is complete.'), reply('{"status":3}')],
  });
  d.automation.goalCommand('work');
  await tick(0);
  await tick(0);
  assert.equal(d.goal()?.unread, 1);
});
const outage = () =>
  Object.assign(new Error('Connection error.'), { code: 'ECONNRESET' });
const refused = (status: number, message: string) =>
  Object.assign(new Error(message), { status });
test('a goal whose requests fail for what passes by itself tries again after 1, 2, 5, 10 and 30 minutes and every 30 from then on, and says so', async (t) => {
  const tick = clock(t);
  const d = driver(t, { replies: [verdict('continue', 'more')] });
  d.state.fails = new RetriesExhausted(outage(), 10);
  d.automation.goalCommand('run the tests all night');
  await tick(0);
  const start = Date.now();
  for (const [index, minutes] of [1, 2, 5, 10, 30, 30].entries()) {
    const { goal } = d.automation.view;
    assert.equal(goal?.status, 'active');
    assert.equal(goal?.doing, 'retry');
    assert.deepEqual(goal?.waits, {
      jobs: [],
      trouble: 'Connection error. (gave up after 10 retries)',
      next: Date.now() + minutes * 60_000,
    });
    await tick(minutes * 60_000 - 1);
    assert.equal(d.runs.length, index + 1, `${minutes} minutes`);
    await tick(1);
    assert.equal(d.runs.length, index + 2);
  }
  assert.ok(Date.now() - start === 78 * 60_000);
  assert.match(
    d.told[0]!,
    /^goal active · run the tests all night\n.*\nConnection error\. \(gave up after 10 retries\) · tries again [\d-]*\s?\d\d:\d\d$/,
  );
  // One that gets through ends the count: the next outage starts again with a minute
  d.state.fails = undefined;
  await tick(30 * 60_000);
  assert.equal(d.goal()?.reviews.length, 0);
  d.state.fails = outage();
  await tick(0);
  assert.equal(d.goal()?.reviews.length, 1);
  await tick(0);
  assert.equal(
    d.automation.view.goal?.waits?.next,
    Date.now() + 60_000,
    'the turn after the review',
  );
});
test('an empty answer, one that broke off, a busy endpoint and a limit that lifts are waited out; a key, a spent plan and a refused request pause', async (t) => {
  const tick = clock(t);
  const lifts = Date.now() + 5 * 60 * 60_000;
  const passing: [Error, number][] = [
    [new ModelCompletionFailure('empty_response'), 60_000],
    [new ModelCompletionFailure('missing_finish'), 60_000],
    [new ModelCompletionFailure('output_limit'), 60_000],
    [refused(503, 'overloaded'), 60_000],
    [refused(429, 'too many requests, try again in 15 minutes'), 900_000],
    [new PlanLimitReached('usage limit reached', undefined, lifts), 0],
  ];
  for (const [error, after] of passing) {
    const d = driver(t);
    d.state.fails = error;
    d.automation.goalCommand('work');
    await tick(0);
    assert.equal(
      d.automation.view.goal?.waits?.next,
      after ? Date.now() + after : lifts,
      error.message,
    );
    d.automation.disarm();
  }
  for (const error of [
    refused(401, 'invalid api key'),
    refused(402, 'payment required'),
    refused(400, 'unknown parameter'),
    new PlanLimitReached('usage limit reached', undefined),
    new ModelCompletionFailure('filtered'),
    new Error('the folder is gone'),
  ]) {
    const d = driver(t);
    d.state.fails = error;
    d.automation.goalCommand('work');
    await tick(0);
    assert.equal(d.goal()?.pause?.by, 'error', error.message);
    assert.equal(d.goal()?.pause?.reason, error.message);
  }
});
test('a review that fails for what passes by itself is asked for again, and stays owed; print mode gives up after five tries', async (t) => {
  const tick = clock(t);
  const d = driver(t, {
    replies: [
      () => Promise.reject(outage()),
      verdict('complete', 'all is done'),
    ],
  });
  d.automation.goalCommand('work');
  await tick(0);
  await tick(0);
  assert.equal(d.automation.view.goal?.waits?.trouble, 'Connection error.');
  assert.equal(d.goal()?.owed, true);
  await tick(60_000);
  assert.equal(d.goal()?.status, 'complete');
  assert.equal(d.runs.length, 1, 'no turn in between');

  const alone = driver(t);
  alone.automation.alone();
  alone.state.fails = outage();
  alone.automation.goalCommand('work');
  for (const minutes of [0, 1, 2, 5, 10, 30]) await tick(minutes * 60_000);
  assert.equal(alone.goal()?.pause?.by, 'error');
  assert.equal(alone.runs.length, 6);
});
test('while a request of the goal is waited out a message of the person goes at once, and esc pauses it', async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.fails = outage();
  d.automation.goalCommand('work');
  await tick(0);
  assert.equal(d.automation.interrupt(), true);
  assert.equal(d.goal()?.pause?.by, 'interrupt');
  assert.equal(d.automation.view.goal?.waits, undefined);
  await tick(60 * 60_000);
  assert.equal(d.runs.length, 1);
  // Resumed it goes on at once, and does not wait for the time from before
  d.state.fails = undefined;
  d.automation.goalCommand('resume');
  await tick(0);
  assert.equal(d.runs.length, 2);
});
test('beside a job that only serves the work goes on while the reviews ask for more, and waits once its turns do nothing', async (t) => {
  const tick = clock(t);
  const d = driver(t, {
    asksBeside: true,
    replies: Array.from({ length: 60 }, () =>
      verdict('continue', 'two pages are missing'),
    ),
  });
  d.state.jobs = ['J1 · npm run dev'];
  d.state.does = () => d.automation.toolSucceeded();
  d.automation.goalCommand('build the pages');
  for (let step = 0; step < 24; step++) await tick(0);
  assert.equal(d.runs.length, 12, 'a turn and a review by turns');
  assert.ok(d.runs.every(({ prompt }) => prompt!.startsWith('Work toward')));
  // Three turns without a tool call: more of them bring nothing before the job ends
  d.state.does = undefined;
  for (let step = 0; step < 12; step++) await tick(0);
  assert.equal(d.runs.length, 15);
  assert.equal(d.automation.view.goal?.doing, 'jobs');
  assert.equal(d.goal()?.status, 'active');
  // No review said that it has to wait: one follows the look, and work goes on from there
  d.state.does = () => d.automation.toolSucceeded();
  await tick(30 * 60_000);
  assert.match(d.runs.at(-1)!.prompt!, /go on with what does not need/);
  d.state.does = undefined;
  await tick(0);
  await tick(0);
  assert.match(d.runs.at(-1)!.prompt!, /^Work toward/);
  for (let step = 0; step < 12; step++) await tick(0);
  // While nothing changes it looks less and less often, as at a job that a review waits for
  const away = () =>
    (d.automation.view.goal!.waits!.next! - Date.now()) / 60_000;
  assert.equal(away(), 60);
  await tick(60 * 60_000);
  for (let step = 0; step < 12; step++) await tick(0);
  assert.equal(away(), 120);
  // Something was done: it starts anew
  await tick(120 * 60_000);
  await tick(0);
  d.state.does = () => d.automation.toolSucceeded();
  await tick(0);
  d.state.does = undefined;
  for (let step = 0; step < 12; step++) await tick(0);
  assert.equal(away(), 30);
});
test('a turn of the person that fails for what passes by itself is answered at the time that is shown, also while the goal waits for a job', async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.jobs = ['J1 · segment 1'];
  d.automation.goalCommand('run the segments');
  for (let i = 0; i < 3; i++) await tick(0);
  assert.equal(d.automation.view.goal?.doing, 'jobs');
  const turns = d.goal()!.turns;
  d.automation.turnStarted({ source: undefined, personAt: 1 });
  const error = new RetriesExhausted(outage(), 10);
  d.automation.turnFailed({
    interrupted: false,
    message: error.message,
    error,
  });
  assert.equal(d.automation.view.goal?.doing, 'retry');
  assert.equal(d.goal()?.turns, turns, 'nothing was answered in it');
  await tick(60_000);
  assert.equal(d.runs.length, 2);
  assert.match(d.runs.at(-1)!.prompt!, /^Work toward/);
});
test('while nothing answers, the tries of a goal count no turn, repeat neither its text nor the line that says so', async (t) => {
  const tick = clock(t);
  const context: Message[] = [];
  const d = driver(t, { context: () => context });
  d.automation.goalCommand('run 20 segments, 6 turns at most');
  d.state.fails = new RetriesExhausted(outage(), 10);
  d.state.does = () => {
    const { prompt } = d.runs.at(-1)!;
    if (prompt)
      context.push({
        id: crypto.randomUUID(),
        role: 'user',
        internal: 'goal',
        content: prompt,
      });
  };
  await tick(0);
  for (const minutes of [1, 2, 5, 10, 30, 30]) await tick(minutes * 60_000);
  assert.equal(d.runs.length, 7);
  assert.equal(d.goal()?.turns, 0);
  assert.equal(context.length, 1, 'the text of the goal is there once');
  assert.deepEqual(d.runs.at(-1), { source: 'goal' });
  assert.equal(d.told.filter((line) => /tries again/.test(line)).length, 1);
  // One that broke off after it had done something is a turn
  d.state.does = () => d.automation.answered();
  await tick(30 * 60_000);
  assert.equal(d.goal()?.turns, 1);
  // Another reason is said
  d.state.fails = new RetriesExhausted(refused(503, 'overloaded'), 10);
  await tick(30 * 60_000);
  assert.equal(d.told.filter((line) => /tries again/.test(line)).length, 2);
});
test('what the person said while the goal was paused is reviewed before a resumed goal waits again', async (t) => {
  const tick = clock(t);
  const d = driver(t, {
    asksBeside: true,
    replies: [
      verdict('wait', 'device A is not through'),
      verdict('continue', 'device B is free now'),
    ],
  });
  d.state.jobs = ['J1 · device A'];
  d.automation.goalCommand('both devices');
  for (let i = 0; i < 3; i++) await tick(0);
  d.automation.interrupt();
  d.automation.turnStarted({ source: undefined, personAt: Date.now() });
  d.automation.turnEnded();
  d.automation.goalCommand('resume');
  await tick(0);
  assert.equal(d.model.requests.length, 2);
  await tick(0);
  assert.equal(d.runs.length, 2);
  assert.match(d.runs.at(-1)!.prompt!, /device B is free now/);
});
test('a goal that goes on after a crash tells the model that no job of before is followed, and the review that none runs', async (t) => {
  const tick = clock(t);
  const crashed = { by: 'crashed' as const, reason: '', at: 1 };
  for (const go of ['restart', 'resume', 'model']) {
    const d = driver(t, {
      saved: saved({ pause: crashed }),
      replies: [verdict('continue', 'segment 2 is left')],
    });
    let said = '';
    if (go === 'restart') assert.ok(d.automation.goOn());
    else if (go === 'resume') d.automation.goalCommand('resume');
    else {
      d.automation.turnStarted({ source: undefined, personAt: Date.now() });
      said = d.automation.modelAction({ action: 'resume' });
      d.automation.turnEnded();
    }
    await tick(0);
    await tick(0);
    await tick(0);
    const prompts = d.runs.map(({ prompt }) => prompt ?? '');
    const gone = /No background job from before is followed any more/;
    assert.match(said || prompts[0]!, gone, go);
    assert.equal([said, ...prompts].filter((one) => gone.test(one)).length, 1);
    assert.match(
      d.model.requests[0]!.messages[0]!.content,
      /No background job of this conversation runs now/,
    );
    d.automation.disarm();
  }
});
test('the end of a turn of the person is announced as ever, and that of the goal is not', (t) => {
  const d = driver(t);
  d.automation.goalCommand('work');
  d.automation.turnStarted({ source: undefined, personAt: 1 });
  d.automation.turnEnded();
  assert.equal(d.automation.tellsEnd, false);
  d.automation.turnStarted({ source: 'notice' });
  d.automation.turnEnded();
  assert.equal(d.automation.tellsEnd, true);
  // A failure that pauses the goal is told as that alone
  d.automation.turnStarted({ source: undefined, personAt: 2 });
  const error = refused(401, 'invalid key');
  d.automation.turnFailed({ interrupted: false, message: 'no', error });
  assert.equal(d.goal()?.status, 'paused');
  assert.equal(d.automation.tellsEnd, true);
});
test('the time that a goal has worked is saved while it waits, so that a crash loses little of it', async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.jobs = ['J1 · segment 1'];
  d.automation.goalCommand('run the segments');
  for (let i = 0; i < 3; i++) await tick(0);
  for (let i = 0; i < 4; i++) await tick(5 * 60_000);
  assert.ok(d.goal()!.ms >= 20 * 60_000, `${d.goal()!.ms}`);
});
test('a job that ends while the goal is reviewed starts its turn after the verdict', async (t) => {
  const asked = gate();
  const f = fixture(t, [
    reply('started'),
    async () => {
      await asked.promise;
      return verdict('continue', 'one is left');
    },
    reply('read'),
    verdict('complete', 'done'),
  ]);
  cleanup(t, () => asked.resolve());
  const end = job(f.runtime, 'tests');
  const wake = new JobWake({
    hasNotice: () => f.runtime.jobs.hasNotices(f.runtime.session.id, true),
    occupied: () => f.runtime.busy || f.runtime.reviewsGoal,
    closed: () => false,
    start: (owed) => f.runtime.runJobNotices(owed),
  });
  f.type('6 turns at most');
  await f.when(() => f.model.requests.length === 2);
  assert.equal(f.runtime.reviewsGoal, true);
  end();
  await noticeWaits(f);
  wake.jobEnded();
  await new Promise((done) => setTimeout(done, 1_200));
  assert.equal(f.model.requests.length, 2, 'the review goes on');
  asked.resolve();
  await f.when(() => f.goal()?.status === 'complete');
  assert.deepEqual(
    f.goal()?.reviews.map(({ verdict }) => verdict),
    ['continue', 'complete'],
  );
});
test('a turn that was cut beside other jobs is gone on with once the goal is resumed, before a review and before a wait', async (t) => {
  const tick = clock(t);
  let notice = false;
  const d = driver(t, { noticeWaits: () => notice });
  d.state.jobs = ['J1 · device A', 'J2 · device B'];
  d.automation.goalCommand('both devices');
  await tick(0);
  await tick(0);
  assert.equal(d.automation.view.goal?.doing, 'jobs');
  // A ends, and esc comes in the turn that reads it
  d.state.jobs = ['J2 · device B'];
  notice = true;
  d.automation.jobEnded();
  notice = false;
  d.automation.turnStarted({ source: 'notice' });
  d.automation.interrupt();
  d.automation.turnFailed({ interrupted: true, message: 'stopped' });
  assert.equal(d.goal()?.pause?.by, 'interrupt');
  d.automation.goalCommand('resume');
  await tick(0);
  assert.match(d.runs.at(-1)!.prompt!, /^Work toward/);
  assert.equal(d.runs.length, 2);
  assert.equal(d.beside.length, 1);
});
test('a limit that the goal itself sets is looked at when it is reached, also while a job runs', async (t) => {
  const tick = clock(t);
  const limited = (status: string, limit: object) =>
    reply(JSON.stringify({ status, reason: 'the job runs', limit }));
  const d = driver(t, {
    asksBeside: true,
    replies: [
      limited('wait', { turns: null, minutes: 45 }),
      limited('limit', { turns: null, minutes: 45 }),
    ],
  });
  d.state.jobs = ['J1 · compile'];
  d.automation.goalCommand('compile, for 45 minutes at most');
  await tick(0);
  await tick(0);
  await tick(30 * 60_000);
  assert.equal(d.runs.length, 2, 'the look');
  assert.equal(d.model.requests.length, 1);
  await tick(15 * 60_000);
  assert.equal(d.goal()?.status, 'complete');
  assert.equal(d.model.requests.length, 2);

  // Looks are turns: the last one that the text allows is followed by a review, which is asked once
  const turns = driver(t, {
    asksBeside: true,
    replies: [
      limited('wait', { turns: 2 }),
      limited('wait', { turns: 2 }),
      limited('complete', { turns: 2 }),
    ],
  });
  turns.state.jobs = ['J1 · compile'];
  turns.automation.goalCommand('compile, two turns at most');
  await tick(0);
  await tick(0);
  await tick(30 * 60_000);
  await tick(0);
  await tick(0);
  assert.equal(turns.runs.length, 2);
  assert.equal(
    turns.model.requests.length,
    2,
    'one more, and not one after another',
  );
});
test('a job that ended in the run of a loop is gone on with, and a loop that is always due leaves the goal its turns', async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.jobs = ['J1 · device A', 'J2 · device B'];
  d.automation.goalCommand('both devices');
  await tick(0);
  await tick(0);
  // The run of the loop reads the notice of A
  d.state.does = () => (d.state.jobs = ['J2 · device B']);
  d.automation.loopCommand('5m look');
  await tick(0);
  await tick(0);
  assert.deepEqual(
    d.runs.map(({ source }) => source),
    ['goal', 'loop', 'goal'],
  );
  assert.match(d.runs.at(-1)!.prompt!, /^Work toward/);

  const slow = driver(t, {
    replies: Array.from({ length: 20 }, () => verdict('continue', 'more')),
  });
  slow.state.does = () => {
    slow.automation.toolSucceeded();
    if (slow.runs.at(-1)!.source === 'loop')
      t.mock.timers.setTime(Date.now() + 6 * 60_000);
  };
  slow.automation.goalCommand('work');
  slow.automation.loopCommand('5m look');
  for (let step = 0; step < 12; step++) await tick(0);
  const by = slow.runs.map(({ source }) => source);
  assert.ok(by.filter((one) => one === 'goal').length >= 3, by.join(' '));
  assert.ok(by.filter((one) => one === 'loop').length >= 3, by.join(' '));
});
test('CIRCLE_GOAL_CHECKIN_MINUTES sets the first look at background jobs, and 0 leaves it out', async (t) => {
  const before = process.env.CIRCLE_GOAL_CHECKIN_MINUTES;
  cleanup(t, () => {
    if (before === undefined) delete process.env.CIRCLE_GOAL_CHECKIN_MINUTES;
    else process.env.CIRCLE_GOAL_CHECKIN_MINUTES = before;
  });
  const tick = clock(t);
  for (const [minutes, runs] of [
    ['5', 2],
    ['0', 1],
  ] as const) {
    process.env.CIRCLE_GOAL_CHECKIN_MINUTES = minutes;
    const d = driver(t);
    d.state.jobs = ['J1'];
    d.automation.goalCommand('wait for it');
    await tick(0);
    await tick(0);
    await tick(5 * 60_000);
    assert.equal(d.runs.length, runs, minutes);
    d.automation.disarm();
  }
});
test("a loop keeps its clock while the goal waits, and its runs are not the goal's work", async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.jobs = ['J1'];
  d.automation.goalCommand('wait for it');
  await tick(0);
  await tick(0);
  d.automation.loopCommand('5m look');
  await tick(0);
  await tick(5 * 60_000);
  assert.deepEqual(
    d.runs.map((run) => run.source),
    ['goal', 'loop', 'loop'],
  );
  assert.equal(d.goal()?.turns, 1);
});
test('a goal that is not met waits for a background command and the turn of its notice, and is reviewed after it', async (t) => {
  const f = fixture(t, [
    call('execute', {
      command: `"${process.execPath}" -e "setTimeout(() => console.log('built'), 400)"`,
      background: true,
    }),
    reply('it is building'),
    verdict('wait', 'the build runs'),
    reply('the build is done'),
    verdict('complete', 'built'),
  ]);
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('build it');
  await f.when(() => f.goal()?.status === 'complete');
  assert.equal(f.model.requests.length, 5);
  assert.match(f.asked()[2]!, /still run:\n- j1 /);
  assert.doesNotMatch(f.asked()[4]!, /still run:/);
  const notice = f.model.requests[3]!.messages.at(-1)!;
  assert.equal(notice.internal, 'job_notice');
  assert.match(notice.content, /built/);
});
test("/goal pause stops the turn of a job's notice, and whoever started it is told of no failure", async (t) => {
  const f = fixture(t, [
    call('execute', {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 200)"`,
      background: true,
    }),
    reply('it runs'),
    verdict('wait', 'it runs'),
    hangs,
  ]);
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.type('run it');
  await f.when(() => f.goal()?.reviews.length === 1);
  await noticeWaits(f);
  const notice = f.runtime.runJobNotices();
  await f.when(() => f.model.requests.length === 4);
  assert.equal(f.goal()?.turns, 2);
  f.type('pause');
  assert.equal(await notice, undefined);
  assert.equal(f.goal()?.pause?.by, 'user');
});
test('the turn of a notice that cannot start is a failure, also after a turn that was stopped with its goal', async (t) => {
  const f = fixture(t, [hangs]);
  f.type('long work');
  await f.when(() => f.model.requests.length === 1);
  f.type('pause');
  await f.when(() => !f.runtime.busy);
  t.mock.method(f.runtime.harness, 'run', () =>
    Promise.reject(Error('saved connection changed')),
  );
  await assert.rejects(f.runtime.runJobNotices(true), /connection changed/);
});
test('/goal pause while a job runs stops waiting; the goal starts nothing when it has ended', async (t) => {
  const tick = clock(t);
  const d = driver(t);
  d.state.jobs = ['J1'];
  d.automation.goalCommand('wait for it');
  await tick(0);
  d.automation.goalCommand('pause');
  await tick(60 * 60_000);
  d.state.jobs = [];
  d.automation.jobEnded();
  await tick(60 * 60_000);
  assert.equal(d.runs.length + d.model.requests.length, 1);
  assert.equal(d.goal()?.owed, true);
});

// -- hooks --

for (const event of ['Stop', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit'])
  test(`continue: false from a ${event} hook pauses the goal with its reason, and ends one run of a loop`, async (t) => {
    const home = scratch(t);
    const script = join(home, 'stop.cjs');
    writeFileSync(
      script,
      `process.stdout.write(JSON.stringify({ continue: false, stopReason: 'the gate is closed' }));`,
    );
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({
        hooks: {
          [event]: [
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
    // What one turn asks the model before the hook ends it
    const turn = () =>
      event === 'UserPromptSubmit'
        ? []
        : [
            call('ls', { path: '.' }),
            ...(event === 'Stop' ? [reply('listed')] : []),
          ];
    const f = fixture(t, [...turn(), ...turn(), reply('too much')], home);
    f.type('list the files');
    await f.when(() => f.goal()?.status === 'paused');
    assert.deepEqual(
      [f.goal()?.pause?.by, f.goal()?.pause?.reason],
      ['hook', 'the gate is closed'],
    );
    await rests(f.runtime);
    assert.equal(f.model.requests.length, turn().length, 'no turn follows');
    f.runtime.sessionAutomation('loop', '5m list the files');
    const loop = () => f.runtime.automationView().loops[0];
    // Its next time is set when the run starts, and it waits again once that has ended
    await f.when(
      () => loop()?.phase === 'waiting' && loop()!.next > Date.now(),
    );
    assert.equal(f.model.requests.length, 2 * turn().length);
  });

test('a hook that blocks the prompt pauses the goal with its reason, before the model is asked', async (t) => {
  const home = scratch(t);
  writeFileSync(
    join(home, 'block.cjs'),
    `process.stdout.write(JSON.stringify({ decision: 'block', reason: 'not today' }));`,
  );
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: `"${process.execPath}" "${join(home, 'block.cjs')}"`,
              },
            ],
          },
        ],
      },
    }),
  );
  const f = fixture(t, [], home);
  f.type('some work');
  await f.when(() => f.goal()?.status === 'paused');
  assert.deepEqual(
    [f.goal()?.pause?.by, f.goal()?.pause?.reason, f.goal()?.turns],
    ['hook', 'not today', 0],
  );
  assert.equal(f.model.requests.length, 0);
});

// -- loops --

test('an adaptive loop survives a reply cut short while it chooses its next time', async (t) => {
  const f = fixture(t, [reply('checked'), cutShort(), reply('{"next":"20m"}')]);
  f.runtime.sessionAutomation('loop', 'check the build');
  await f.when(() => f.model.requests.length === 3);
  await f.when(() => f.runtime.automationView().loops[0]?.phase === 'waiting');
  assert.ok(f.runtime.automationView().loops[0]!.next > Date.now());
});
test('a due loop, an active goal and a job notice yield to the selected queue prefix', async (t) => {
  const f = fixture(t, [
    hangs,
    reply('saw the prefix'),
    reply('saw the suffix'),
  ]);
  const work = f.runtime.harness.run('start');
  await f.when(() => f.model.requests.length === 1);
  f.type('review the output');
  f.runtime.sessionAutomation('loop', '5m check');
  job(f.runtime, 'the build')();
  await noticeWaits(f);
  const selected = f.runtime.harness.queue('take this first', 'followUp');
  f.runtime.harness.queue('later');
  assert.equal(await f.runtime.runJobNotices(), undefined);
  await f.runtime.sendQueuedThrough(selected);
  await work;
  assert.equal(f.model.requests.length, 3);
  const prefix = f.model.requests[1]!.messages;
  assert(prefix.some((m) => m.internal === 'job_notice'));
  assert.deepEqual(
    prefix
      .filter((m) => m.role === 'user' && !m.internal)
      .map((m) => m.content),
    ['start', 'take this first'],
  );
  assert.equal(
    f.model.requests[2]!.messages.filter((m) => m.content === 'later').length,
    1,
  );
  await f.runtime.close();
});
test('session loop coalesces missed ticks, chooses adaptive intervals, stops by id and closes with its runtime', async (t) => {
  const tick = clock(t);
  const d = driver(t, {
    replies: [reply('{"next":"2m"}'), reply('{"next":null}')],
  });
  const a = d.automation;
  const prompts = () => d.runs.map((run) => run.prompt);
  a.loopCommand('5m fixed');
  await tick(0);
  assert.deepEqual(prompts(), ['fixed']);
  d.state.busy = true;
  await tick(16 * 60_000);
  assert.equal(d.runs.length, 1);
  d.state.busy = false;
  a.wake();
  await tick(0);
  assert.deepEqual(prompts(), ['fixed', 'fixed']);
  a.loopCommand('stop ' + a.scheduled[0]!.id);
  a.loopCommand('adaptive');
  await tick(0);
  assert.equal(a.scheduled[0]!.next_run, Date.now() + 120_000);
  await tick(120_000);
  assert.equal(a.scheduled.length, 0);
  assert.deepEqual(prompts(), ['fixed', 'fixed', 'adaptive', 'adaptive']);
  a.loopCommand('5m closed');
  a.close();
  await tick(60 * 60_000);
  assert.equal(d.runs.length, 4);
});

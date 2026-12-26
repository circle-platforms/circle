import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import { emptyUsage } from '../src/types.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { SessionAutomation } from '../src/session_automation.js';
import { scratch, cleanup, until, gate } from './helpers.js';

const reply = (content: string, tokens = 2) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 1 },
});
function fixture(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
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
  return { runtime, model, home, workspace };
}
test('a rejected goal change leaves the previously accepted objective and its continuation intact', async (t) => {
  const f = fixture(t, [
    reply('verified the first objective'),
    reply('{"status":"complete","reason":"verified"}'),
  ]);
  f.runtime.sessionAutomation('goal', 'first objective');
  const failure = t.mock.method(f.runtime.store, 'setGoal', () => {
    throw Error('fixture write failed');
  });
  try {
    for (const args of ['replacement objective', 'pause', 'clear']) {
      assert.throws(
        () => f.runtime.sessionAutomation('goal', args),
        /fixture write failed/,
      );
      const notice = f.runtime.sessionAutomation('goal', '');
      assert.equal(
        notice.kind === 'goal' && notice.goal?.objective,
        'first objective',
      );
      assert.equal(notice.kind === 'goal' && notice.goal?.status, 'active');
    }
  } finally {
    failure.mock.restore();
  }
  await until(
    () => f.runtime.store.goal(f.runtime.session.id)?.status === 'complete',
  );
  assert.match(
    f.model.requests[0]!.messages.at(-1)!.content,
    /first objective/,
  );
  assert.equal(f.model.requests.length, 2);
});

test('a receipt for goal work already in flight counts against the budget after pause', async (t) => {
  const entered = gate(),
    release = gate();
  const f = fixture(t, [
    async () => {
      entered.resolve();
      await release.promise;
      return reply('completed work', 6);
    },
  ]);
  cleanup(t, () => release.resolve());
  f.runtime.sessionAutomation('goal', '--budget 5 check work');
  await until(() => f.model.requests.length === 1);
  await entered.promise;
  f.runtime.sessionAutomation('goal', 'pause');
  release.resolve();
  await until(() => !f.runtime.busy);
  const saved = f.runtime.store.goal(f.runtime.session.id)!;
  assert.equal(saved.tokens, 7);
  assert.equal(saved.status, 'budget');
  assert.equal(f.model.requests.length, 1);
});

test('a failed review write pauses in memory without announcing an unsaved completion', async (t) => {
  const entered = gate(),
    release = gate();
  const f = fixture(t, [
    reply('evidence'),
    async () => {
      entered.resolve();
      await release.promise;
      return reply('{"status":"complete","reason":"evidence"}');
    },
  ]);
  cleanup(t, () => release.resolve());
  f.runtime.sessionAutomation('goal', 'check work');
  await until(() => f.model.requests.length === 2);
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
  const local = f.runtime.sessionAutomation('goal', '');
  assert.equal(local.kind === 'goal' && local.goal?.status, 'paused');
  assert.deepEqual(store.goal(f.runtime.session.id)?.reviews, []);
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

test('an array in the reviewer status field pauses the goal without recording a verdict', async (t) => {
  const f = fixture(t, [
    reply('work result'),
    reply('{"status":["complete"],"reason":"not a scalar verdict"}'),
  ]);
  f.runtime.sessionAutomation('goal', 'verify');
  await until(
    () => f.runtime.store.goal(f.runtime.session.id)?.status === 'paused',
  );
  const saved = f.runtime.store.goal(f.runtime.session.id)!;
  assert.equal(saved.reason, 'invalid goal review');
  assert.deepEqual(saved.reviews, []);
  assert.equal(f.model.requests.length, 2);
});

test('goal reviews execution evidence separately, then resumes with the verdict in the original conversation', async (t) => {
  const f = fixture(t, [
    reply('first check failed'),
    reply('{"status":"continue","reason":"first check failed; inspect again"}'),
    reply('second check passed'),
    reply('{"status":"complete","reason":"second check passed"}'),
  ]);
  f.runtime.sessionAutomation('goal', 'verify the result');
  await until(
    () => f.runtime.store.goal(f.runtime.session.id)?.status === 'complete',
  );
  assert.equal(f.model.requests.length, 4);
  assert.deepEqual(f.model.requests[1]!.tools, []);
  assert.equal(f.model.requests[1]!.effort, undefined);
  const evidence = JSON.parse(f.model.requests[1]!.messages[0]!.content);
  assert(
    evidence.evidence.some(
      (row: { content: string }) => row.content === 'first check failed',
    ),
  );
  assert(
    f.model.requests[2]!.messages.some(
      (row) =>
        row.internal === 'goal' &&
        row.content.includes('first check failed; inspect again'),
    ),
  );
  const g = f.runtime.store.goal(f.runtime.session.id)!;
  assert.equal(g.tokens, 12);
  assert.equal(g.reviews.length, 2);
  assert.equal(g.turns, 2);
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
    f.runtime.sessionAutomation('goal', 'verify the result');
    await until(
      () => f.runtime.store.goal(f.runtime.session.id)?.status === 'complete',
    );
    assert.equal(f.model.requests[1]!.effort, thinkingSwitch ? '' : undefined);
    assert.equal(asked[1], 8192, 'room to reason in');
  }
});

test('a malformed independent verdict pauses with a Circle diagnostic while valid reviewer wording stays verbatim', async (t) => {
  const f = fixture(t, [
    reply('work evidence'),
    reply('not JSON'),
    reply('additional evidence'),
    reply('{"status":"blocked","reason":"invalid goal review"}'),
  ]);
  const goal = () => f.runtime.store.goal(f.runtime.session.id);
  f.runtime.sessionAutomation('goal', 'check evidence');
  await until(() => goal()?.status === 'paused');
  assert.equal(goal()?.reason, 'invalid goal review');
  assert.equal(goal()?.reasonFromRuntime, true);
  f.runtime.sessionAutomation('goal', 'resume');
  await until(() => goal()?.reviews.length === 1);
  assert.equal(goal()?.reason, 'invalid goal review');
  assert.equal(goal()?.reasonFromRuntime, undefined);
});

test('input preempts an in-flight goal review and its stale verdict cannot finish the goal', async (t) => {
  const entered = gate(),
    release = gate();
  const f = fixture(t, [
    reply('old result'),
    async () => {
      entered.resolve();
      await release.promise;
      return reply('{"status":"complete","reason":"stale"}');
    },
    reply('new evidence'),
    reply('{"status":"blocked","reason":"need the acceptance result"}'),
  ]);
  cleanup(t, () => release.resolve());
  f.runtime.sessionAutomation('goal', 'check the result');
  await until(() => f.model.requests.length === 2);
  await entered.promise;
  await f.runtime.harness.run('use the corrected input');
  assert.equal(
    f.model.requests[2]!.messages.at(-1)!.content,
    'use the corrected input',
  );
  release.resolve();
  await until(
    () => f.runtime.store.goal(f.runtime.session.id)?.status === 'paused',
  );
  assert.equal(
    f.runtime.store.goal(f.runtime.session.id)?.reason,
    'need the acceptance result',
  );
  assert.equal(
    f.model.requests[3]!.messages[0]!.content.includes('new evidence'),
    true,
  );
  assert.equal(f.runtime.store.goal(f.runtime.session.id)!.reviews.length, 1);
});
test('retaking the session lease resumes the goal saved by its latest owner', async (t) => {
  const first = fixture(t, [
    reply('checked the replacement'),
    reply('{"status":"complete","reason":"verified"}'),
  ]);
  const id = first.runtime.session.id;
  first.runtime.sessionAutomation('goal', 'original objective');
  first.runtime.sessionAutomation('goal', 'pause');
  first.runtime.yieldLease();
  const second = fixture(t, [], first.home, first.workspace, id);
  second.runtime.sessionAutomation('goal', 'replacement objective');
  await second.runtime.close();
  assert.equal(first.runtime.resumeLease(), true);
  first.runtime.sessionAutomation('goal', 'resume');
  await until(() => first.runtime.store.goal(id)?.status === 'complete');
  assert.match(
    first.model.requests[0]!.messages.at(-1)!.content,
    /replacement objective/,
  );
  assert.equal(
    first.runtime.store.goal(id)?.objective,
    'replacement objective',
  );
});
test('a budget counts work and review; reopening an active goal requires explicit resume', async (t) => {
  const first = fixture(t, []);
  first.runtime.sessionAutomation('goal', '--budget 6 verify it');
  first.runtime.sessionAutomation('loop', '5m check the build');
  const id = first.runtime.session.id;
  await first.runtime.close();
  const f = fixture(
    t,
    [
      reply('evidence'),
      reply('{"status":"continue","reason":"more evidence needed"}'),
    ],
    first.home,
    first.workspace,
    id,
  );
  assert.deepEqual(f.runtime.sessionAutomation('loop', ''), {
    kind: 'loops',
    loops: [],
  });
  assert.deepEqual(f.runtime.sessionAutomation('goal', ''), {
    kind: 'goal',
    goal: {
      status: 'paused',
      objective: 'verify it',
      budget: 6,
      turns: 0,
      tokens: 0,
      reason: '',
    },
  });
  assert.equal(f.model.requests.length, 0);
  f.runtime.sessionAutomation('goal', 'resume');
  await until(() => f.runtime.store.goal(id)?.status === 'budget');
  assert.equal(f.model.requests.length, 2);
  assert.equal(f.runtime.store.goal(id)?.tokens, 6);
  assert.deepEqual(f.runtime.sessionAutomation('goal', 'clear'), {
    kind: 'goal',
  });
});
test('a due loop, an active goal and a job notice yield to the selected queue prefix', async (t) => {
  const f = fixture(t, [
    async (request) =>
      new Promise((_resolve, reject) =>
        request.signal.addEventListener(
          'abort',
          () => reject(request.signal.reason),
          { once: true },
        ),
      ),
    reply('saw the prefix'),
    reply('saw the suffix'),
  ]);
  const work = f.runtime.harness.run('start');
  await until(() => f.model.requests.length === 1);
  f.runtime.sessionAutomation('goal', 'review the output');
  f.runtime.sessionAutomation('loop', '5m check');
  const job = await f.runtime.jobs.startShell(
    `"${process.execPath}" -e "console.log(123)"`,
    { sessionId: f.runtime.session.id, startedBy: 'model' },
  );
  await f.runtime.jobs.wait([job.id], 5, new AbortController().signal);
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

test('exhausting the goal budget closes every pending tool call before it can run', async (t) => {
  const f = fixture(t, [
    {
      message: {
        id: 'too-expensive',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'would-write',
            name: 'write_file',
            args: { file_path: 'budget.txt', content: 'must not run' },
          },
        ],
      },
      usage: { ...emptyUsage(), input_tokens: 4, output_tokens: 2 },
    },
  ]);
  f.runtime.policy.setYolo(f.runtime.session.id, true);
  f.runtime.sessionAutomation('goal', '--budget 5 run the check');
  await until(
    () =>
      !f.runtime.busy &&
      f.runtime.store.goal(f.runtime.session.id)?.status === 'budget',
  );
  assert.equal(f.model.requests.length, 1);
  const tool = f.runtime.harness.messages.find(
    (message) => message.tool_call_id === 'would-write',
  );
  assert.equal(tool?.content, 'not run: goal token budget reached');
  assert.equal(existsSync(join(f.workspace, 'budget.txt')), false);
});

test('session loop coalesces missed ticks, chooses adaptive intervals, stops by id and closes with its runtime', async (t) => {
  const db = new CheckpointStore(),
    id = db.create(scratch(t), 'scripted').id;
  cleanup(t, () => db.close());
  const model = new ScriptedModel([
    reply('{"next":"2m"}'),
    reply('{"next":null}'),
  ]);
  let available = true;
  const runs: string[] = [];
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const a = new SessionAutomation({
    store: db,
    sessionId: id,
    model: () => model,
    evidence: () => [],
    available: () => available,
    run: async (source, prompt) => {
      assert.equal(source, 'loop');
      runs.push(prompt);
    },
    notice: () => {},
  });
  cleanup(t, () => a.close());
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise((done) => setImmediate(done));
  };
  a.loopCommand('5m fixed');
  await tick(0);
  assert.deepEqual(runs, ['fixed']);
  available = false;
  await tick(16 * 60_000);
  assert.equal(runs.length, 1);
  available = true;
  a.wake();
  await tick(0);
  assert.deepEqual(runs, ['fixed', 'fixed']);
  a.loopCommand('stop ' + a.scheduled[0]!.id);
  a.loopCommand('adaptive');
  await tick(0);
  assert.equal(a.scheduled[0]!.next_run, Date.now() + 120_000);
  await tick(120_000);
  assert.equal(a.scheduled.length, 0);
  assert.deepEqual(runs, ['fixed', 'fixed', 'adaptive', 'adaptive']);
  a.loopCommand('5m closed');
  a.close();
  await tick(60 * 60_000);
  assert.equal(runs.length, 4);
});

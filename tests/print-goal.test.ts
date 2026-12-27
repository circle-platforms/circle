// `/goal` as the prompt of `circle -p`: the real runtime with a scripted model. What is checked is
// the exit code, the two streams, the requests the model got and the goal that is saved.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { goalStops, HeadlessProgress, runPrint } from '../src/headless.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { ScriptedModel } from '../src/testing.js';
import { Watch } from '../src/watch.js';
import { defaultSettings } from '../src/settings.js';
import { emptyUsage } from '../src/types.js';
import { cleanup, follow, scratch, until } from './helpers.js';

type Replies = ConstructorParameters<typeof ScriptedModel>[0];
const reply = (content: string, tokens = 2) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 1 },
});
const verdict = (status: string, reason: string) =>
  reply(JSON.stringify({ status, reason }));
const hangs = (request: { signal: AbortSignal }) =>
  new Promise<never>((_, reject) =>
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason),
    ),
  );
/** One `circle -p` in `home`: another call with `session` is the next one, with `--session`. */
function printer(t: TestContext, home = scratch(t), session?: string) {
  const script: NonNullable<Replies> = [];
  const model = new ScriptedModel(script);
  const runtime = new AgentRuntime({
    workspace: home,
    home,
    settings: defaultSettings(),
    model,
    headless: true,
    ...(session ? { session } : {}),
  });
  cleanup(t, () => runtime.close());
  return {
    runtime,
    model,
    home,
    id: runtime.session.id,
    saved: () => runtime.store.goal(runtime.session.id),
    asked: () => model.requests.map((r) => r.messages.at(-1)!.content),
    when: follow(runtime, model),
    print: async (
      replies: Replies,
      prompts: string[],
      options: { json?: boolean; verbose?: boolean } = {},
    ) => {
      script.push(...(replies ?? []));
      const out: string[] = [];
      const err: string[] = [];
      const catchText = (name: 'stdout' | 'stderr', into: string[]) => {
        const real = process[name].write.bind(process[name]);
        return t.mock.method(process[name], 'write', ((
          chunk: unknown,
          ...rest: never[]
        ) => {
          // What the test runner itself writes is not a string
          if (typeof chunk !== 'string') return real(chunk as never, ...rest);
          into.push(chunk);
          return true;
        }) as never);
      };
      const mocks = [catchText('stdout', out), catchText('stderr', err)];
      try {
        const code = await runPrint(runtime, prompts, {
          json: options.json,
          progress: new HeadlessProgress(options.verbose, false, (line) =>
            err.push(line + '\n'),
          ),
        });
        return { code, stdout: out.join(''), stderr: err.join('') };
      } finally {
        for (const mock of mocks) mock.mock.restore();
      }
    },
  };
}

test('a goal works turn after turn until it is complete, and the last answer is printed', async (t) => {
  const p = printer(t);
  const ran = await p.print(
    [
      reply('changed the parser'),
      verdict('continue', 'no test result yet'),
      reply('12 tests pass'),
      verdict('complete', 'the output shows it'),
      reply('the summary'),
    ],
    ['/goal make the parser tests pass'],
  );
  assert.deepEqual(ran, { code: 0, stdout: '12 tests pass\n', stderr: '' });
  assert.equal(p.saved()?.status, 'complete');
  assert.equal(p.saved()?.turns, 2);
  assert.match(p.asked()[0]!, /^Work toward this goal: make the parser/);
  assert.match(p.asked()[2]!, /Last review: no test result yet/);

  // The prompts after it are sent once it is complete, and what they say is the last answer
  const next = await p.print([], ['/goal status', 'summarize it']);
  assert.equal(next.code, 0);
  assert.equal(next.stdout, 'the summary\n');
});
for (const [name, replies, args, status, stdout, stderr] of [
  [
    'that needs the person',
    [reply('I need the key'), verdict('blocked', 'the API key is missing')],
    'deploy it',
    'paused',
    'I need the key\n',
    '✖ goal paused · the API key is missing\n',
  ],
  [
    'whose budget is spent',
    [reply('half of it', 40), reply('done: half; left: half')],
    '--budget 30 deploy it',
    'paused',
    'done: half; left: half\n',
    '✖ goal paused · token budget reached\n',
  ],
  [
    'that cannot be reached',
    [reply('there is no server'), verdict('impossible', 'no server exists')],
    'deploy it',
    'impossible',
    'there is no server\n',
    '✖ goal impossible · no server exists\n',
  ],
  [
    'whose request fails',
    [() => Promise.reject(new Error('the endpoint is down'))],
    'deploy it',
    'paused',
    '',
    '✖ goal paused · the endpoint is down\n',
  ],
] as const)
  test(`a goal ${name} exits with 1 and says why, and no later prompt is sent`, async (t) => {
    const p = printer(t);
    const ran = await p.print(replies as unknown as Replies, [
      `/goal ${args}`,
      'and now tell everyone',
    ]);
    assert.deepEqual(ran, { code: 1, stdout, stderr });
    assert.equal(p.saved()?.status, status);
    assert.ok(!p.asked().includes('and now tell everyone'));
  });
test('ctrl+c leaves the goal paused, and the next call resumes it', async (t) => {
  const p = printer(t);
  const others = process.listeners('SIGINT');
  const running = p.print([hangs], ['/goal deploy it']);
  await p.when(() => p.model.requests.length === 1);
  for (const listener of process.listeners('SIGINT'))
    if (!others.includes(listener)) listener('SIGINT');
  const stopped = await running;
  assert.deepEqual(stopped, {
    code: 130,
    stdout: '',
    stderr: '✖ Interrupted\n',
  });
  await p.runtime.close();
  const store = new CheckpointStore(p.home);
  assert.equal(store.goal(p.id)?.pause?.by, 'interrupt');
  store.close();

  const next = printer(t, p.home, p.id);
  const ran = await next.print(
    [reply('deployed'), verdict('complete', 'the log shows it')],
    ['/goal resume'],
  );
  assert.deepEqual(ran, { code: 0, stdout: 'deployed\n', stderr: '' });
  assert.equal(next.saved()?.objective, 'deploy it');
});
test('where only the review of a goal was left, the answer from before is printed', async (t) => {
  const first = printer(t);
  const stopped = first.print(
    [reply('all tests pass'), hangs],
    ['/goal test it'],
  );
  await first.when(() => first.model.requests.length === 2);
  await first.runtime.cancel();
  assert.equal((await stopped).code, 1);
  await first.runtime.close();
  const next = printer(t, first.home, first.id);
  assert.deepEqual(
    await next.print([verdict('complete', 'they pass')], ['/goal resume']),
    { code: 0, stdout: 'all tests pass\n', stderr: '' },
  );
  assert.equal(next.model.requests.length, 1);
  // An answer from before is not the answer of a goal that got nowhere
  const failed = await next.print(
    [() => Promise.reject(new Error('the endpoint is down'))],
    ['/goal lint it'],
  );
  assert.deepEqual([failed.code, failed.stdout], [1, '']);
});
test('commands that only change or show a goal print what they did and ask the model nothing', async (t) => {
  const p = printer(t);
  await p.print(
    [reply('work'), verdict('blocked', 'the key is missing')],
    ['/goal deploy it'],
  );
  const asked = p.model.requests.length;
  const shown = await p.print([], ['/goal']);
  assert.equal(shown.code, 0);
  assert.match(shown.stdout, /^goal paused · deploy it\n1 turn · .*\n.*key/);
  const edited = await p.print([], ['/goal edit --budget 900 deploy it twice']);
  assert.equal(edited.code, 0);
  assert.match(edited.stdout, /^goal paused · deploy it twice\n.*\/900 tokens/);
  const cleared = await p.print([], ['/goal clear']);
  assert.equal(cleared.stdout, 'goal cleared · deploy it twice\n');
  assert.equal(p.saved(), undefined);
  assert.equal(p.model.requests.length, asked);
  const refused = await p.print([], ['/goal resume']);
  assert.deepEqual(refused, {
    code: 1,
    stdout: '',
    stderr: '✖ no goal · /goal OBJECTIVE\n',
  });
});
test('/loop is refused with a pointer to schedules, and nothing is sent', async (t) => {
  const p = printer(t);
  const ran = await p.print([], ['/loop 5m check the build']);
  assert.equal(ran.code, 2);
  assert.match(ran.stderr, /circle schedule/);
  assert.equal(p.model.requests.length, 0);
  assert.equal(p.runtime.hasSessionAutomation, false);
});
test('a prompt that asks the model to go on with a paused goal works until that goal ends', async (t) => {
  const p = printer(t);
  await p.print(
    [reply('work'), verdict('blocked', 'no key')],
    ['/goal deploy'],
  );
  const ran = await p.print(
    [
      {
        message: {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'g', name: 'goal', args: { action: 'resume' } }],
        },
        usage: emptyUsage(),
      },
      reply('going on'),
      verdict('continue', 'not deployed yet'),
      reply('deployed'),
      verdict('complete', 'the log shows it'),
    ],
    ['the key is there now, go on with the goal'],
  );
  assert.deepEqual(ran, { code: 0, stdout: 'deployed\n', stderr: '' });
  assert.equal(p.saved()?.status, 'complete');
});
test('jobs that never end pause the goal after the wait of print mode, once no turn looks at them', async (t) => {
  for (const [name, value] of [
    ['CIRCLE_GOAL_CHECKIN_MINUTES', '0'],
    ['CIRCLE_JOB_WAIT', '0.2'],
  ] as const) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const p = printer(t);
  const ran = await p.print(
    [
      () => {
        p.runtime.jobs.startWatch(
          new Watch('dev server', () => null, { interval_s: 0.01 }),
          { sessionId: p.id, startedBy: 'model' },
        );
        return Promise.resolve(reply('the server runs'));
      },
      verdict('continue', 'the server has to answer first'),
    ],
    ['/goal start the server'],
  );
  assert.deepEqual(ran, {
    code: 1,
    stdout: 'the server runs\n',
    stderr: '✖ goal paused · its background jobs did not end\n',
  });
  assert.equal(p.model.requests.length, 2);
});
test('with --mode json each change of the goal is a record, and --verbose says it on standard error', async (t) => {
  const p = printer(t);
  const ran = await p.print(
    [
      reply('work'),
      verdict('continue', 'not yet'),
      reply('more work'),
      verdict('complete', 'it is there'),
    ],
    ['/goal deploy it'],
    { json: true, verbose: true },
  );
  assert.equal(ran.code, 0);
  const records = ran.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record.type === 'goal');
  assert.deepEqual(
    records.map(({ event, status, turns, review }) => [
      event,
      status,
      turns,
      (review as { reason: string } | undefined)?.reason,
    ]),
    [
      ['set', 'active', 0, undefined],
      ['reviewed', 'active', 1, 'not yet'],
      ['ended', 'complete', 2, 'it is there'],
    ],
  );
  assert.match(
    ran.stderr,
    /^ {2}… goal active · deploy it · 1 turn · \d+ tokens · not yet$/m,
  );
});

test('a goal without a screen gives a workflow all the time it takes, and another job no more than after a prompt', async (t) => {
  const before = process.env.CIRCLE_JOB_WAIT;
  delete process.env.CIRCLE_JOB_WAIT;
  t.after(() => {
    if (before !== undefined) process.env.CIRCLE_JOB_WAIT = before;
  });
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let job: Record<string, unknown> = { status: 'running', workflow: {} };
  let looked = 0;
  const gaveUp: string[] = [];
  const runtime = {
    session: { id: 's' },
    jobs: { list: () => [job] },
    busy: false,
    get hasSessionAutomation() {
      looked++;
      return !gaveUp.length;
    },
    leaveGoalAlone: () => {},
    automationView: () => ({ goal: { waits: { jobs: ['j1 x'] } }, loops: [] }),
    giveUpGoal: (reason: string) => gaveUp.push(reason),
  } as unknown as AgentRuntime;
  const stops = goalStops(runtime);
  const looks = async (count: number) => {
    const from = looked;
    await until(() => looked >= from + count);
  };
  await looks(2);
  t.mock.timers.tick(5 * 60 * 60_000);
  await looks(2);
  assert.deepEqual(gaveUp, []);
  job = { status: 'running' };
  await looks(2);
  t.mock.timers.tick(29 * 60_000);
  await looks(2);
  assert.deepEqual(gaveUp, []);
  t.mock.timers.tick(2 * 60_000);
  await stops;
  assert.deepEqual(gaveUp, ['its background jobs did not end']);
});

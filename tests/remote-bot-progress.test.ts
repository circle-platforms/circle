import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import {
  PROGRESS_EVERY_MS,
  PROGRESS_FIRST_MS,
  progressStep,
  progressText,
  RemoteBot,
  stoppedText,
  type ChatRoute,
  type ProgressState,
  type RemoteBotOptions,
  type RemoteModel,
} from '../src/remote_bot.js';
import type { BotStepControl } from '../src/remote_bot_runtime.js';
import { cleanup, scratch } from './helpers.js';

// Time is mocked here, so the spans below are exact: nothing waits on a clock, and a test moves it with tick().
const FIRST = 40;
const EVERY = 100;
// Far ahead of the real clock, which the host's own restart notices are written with: those are always earlier
const START = 4_000_000_000_000;

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-progress-key',
};

interface Event {
  role: string;
  code?: string;
  text: string;
  request: string;
  at: string;
}

interface History {
  events: Event[];
  active: { activeStep?: string | null; completedSteps?: string[] } | null;
  approvals: { id: string; status: string }[];
}

type Behaviour = (
  text: string,
  control: BotStepControl,
  signal: AbortSignal,
) => Promise<string>;

/** A wait the test opens, that ends too when the request it holds up is stopped. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    open,
    wait: (signal: AbortSignal) =>
      Promise.race([
        opened,
        new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        ),
      ]),
  };
}

/** Waits for a state the host reaches by itself (a request that starts, a stop that is written): turns of the loop, no clock. */
async function settles(condition: () => boolean, what: string): Promise<void> {
  const stop = process.hrtime.bigint() + 20_000_000_000n;
  while (!condition()) {
    if (process.hrtime.bigint() > stop)
      throw new Error('timed out waiting for ' + what);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function scene(
  t: TestContext,
  behave: Behaviour,
  options: RemoteBotOptions = {
    progressFirstMs: FIRST,
    progressEveryMs: EVERY,
  },
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const home = scratch(t, 'progress-');
  const release = gate();
  const host = new RemoteBot(
    home,
    (_home, _config, messages, signal, _token, _test, control) =>
      behave(messages.at(-1)!.content, control!, signal).then((text) =>
        release.wait(signal).then(() => {
          signal.throwIfAborted();
          return text;
        }),
      ),
    options,
  );
  cleanup(t, async () => {
    release.open();
    await host.close();
    t.mock.timers.reset();
  });
  const conversations = new Map<string, string>();
  const conversation = (owner: string) => {
    if (!conversations.has(owner))
      conversations.set(
        owner,
        (host.run(owner, { action: 'discover' }) as { current: string })
          .current,
      );
    return conversations.get(owner)!;
  };
  const history = (owner: string) =>
    host.run(owner, {
      action: 'history',
      conversation: conversation(owner),
      after: 0,
    }) as unknown as History;
  /** What the member sends: through the messaging app when a route is given, from a window when it is not. */
  const say = (owner: string, text: string, route?: ChatRoute) => {
    const request = randomUUID();
    if (route) host.inbound(owner, request, text, config, route, [], 1);
    else
      host.run(
        owner,
        { action: 'send', conversation: conversation(owner), request, text },
        config,
        undefined,
        false,
        1,
      );
    return request;
  };
  const told = (owner: string) =>
    history(owner).events.filter((event) => event.code === 'reply_progress');
  return {
    host,
    release,
    conversation,
    history,
    say,
    told,
    tick: (ms: number) => t.mock.timers.tick(ms),
    /** Everything the host holds for this channel, taken the way the adapter takes it: the Hub's door claims and confirms. */
    take(issuer: string) {
      const items: NonNullable<ReturnType<RemoteBot['claim']>>[] = [];
      for (let item = host.claim(issuer); item; item = host.claim(issuer)) {
        items.push(item);
        host.delivered(item.receipt, 'issued');
      }
      return items;
    },
  };
}

const route = (subject: string): ChatRoute => ({
  source: 'channel',
  issuer: 'issuer-progress',
  subject,
});

/** A turn that is at a step, with others done, and stays there until it is let go on. */
const atStep =
  (active: string | null, done: string[]): Behaviour =>
  async (_text, control) => {
    control.reportStep(active, done);
    return 'finished';
  };

test('progressStep: the first notice is due after a few seconds with nothing told, then one an interval after the last thing told, and none while he decides or the last waits to be taken', () => {
  const state = (over: Partial<ProgressState> = {}): ProgressState => ({
    now: 0,
    startedAt: 0,
    sent: 0,
    firstMs: 5_000,
    everyMs: 60_000,
    waitingForHim: false,
    untaken: false,
    ...over,
  });
  // A request that has not yet run as long as the first span: look again when it has
  assert.deepEqual(progressStep(state({ now: 1_200 })), {
    tell: false,
    again: 3_800,
  });
  assert.deepEqual(progressStep(state({ now: 5_000 })), { tell: true });
  // What was told to him in the meantime starts the quiet time over, from then
  assert.deepEqual(progressStep(state({ now: 5_000, toldAt: 3_000 })), {
    tell: false,
    again: 3_000,
  });
  // The next one comes an interval after the last thing told to him, however little has changed: not before
  assert.deepEqual(
    progressStep(state({ sent: 1, toldAt: 5_000, now: 64_999 })),
    { tell: false, again: 1 },
  );
  assert.deepEqual(
    progressStep(state({ sent: 1, toldAt: 5_000, now: 65_000 })),
    { tell: true },
  );
  // With no step of its own to name the first one waits the whole interval, and the host looks again meanwhile
  assert.deepEqual(progressStep(state({ now: 5_000, named: false })), {
    tell: false,
    again: 5_000,
  });
  assert.deepEqual(progressStep(state({ now: 58_000, named: false })), {
    tell: false,
    again: 2_000,
  });
  assert.deepEqual(progressStep(state({ now: 60_000, named: false })), {
    tell: true,
  });
  // None while an approval of his waits, however long the request has run
  assert.deepEqual(progressStep(state({ now: 600_000, waitingForHim: true })), {
    tell: false,
    again: 5_000,
  });
  assert.deepEqual(
    progressStep(state({ sent: 2, now: 600_000, waitingForHim: true })),
    { tell: false, again: 60_000 },
  );
  // None while the last one is still on its way to his account
  assert.deepEqual(
    progressStep(
      state({ sent: 1, toldAt: 5_000, now: 600_000, untaken: true }),
    ),
    { tell: false, again: 60_000 },
  );
});

test('progressText has the form of the stop notice: the step it is at and the steps that are done', () => {
  assert.equal(
    progressText('start_run (Hub)', ['get_nodes (Hub)', 'write_file']),
    'reply in progress at step "start_run (Hub)"; completed: get_nodes (Hub), write_file',
  );
  assert.equal(
    progressText(null, ['get_nodes (Hub)']),
    'reply in progress; completed: get_nodes (Hub)',
  );
  assert.equal(
    progressText('running turn', []),
    'reply in progress at step "running turn"',
  );
  assert.equal(progressText(null, []), 'reply in progress');
});

test('the host tells a member who writes from a messaging app how far his request is: the first after a few seconds, then one an interval, to his own account only', async (t) => {
  const s = scene(t, async (text, control) => {
    if (text === 'compile for alice')
      control.reportStep('start_run (Hub)', ['get_nodes (Hub)']);
    else control.reportStep('write_file', ['glob', 'read_file']);
    return 'finished';
  });
  s.say('alice', 'compile for alice', route('account-alice'));
  s.say('bob', 'check for bob', route('account-bob'));
  // A window has the step live: a request that is not from a messaging app gets no notice at all
  s.say('carol', 'check for carol');
  for (const owner of ['alice', 'bob', 'carol'])
    await settles(
      () =>
        s.history(owner).active?.activeStep !== undefined &&
        s.history(owner).active?.activeStep !== null,
      owner + ' to be at a step',
    );

  s.tick(FIRST - 1);
  assert.deepEqual(
    [s.told('alice'), s.told('bob')],
    [[], []],
    'told before the first span was up',
  );
  s.tick(1);
  const first = (owner: string) =>
    s.told(owner).map((event) => [event.role, event.text]);
  assert.deepEqual(first('alice'), [
    [
      'notice',
      'reply in progress at step "start_run (Hub)"; completed: get_nodes (Hub)',
    ],
  ]);
  assert.deepEqual(first('bob'), [
    [
      'notice',
      'reply in progress at step "write_file"; completed: glob, read_file',
    ],
  ]);
  assert.deepEqual(s.told('carol'), []);

  // What the channel takes is each member's own notice, for his own account, and nothing of the other's;
  // another channel is handed none of it
  assert.deepEqual(s.take('issuer-of-another-channel'), []);
  const taken = s.take('issuer-progress');
  assert.deepEqual(
    taken
      .map((item) => [item.owner, item.subject, item.role, item.code])
      .sort(),
    [
      ['alice', 'account-alice', 'notice', 'reply_progress'],
      ['bob', 'account-bob', 'notice', 'reply_progress'],
    ],
  );
  for (const item of taken)
    assert.equal(
      item.text.includes(item.owner === 'alice' ? 'write_file' : 'start_run'),
      false,
      item.owner + ' was sent a step of the other request: ' + item.text,
    );

  // At most one in an interval: the next one comes an interval after the last
  s.tick(EVERY - 1);
  assert.equal(s.told('alice').length, 1);
  s.tick(1);
  assert.equal(s.told('alice').length, 2);
  assert.equal(s.told('bob').length, 2);
  const [one, two] = s.told('alice');
  assert.ok(Date.parse(two!.at) - Date.parse(one!.at) >= EVERY);

  // None once the request has ended: its reply comes, and the clock may run on
  s.release.open();
  await settles(
    () => s.history('alice').events.some((event) => event.role === 'assistant'),
    'the reply of alice',
  );
  const before = s.history('alice').events.length;
  s.tick(10 * EVERY);
  assert.equal(s.history('alice').events.length, before);
  assert.equal(s.told('alice').length, 2);
});

test('a request that ends before the first span is up sends no notice', async (t) => {
  const s = scene(t, async () => 'a quick answer');
  s.release.open();
  s.say('alice', 'a quick question', route('account-alice'));
  await settles(
    () => s.history('alice').events.some((event) => event.role === 'assistant'),
    'the reply',
  );
  s.tick(100 * FIRST);
  assert.deepEqual(s.told('alice'), []);
  assert.deepEqual(
    s.take('issuer-progress').map((item) => item.role),
    ['assistant'],
  );
});

test('a request that was stopped sends no notice after the stop, and the stop says what the last notice said', async (t) => {
  const s = scene(t, atStep('start_run (Hub)', ['get_nodes (Hub)']));
  const request = s.say('alice', 'compile', route('account-alice'));
  await settles(
    () => s.history('alice').active?.activeStep === 'start_run (Hub)',
    'the step',
  );
  s.tick(FIRST);
  const [notice] = s.told('alice');
  assert.ok(notice);
  // It has reached his account, so that only the stop keeps another from coming
  assert.equal(s.take('issuer-progress').length, 1);
  s.host.run('alice', {
    action: 'stop',
    conversation: s.conversation('alice'),
    request,
  });
  // The stop is asked for, and the request has not wound down yet: the clock runs on, and he is told nothing of progress
  s.tick(10 * EVERY);
  assert.equal(s.told('alice').length, 1, 'told after he said stop');
  await settles(
    () =>
      s.history('alice').events.some((event) => event.code === 'reply_stopped'),
    'the stop to be written',
  );
  s.tick(10 * EVERY);
  assert.equal(s.told('alice').length, 1);
  // The same form, with the head of the stop notice in the place of the head of this one
  const stopped = s
    .history('alice')
    .events.find((event) => event.code === 'reply_stopped')!;
  assert.equal(
    stopped.text,
    notice.text.replace('reply in progress', 'reply stopped'),
  );
});

test('while an approval of his waits nothing is told about how far the request is; after his answer it goes on, an interval after what was told last', async (t) => {
  const s = scene(t, async (_text, control) => {
    control.reportStep('write_file', []);
    await control.requestApproval('write_file', 'write a.txt', {
      path: 'a.txt',
    });
    control.reportStep('compiling', ['write_file']);
    return 'finished';
  });
  s.say('alice', 'manual compile', route('account-alice'));
  await settles(
    () => s.history('alice').approvals.some((a) => a.status === 'pending'),
    'his approval to be asked',
  );
  // Many spans pass, a look of the host at the end of each, and the clock stops between two looks
  for (let span = 0; span < 20; span++) s.tick(FIRST);
  s.tick(FIRST / 4);
  assert.deepEqual(s.told('alice'), [], 'told while his approval waited');
  const [pending] = s.history('alice').approvals;
  s.host.run('alice', {
    action: 'approve',
    conversation: s.conversation('alice'),
    approval_id: pending!.id,
    decision: 'approve',
  });
  await settles(
    () => s.history('alice').active?.activeStep === 'compiling',
    'the request to go on',
  );
  // His answer was the last thing told to him: the quiet time starts from it, whatever the look of the host in between
  s.tick((FIRST * 3) / 4);
  assert.deepEqual(s.told('alice'), []);
  s.tick(FIRST / 4);
  assert.deepEqual(
    s.told('alice').map((event) => event.text),
    ['reply in progress at step "compiling"; completed: write_file'],
  );
});

test('a notice that has not been taken to his account is not followed by another, whatever the time', async (t) => {
  const s = scene(t, atStep('start_run (Hub)', []));
  s.say('alice', 'compile', route('account-alice'));
  await settles(
    () => s.history('alice').active?.activeStep === 'start_run (Hub)',
    'the step',
  );
  s.tick(FIRST);
  s.tick(10 * EVERY);
  assert.equal(
    s.told('alice').length,
    1,
    'a second was written while the first was not taken',
  );
  assert.equal(s.take('issuer-progress').length, 1);
  s.tick(EVERY);
  assert.equal(s.told('alice').length, 2);
});

test('a request that reports no step of its own is not announced after the first span: after the whole interval it is said to be in progress, with no step named', async (t) => {
  const s = scene(t, async () => 'finished');
  s.say('alice', 'compile', route('account-alice'));
  await settles(() => s.history('alice').active !== null, 'the request to run');
  s.tick(FIRST);
  assert.deepEqual(s.told('alice'), []);
  s.tick(EVERY - FIRST - 1);
  assert.deepEqual(s.told('alice'), []);
  s.tick(1);
  assert.deepEqual(
    s.told('alice').map((event) => event.text),
    ['reply in progress'],
  );
});

test("a request that is only at the host's own step is not announced after the first span; once a step of its own begins it is told at the next look", async (t) => {
  const tool = gate();
  const s = scene(t, async (_text, control, signal) => {
    control.reportStep('running turn', []);
    await tool.wait(signal);
    control.reportStep('start_run (Hub)', []);
    return 'finished';
  });
  s.say('alice', 'compile', route('account-alice'));
  await settles(
    () => s.history('alice').active?.activeStep === 'running turn',
    'the turn to run',
  );
  s.tick(FIRST);
  assert.deepEqual(s.told('alice'), []);
  tool.open();
  await settles(
    () => s.history('alice').active?.activeStep === 'start_run (Hub)',
    'the step of its own',
  );
  s.tick(FIRST);
  assert.deepEqual(
    s.told('alice').map((event) => event.text),
    ['reply in progress at step "start_run (Hub)"'],
  );
});

test('the spans default to a few seconds and about a minute, and an option that is not a positive number gives way to the default', async (t) => {
  assert.ok(PROGRESS_FIRST_MS >= 2_000 && PROGRESS_FIRST_MS <= 10_000);
  assert.ok(PROGRESS_EVERY_MS >= 30_000 && PROGRESS_EVERY_MS <= 120_000);
  const s = scene(t, atStep('start_run (Hub)', []), {
    progressFirstMs: 0,
    progressEveryMs: Number.NaN,
  });
  s.say('alice', 'compile', route('account-alice'));
  await settles(
    () => s.history('alice').active?.activeStep === 'start_run (Hub)',
    'the step',
  );
  s.tick(PROGRESS_FIRST_MS - 1);
  assert.deepEqual(s.told('alice'), []);
  s.tick(1);
  assert.equal(s.told('alice').length, 1);
  s.take('issuer-progress');
  s.tick(PROGRESS_EVERY_MS - 1);
  assert.equal(s.told('alice').length, 1);
  s.tick(1);
  assert.equal(s.told('alice').length, 2);
});

test('a request that was cut off by two restarts goes on after the second, whatever notices of how far it was came between', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const home = scratch(t, 'progress-restart-');
  const ran: string[] = [];
  const open = () => {
    const holding = gate();
    const host = new RemoteBot(
      home,
      async (_home, _config, messages, signal, _token, _test, control) => {
        ran.push(messages.at(-1)!.content);
        control!.reportStep('start_run (Hub)', []);
        await holding.wait(signal);
        signal.throwIfAborted();
        return 'finished';
      },
      { progressFirstMs: FIRST, progressEveryMs: EVERY },
    );
    return { host, release: holding.open };
  };
  let current = open();
  cleanup(t, async () => {
    current.release();
    await current.host.close();
    t.mock.timers.reset();
  });
  const told = () => {
    const { current: conversation } = current.host.run('alice', {
      action: 'discover',
    }) as { current: string };
    return (
      current.host.run('alice', {
        action: 'history',
        conversation,
        after: 0,
      }) as unknown as History
    ).events.filter((event) => event.code === 'reply_progress');
  };
  current.host.inbound(
    'alice',
    randomUUID(),
    'compile',
    config,
    route('account-alice'),
    [],
    1,
  );
  await settles(() => ran.length === 1, 'the request to begin');
  t.mock.timers.tick(FIRST);
  assert.equal(told().length, 1);
  for (const restart of [1, 2]) {
    // The host stops while the request runs: it says nothing, and the next start finds the request unanswered
    await current.host.close();
    current = open();
    current.host.configure(config, restart);
    await settles(
      () => ran.length === restart + 1,
      'the request to be taken up again after restart ' + restart,
    );
    // It goes on as his, to his account, and is told how far it is as before
    t.mock.timers.tick(FIRST);
    await settles(
      () => told().length === restart + 1,
      'how far it is, after restart ' + restart,
    );
  }
});

test('progressText and stoppedText put the steps that failed or were refused after those that are done, in a part of their own', () => {
  assert.equal(
    progressText(
      'start_run (Hub)',
      ['get_nodes (Hub)'],
      ['write_file', 'read_file'],
    ),
    'reply in progress at step "start_run (Hub)"; completed: get_nodes (Hub); failed: write_file, read_file',
  );
  assert.equal(
    progressText(null, [], ['read_file']),
    'reply in progress; failed: read_file',
  );
  assert.equal(
    stoppedText('start_run (Hub)', ['get_nodes (Hub)'], ['read_file']),
    'reply stopped at step "start_run (Hub)"; completed: get_nodes (Hub); failed: read_file',
  );
  assert.equal(
    stoppedText('running turn', [], []),
    'reply stopped at step "running turn"',
  );
  // Where nothing failed the notices are what they were
  assert.equal(
    stoppedText('start_run (Hub)', ['get_nodes (Hub)', 'write_file']),
    'reply stopped at step "start_run (Hub)"; completed: get_nodes (Hub), write_file',
  );
  assert.equal(stoppedText(null, []), 'reply stopped');
});

test('the notice of how far a request is lists the steps that failed apart from those that are done, a stop says it in the same form, and what a client reads of the request keeps its shape', async (t) => {
  const s = scene(t, async (_text, control) => {
    control.reportStep('start_run (Hub)', ['get_nodes (Hub)'], ['write_file']);
    return 'finished';
  });
  const request = s.say('alice', 'compile', route('account-alice'));
  await settles(
    () => s.history('alice').active?.activeStep === 'start_run (Hub)',
    'alice to be at a step',
  );
  s.tick(FIRST);
  assert.deepEqual(
    s.told('alice').map((event) => event.text),
    [
      'reply in progress at step "start_run (Hub)"; completed: get_nodes (Hub); failed: write_file',
    ],
  );
  // What a client reads is as it was: the steps that were done, and no field for the others
  const active = s.history('alice').active as Record<string, unknown>;
  assert.deepEqual(active.completedSteps, ['get_nodes (Hub)']);
  assert.deepEqual(Object.keys(active).sort(), [
    'activeStep',
    'completedSteps',
    'draft',
    'request',
  ]);
  // A stop answers as it did, and its notice says what the notice of how far it was says
  assert.deepEqual(
    s.host.run('alice', {
      action: 'stop',
      conversation: s.conversation('alice'),
      request,
    }),
    {
      stopping: true,
      activeStep: 'start_run (Hub)',
      completedSteps: ['get_nodes (Hub)'],
    },
  );
  await settles(
    () =>
      s.history('alice').events.some((event) => event.code === 'reply_stopped'),
    'the stop notice',
  );
  assert.equal(
    s.history('alice').events.find((event) => event.code === 'reply_stopped')!
      .text,
    'reply stopped at step "start_run (Hub)"; completed: get_nodes (Hub); failed: write_file',
  );
});

test('a request that has only failed steps to name is told after the first span, as one that has done steps is', async (t) => {
  let reported!: () => void;
  const hasReported = new Promise<void>((resolve) => (reported = resolve));
  const s = scene(t, async (_text, control) => {
    control.reportStep(null, [], ['read_file']);
    reported();
    return 'finished';
  });
  s.say('alice', 'compile', route('account-alice'));
  await hasReported;
  s.tick(FIRST);
  assert.deepEqual(
    s.told('alice').map((event) => event.text),
    ['reply in progress; failed: read_file'],
  );
});

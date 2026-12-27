import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { join } from 'node:path';
import { SessionApp } from '../src/tui/session_app.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { emptyUsage } from '../src/types.js';
import { Clipboard } from '../src/ink/clipboard.js';
import { stripAnsi } from '../src/ink/string_width.js';
import { AgentRuntime } from '../src/runtime.js';
import { automationText } from '../src/session_automation_text.js';
import {
  cleanup,
  gate,
  job,
  onRequest,
  rests,
  scratch,
  until,
  waits,
} from './helpers.js';

const reply = (content: string) => ({
  message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
  usage: { ...emptyUsage(), input_tokens: 2, output_tokens: 1 },
});
/** The review of a goal whose turn left a job running. */
const beside = reply('{"status":"wait","reason":"a job still runs"}');
const hangs = (request: { signal: AbortSignal }) =>
  new Promise<never>((_, reject) =>
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason),
    ),
  );
/** The full-screen session without a terminal: the real runtimes, store and keys. */
async function terminal(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  { home = scratch(t), workspace = scratch(t) } = {},
) {
  const settings = defaultSettings();
  const model = new ScriptedModel(replies);
  const app = new SessionApp(workspace, home, settings);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ui = app as any;
  // A wait looks after each frame, each event of the runtimes on screen and each request
  const { happened, when } = waits();
  const followed = new Set<AgentRuntime>();
  ui.screen.render = () => {
    const { runtime } = app;
    if (runtime && !followed.has(runtime)) {
      followed.add(runtime);
      runtime.bus.subscribe(happened);
    }
    happened();
  };
  onRequest(model, happened);
  ui.theme.close = () => {};
  app.terminal = {
    platform: 'darwin',
    write: () => {},
    input: () => {},
    kill: () => {},
  };
  // Selected words go nowhere: neither to the clipboard of this machine nor to its terminal
  app.clipboard = new Clipboard({
    env: {},
    run: async () => 0,
    write: () => {},
  });
  await app.attach({ workspace, home, settings, model, headless: true });
  cleanup(t, () => app.close());
  const key = (name: string, char = '') =>
    ui.handle({ type: 'key', key: name, char });
  const type = (text: string): void => {
    for (const char of text) key(char, char);
  };
  const store = app.runtime!.store;
  return {
    app,
    ui,
    model,
    home,
    workspace,
    key,
    type,
    enter: (text: string) => {
      type(text);
      key('enter');
    },
    goal: (id = app.runtime!.session.id) =>
      (id === app.runtime!.session.id ? app.runtime!.store : store).goal(id),
    notices: () => app.state.notices.join('\n'),
    ended: (): boolean => ui.ended,
    when,
    /** How often the screen is drawn while its clock runs so long and nothing happens. */
    drawsIn(ms: number): number {
      let draws = 0;
      ui.requestRender = () => {
        draws++;
        ui.repaint();
      };
      for (let at = 0; at < ms; at += 160) {
        t.mock.timers.tick(160);
        ui.tick();
      }
      delete ui.requestRender;
      return draws;
    },
  };
}

test('ctrl+c in the turn of a goal pauses it, and that press does not count toward leaving', async (t) => {
  const s = await terminal(t, [hangs]);
  s.enter('/goal long work');
  await s.when(() => s.model.requests.length === 1);
  s.key('ctrl+c');
  assert.equal(s.goal()?.pause?.by, 'interrupt');
  await s.when(() => !s.app.runtime!.busy);
  s.key('ctrl+c');
  assert.equal(s.ended(), false, 'the first press that asks to leave');
  assert.match(s.app.state.flash ?? '', /ctrl\+c again to exit/);
  s.key('ctrl+c');
  assert.equal(s.ended(), true);
});
for (const name of ['escape', 'ctrl+c'])
  test(`${name} during a review clears what is typed first, then pauses the goal`, async (t) => {
    const s = await terminal(t, [reply('work'), hangs]);
    s.enter('/goal long work');
    await s.when(() => s.model.requests.length === 2);
    s.type('a draft');
    s.key(name);
    if (name === 'escape') s.key(name);
    assert.equal(s.app.state.draft, '');
    assert.equal(s.goal()?.status, 'active');
    s.key(name);
    assert.equal(s.goal()?.pause?.by, 'interrupt');
    assert.equal(s.ended(), false);
    await rests(s.app.runtime!);
    assert.equal(s.model.requests.length, 2);
  });
test('with words selected by the mouse esc lets go of them first, and the box does not say that it pauses', async (t) => {
  const s = await terminal(t, [reply('work'), hangs]);
  let rows: string[] = [];
  const drawn = s.ui.screen.render;
  s.ui.screen.render = (frame: string[]) => {
    rows = frame.map(stripAnsi);
    drawn();
  };
  s.enter('/goal long work');
  await s.when(() => s.model.requests.length === 2);
  const edge = () => rows.find((row) => row.startsWith('╭'))!;
  s.ui.repaint();
  assert.match(edge(), /esc pauses/);
  const y = rows.findIndex((row) => row.includes('long work'));
  const mouse = (action: string, x: number) =>
    s.ui.handle({ type: 'mouse', action, button: 0, x, y });
  mouse('press', 3);
  mouse('move', 9);
  mouse('release', 9);
  assert.match(edge(), /goal: long work/);
  assert.doesNotMatch(edge(), /esc pauses/);
  s.key('escape');
  assert.equal(s.goal()?.status, 'active');
  assert.match(edge(), /esc pauses/);
  s.key('escape');
  assert.equal(s.goal()?.pause?.by, 'interrupt');
});
test('a signal to interrupt pauses a goal between its turns instead of leaving', async (t) => {
  const s = await terminal(t, [reply('work'), hangs]);
  s.enter('/goal long work');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'review');
  s.ui.signalListener();
  assert.equal(s.goal()?.pause?.by, 'interrupt');
  assert.equal(s.ended(), false);
});
test('a refused goal goes back to the input box as it was typed, and nothing changes', async (t) => {
  const s = await terminal(t, [hangs]);
  s.enter('/goal first work');
  await s.when(() => s.model.requests.length === 1);
  const before = s.goal();
  s.enter('/goal  other work');
  await s.when(() => s.app.state.draft !== '');
  assert.equal(s.app.state.draft, '/goal  other work');
  assert.equal(
    s.app.state.flash,
    'a goal is active · /goal pause or /goal clear first',
  );
  assert.deepEqual(s.goal(), before);
  assert.equal(s.app.runtime!.busy, true);
  s.key('ctrl+u');
  s.enter('/goal pause');
  await s.when(() => s.goal()?.status === 'paused');
  s.enter('/goal other work');
  await s.when(() => s.goal()?.objective === 'other work');
  assert.match(s.notices(), /replaced the paused goal · first work/);
});
test('ctrl+q runs a command for the goal at once instead of keeping it as a message', async (t) => {
  const s = await terminal(t, [hangs]);
  s.enter('/goal first work');
  await s.when(() => s.model.requests.length === 1);
  s.type('/goal other work');
  s.key('ctrl+q');
  await s.when(() => s.app.state.draft !== '');
  assert.equal(s.app.state.draft, '/goal other work');
  assert.match(s.app.state.flash, /^a goal is active/);
  s.key('ctrl+u');
  s.type('/goal pause');
  s.key('ctrl+q');
  await s.when(() => s.goal()?.status === 'paused');
  assert.equal(s.app.runtime!.harness.pendingMessageCount, 0);
  assert.equal(s.goal()?.objective, 'first work');
});
test('in a conversation that another terminal holds, a typed goal stays in the box', async (t) => {
  const first = await terminal(t, [hangs]);
  first.enter('/goal first work');
  await first.when(() => first.model.requests.length === 1);
  const { id } = first.app.runtime!.session;
  const s = await terminal(t, [], first);
  await s.ui.changeSession(id);
  assert.equal(s.app.runtime!.viewOnly, true);
  s.enter('/goal  other work');
  await s.when(() => s.app.state.draft !== '');
  assert.equal(s.app.state.draft, '/goal  other work');
  assert.match(s.app.state.flash, /^view only/);
});
test('what an extension sends as a message does not resume a paused goal', async (t) => {
  const s = await terminal(t, [
    hangs,
    {
      ...reply(''),
      message: {
        ...reply('').message,
        tool_calls: [{ id: 'g', name: 'goal', args: { action: 'resume' } }],
      },
    },
    reply('it stays paused'),
  ]);
  s.enter('/goal long work');
  await s.when(() => s.model.requests.length === 1);
  s.key('escape');
  await s.when(() => !s.app.runtime!.busy);
  await s.ui.commandHost().send('go on with the goal', true);
  assert.equal(s.model.requests.length, 3);
  assert.equal(s.goal()?.status, 'paused');
});
test('/new removes the goal of the conversation it leaves; going back to another one pauses the goal of this one', async (t) => {
  const s = await terminal(t, [hangs, hangs]);
  s.enter('/goal first work');
  s.enter('/loop 5m check');
  await s.when(() => s.model.requests.length === 1);
  const first = s.app.runtime!;
  s.enter('/new');
  await s.when(() => s.app.runtime !== first);
  await s.when(() => !first.busy);
  assert.equal(first.store.goal(first.session.id), undefined);
  assert.equal(first.hasSessionAutomation, false);

  s.enter('/goal second work');
  await s.when(() => s.model.requests.length === 2);
  const second = s.app.runtime!;
  s.enter('/continue');
  await s.when(() => s.app.runtime === first);
  await s.when(() => !second.busy);
  assert.equal(second.store.goal(second.session.id)?.pause?.by, 'switched');
  await rests(second);
  await rests(first);
  assert.equal(s.model.requests.length, 2, 'neither goes on unseen');
});
test('/new says in both conversations what went, and a job of that goal starts no turn in the one that was left', async (t) => {
  const ends: (() => void)[] = [];
  const s = await terminal(t, [
    () => {
      ends.push(job(s.app.runtime!, 'part 1'));
      return Promise.resolve(reply('part 1 runs'));
    },
    beside,
    reply('hello'),
  ]);
  s.enter('/goal run the parts');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'jobs');
  s.enter('/loop 5m look at the queue');
  await s.when(() => s.app.runtime!.automationView().loops.length === 1);
  const first = s.app.runtime!;
  s.enter('/new');
  await s.when(() => /New session/.test(s.notices()));
  assert.match(s.notices(), /goal cleared · run the parts\nstopped 1 loop$/);
  const asked = s.model.requests.length;
  ends[0]!();
  await s.when(() => first.jobs.hasNotices(first.session.id, true));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  for (let tick = 0; tick < 5; tick++) s.ui.tick();
  await rests(first);
  assert.equal(s.model.requests.length, asked);
  t.mock.timers.reset();
  s.enter('/continue');
  await s.when(() => s.app.runtime === first);
  assert.match(s.notices(), /goal cleared · run the parts/);
  assert.match(s.notices(), /stopped loop \w{8}/);
});
test('/goal clear leaves the end of a job to the next message of the person', async (t) => {
  const ends: (() => void)[] = [];
  const s = await terminal(t, [
    () => {
      ends.push(job(s.app.runtime!, 'part 1'));
      return Promise.resolve(reply('part 1 runs'));
    },
    beside,
  ]);
  s.enter('/goal run the parts');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'jobs');
  s.enter('/goal clear');
  await s.when(() => /goal cleared · run the parts/.test(s.notices()));
  const ticking = setInterval(() => s.ui.tick(), 20);
  cleanup(t, () => clearInterval(ticking));
  ends[0]!();
  await s.when(() => /part 1 .*waits for your message/.test(s.notices()));
  assert.equal(s.model.requests.length, 2);
});
test('what is typed after /new, before its session is there, goes to that one', async (t) => {
  const s = await terminal(t, [reply('hello'), hangs]);
  await s.app.submit('hi');
  const first = s.app.runtime!;
  const entered = gate(),
    release = gate();
  cleanup(t, () => release.resolve());
  const create = s.ui.createRuntime.bind(s.app);
  s.ui.createRuntime = (...args: unknown[]) => {
    const runtime = create(...args);
    const initialize = runtime.initialize.bind(runtime);
    runtime.initialize = async () => {
      entered.resolve();
      await release.promise;
      return initialize();
    };
    return runtime;
  };
  s.enter('/new');
  await entered.promise;
  s.enter('/goal write the notes');
  await rests(first);
  assert.equal(first.store.goal(first.session.id), undefined);
  assert.match(s.app.state.flash ?? '', /goes to the new session/);
  release.resolve();
  await s.when(() => s.app.runtime !== first && !!s.goal());
  assert.equal(s.goal()?.objective, 'write the notes');
  assert.equal(first.store.goal(first.session.id), undefined);
});
test('a copy of a conversation has no goal, and the one it was made from is paused', async (t) => {
  const s = await terminal(t, [reply('hello'), reply('work'), hangs]);
  await s.app.submit('hi');
  s.enter('/goal some work');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'review');
  const first = s.app.runtime!;
  s.enter('/clone');
  await s.when(() => s.app.runtime !== first);
  assert.equal(s.goal(), undefined);
  assert.equal(first.store.goal(first.session.id)?.pause?.by, 'switched');
});

test('a goal in a review is drawn once a second, a paused one and a loop that waits not at all', async (t) => {
  const s = await terminal(t, [reply('work'), hangs]);
  s.enter('/goal long work');
  await s.when(() => s.model.requests.length === 2);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const draws = s.drawsIn(16_000);
  assert.ok(draws >= 15 && draws <= 17, `${draws} draws in 16 seconds`);
  s.key('escape');
  assert.equal(s.drawsIn(16_000), 0, 'its clock stands');
});
test('a loop that waits for its next run does not redraw the screen', async (t) => {
  const s = await terminal(t, [reply('the build is green')]);
  s.enter('/loop 5m check the build');
  await s.when(() => {
    const [loop] = s.app.runtime!.automationView().loops;
    return loop?.phase === 'waiting' && loop.next > Date.now();
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal(s.drawsIn(16_000), 0);
});
test('while a goal waits for a job the screen is drawn as the lamps blink, not faster', async (t) => {
  const s = await terminal(t, [
    () => {
      job(s.app.runtime!, 'the build');
      return Promise.resolve(reply('it runs'));
    },
    beside,
  ]);
  s.enter('/goal long work');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'jobs');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const draws = s.drawsIn(16_000);
  // A lamp turns every 575 ms, and the clock moves with it
  assert.ok(draws >= 27 && draws <= 29, `${draws} draws in 16 seconds`);
});
test('/jobs lists the goal and the loops above the jobs; ctrl+k pauses the goal and stops a loop, after asking', async (t) => {
  const s = await terminal(t, [
    () => {
      job(s.app.runtime!, 'the build');
      return Promise.resolve(reply('it runs'));
    },
    beside,
    reply('nothing yet'),
  ]);
  s.enter('/goal long work');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'jobs');
  s.enter('/loop 5m look at the queue');
  await s.when(() => {
    const [loop] = s.app.runtime!.automationView().loops;
    return loop?.phase === 'waiting' && loop.next > Date.now();
  });
  s.enter('/jobs');
  await s.when(() => s.app.state.picker !== undefined);
  const list = s.app.state.picker!;
  const rows = () => list.items.map(({ label, meta }) => `${label} | ${meta}`);
  assert.match(rows()[0]!, /^goal long work \| active/);
  assert.match(
    rows()[1]!,
    /^loop \w{8} look at the queue \| next run [\d: -]+ · every 5m$/,
  );
  assert.match(rows()[2]!, /^j1 the build \| running · \d+s$/);

  // esc keeps it, enter pauses it; the goal's job goes on
  s.key('ctrl+k');
  await s.when(() => list.asking);
  s.key('escape');
  assert.equal(s.goal()?.status, 'active');
  s.key('ctrl+k');
  await s.when(() => list.asking);
  s.key('enter');
  await s.when(() => s.goal()?.status === 'paused');
  assert.equal(s.goal()?.pause?.by, 'user');
  assert.match(rows()[0]!, /^goal long work \| paused/);
  assert.equal(s.app.runtime!.jobs.get('j1')?.status, 'running');
  // Again it changes nothing, and says what removes a goal
  s.key('ctrl+k');
  await s.when(() => !!s.app.state.flash);
  assert.equal(list.asking, false);
  assert.match(s.app.state.flash ?? '', /\/goal clear removes it/);

  s.key('down');
  s.key('ctrl+k');
  await s.when(() => list.asking);
  s.key('enter');
  await s.when(() => s.app.runtime!.automationView().loops.length === 0);
  assert.equal(rows().length, 2);
  assert.match(s.notices(), /stopped loop \w{8}/);

  // enter on the goal, which is marked now, says how it stands
  s.key('enter');
  await s.when(() => /\/goal resume · \/goal edit/.test(s.notices()));
  assert.equal(s.app.state.picker, undefined);
});
test('an open /jobs list says at once that the goal was paused, with no job to follow', async (t) => {
  const s = await terminal(t, [reply('done'), hangs]);
  s.enter('/goal long work');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'review');
  s.enter('/jobs');
  await s.when(() => s.app.state.picker !== undefined);
  const list = s.app.state.picker!;
  assert.match(list.items[0]!.meta!, /^active/);
  s.app.runtime!.giveUpGoal('the key is missing');
  assert.match(list.items[0]!.meta!, /^paused/);
});
test('a long title in /jobs is cut, so that every row shows how it stands, and the search finds all of it', async (t) => {
  const s = await terminal(t, [hangs]);
  s.enter(`/goal ${'port the parser '.repeat(2)}and the printer`);
  await s.when(() => s.model.requests.length === 1);
  s.enter(`/loop 5m ${'look at the queue '.repeat(8)}then sum up`);
  s.enter('/jobs');
  await s.when(() => s.app.state.picker !== undefined);
  const list = s.app.state.picker!;
  const [first, second] = list.items;
  assert.ok(first!.label.length + first!.meta!.length <= 80);
  assert.match(second!.label, /…$/);
  assert.ok(second!.label.length + second!.meta!.length + 5 <= 80);
  s.type('sum up');
  assert.deepEqual(
    list.matches().map((item) => item.key),
    [second!.key],
  );
});
test('after esc a job that ends says that it waits, but not while a goal reads its notice by itself', async (t) => {
  const s = await terminal(t, [
    hangs,
    () => {
      ends.push(job(s.app.runtime!, 'the build'));
      return Promise.resolve(reply('it runs'));
    },
    beside,
    reply('the build is done'),
    hangs,
  ]);
  const ends: (() => void)[] = [];
  s.enter('/goal long work');
  await s.when(() => s.model.requests.length === 1);
  // This stops the turn, and jobs that end from here on start none by themselves
  s.key('escape');
  await s.when(() => !s.app.runtime!.busy);
  s.enter('/goal resume');
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'jobs');
  ends[0]!();
  const { jobs, session } = s.app.runtime!;
  await s.when(() => jobs.hasNotices(session.id, true));
  const ticking = setInterval(() => s.ui.tick(), 20);
  cleanup(t, () => clearInterval(ticking));
  await s.when(() => s.model.requests.length >= 4);
  assert.ok(
    s.model.requests[3]!.messages.some((m) => m.internal === 'job_notice'),
  );
  assert.doesNotMatch(s.notices(), /waits for your message/);

  // Paused, nothing reads them before the person writes
  await s.when(() => s.app.runtime!.automationView().goal?.doing === 'review');
  const end = job(s.app.runtime!, 'the upload');
  s.key('escape');
  end();
  await s.when(() => /the upload .*waits for your message/.test(s.notices()));
});
test('the list of loops gives the next run on this clock, as the line above the input box does', () => {
  const now = Date.now();
  const due = now + 5 * 60_000;
  const time = new Date(due);
  const shown = [time.getHours(), time.getMinutes()]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
  const text = automationText({
    kind: 'loops',
    loops: [
      { id: 'a', prompt: 'look', interval: '5m', due },
      { id: 'b', prompt: 'check', due: now - 1 },
    ],
  });
  assert.match(
    text,
    new RegExp(
      `^a · 5m · next run (\\d\\d-\\d\\d )?${shown} · look\nb · adaptive · due now · check$`,
    ),
  );
});
test('the row of a goal the model changed has no text meant for the model; a refusal is shown', async (t) => {
  const act = (id: string, args: Record<string, unknown>) => ({
    message: {
      id: crypto.randomUUID(),
      role: 'assistant' as const,
      content: '',
      tool_calls: [{ id, name: 'goal', args }],
    },
    usage: emptyUsage(),
  });
  const s = await terminal(t, [
    hangs,
    act('a', { action: 'pause' }),
    act('b', { action: 'edit', objective: 'other work' }),
    reply('changed'),
  ]);
  let rows: string[] = [];
  s.ui.screen.render = (drawn: string[]) => {
    rows = drawn.map(stripAnsi);
  };
  s.enter('/goal long work');
  await s.when(() => s.model.requests.length === 1);
  s.key('escape');
  await s.when(() => !s.app.runtime!.busy);
  await s.app.submit('make it other work');
  s.ui.repaint();
  const text = rows.join('\n');
  assert.match(text, /Goal\(pause\)\s+⎿ .*there is no active goal to pause/);
  assert.match(text, /Goal\(edit\)\s+goal changed by the model · other work/);
  assert.doesNotMatch(text, /call goal with resume/);
});
/** Another Circle takes the conversation: its lock is not this one's any more. */
function takenOver(home: string, id: string): () => void {
  const path = join(
    home,
    'session-locks',
    createHash('sha256').update(id).digest('hex'),
  );
  rmdirSync(path + '.lock');
  mkdirSync(path + '.lock');
  writeFileSync(path + '.owner', JSON.stringify({ mark: 'another', pid: 1 }));
  return () => {
    rmSync(path + '.owner');
    rmdirSync(path + '.lock');
  };
}
test('after a sleep a goal keeps its conversation when another Circle starts; one that takes it over is told of, keeps what is typed, and the goal goes on when it leaves', async (t) => {
  const s = await terminal(t, [reply('it runs'), beside, hangs]);
  const first = s.app.runtime!;
  const { id } = first.session;
  job(first, 'pressure test');
  s.enter('/goal run every part');
  await s.when(() => first.automationView().goal?.waits !== undefined);
  // The computer slept for a minute, and another Circle opens the history before the lock is renewed
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  new CheckpointStore(s.home).close();
  t.mock.timers.reset();
  assert.ok(
    readdirSync(join(s.home, 'session-locks')).some((f) => f.endsWith('.lock')),
    'the lock is still there',
  );
  const leave = takenOver(s.home, id);
  // Noticed at the next renewal of the lock, at most 5 seconds later
  await until(() => first.viewOnly, { timeout: 9000 });
  assert.match(
    s.notices(),
    /✖ another Circle took this conversation over · its turn and its background jobs stopped here/,
  );
  await until(() => !first.jobs.list().some((j) => j.status === 'running'));
  s.ui.tick();
  assert.equal(s.app.runtime, first, 'the other one still has it');
  s.enter('are you there?');
  await s.when(() => s.app.state.draft === 'are you there?');
  assert.match(s.notices(), /view only, the draft stays/);
  leave();
  s.ui.tick();
  // Typed while it opens again: it is for this conversation
  s.type(' yes');
  await until(() => Boolean(s.app.runtime) && s.app.runtime !== first, {
    timeout: 5000,
  });
  await until(() => s.goal()?.status === 'active');
  assert.equal(s.app.runtime!.session.id, id);
  assert.equal(s.app.runtime!.viewOnly, false);
  assert.equal(s.app.state.draft, 'are you there? yes');
  assert.match(s.notices(), /this session is writable again/);
  await until(() => s.model.requests.length === 3);
  s.ui.composer.clear();
  await s.app.runtime!.harness.cancel();
});
test('what is typed while /new still opens the new conversation is in the new box, also in the middle of a word', async (t) => {
  const s = await terminal(t, [reply('ok'), hangs]);
  const first = s.app.runtime!;
  const old = s.ui.view;
  // The next one takes its time, as one with an MCP server does
  const opened = gate();
  const real = AgentRuntime.prototype.initialize;
  t.mock.method(
    AgentRuntime.prototype,
    'initialize',
    async function (this: AgentRuntime) {
      if (this !== first) await opened.promise;
      return real.call(this);
    },
  );
  s.enter('/new');
  const paste = 'line\n'.repeat(12);
  s.type('/goal write the notes ');
  s.ui.handle({ type: 'paste', text: paste });
  s.type(' and the rel');
  assert.equal(s.app.runtime, first);
  opened.resolve();
  await s.when(() => s.app.runtime !== first);
  s.type('ease');
  assert.match(
    s.app.state.draft,
    /^\/goal write the notes \[Pasted text #1 \+12 lines\] and the release$/,
  );
  assert.equal(old.state.draft, '');
  s.key('enter');
  await s.when(() => s.goal()?.status === 'active');
  assert.equal(s.goal()?.objective, `write the notes ${paste} and the release`);
});

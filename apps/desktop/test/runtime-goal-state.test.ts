import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeController } from '../src/runtime-controller.ts';
import { afterRuntime } from '../src/goal-state.ts';
import { attention } from '../src/attention.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import { AgentRuntime } from '../../../src/runtime.ts';
import { CheckpointStore } from '../../../src/checkpoint_store.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
} from '../../../src/types.ts';
import type {
  RuntimeCommand,
  RuntimeCommandName,
  RuntimeUpdate,
} from '../src/runtime-protocol.ts';
import { LiveRuntime } from '../../workbench/src/model/live.ts';
import type { Session } from '../../workbench/src/model/types.ts';
import type { DesktopBridge } from '../src/contracts.ts';
import { patience } from './helpers/patience.mjs';

// What the window is told of the goal and the loops of the conversation on screen: after each
// thing that changes them, in a publication of its own accord, and never for the clock.
const say = (
  content: string,
  tool_calls?: Message['tool_calls'],
  tokens = 3,
): ModelResponse => ({
  message: { id: randomUUID(), role: 'assistant', content, tool_calls },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 0 },
});
const verdict = (status: string) =>
  say(JSON.stringify({ status, reason: 'as shown' }));
const hangs = (request: ModelRequest) =>
  new Promise<never>((_, reject) =>
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason),
    ),
  );
const byModel = (args: Record<string, unknown>) =>
  say('', [{ id: randomUUID(), name: 'goal', args }]);

type Replies = ConstructorParameters<typeof ScriptedModel>[0];
async function world(
  t: TestContext,
  replies: Replies,
  given: { root?: string; model?: ScriptedModel; cutGoals?: string[] } = {},
) {
  const root =
    given.root ?? (await mkdtemp(join(tmpdir(), 'circle-goal-state-')));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  if (!given.root) {
    await mkdir(home);
    await mkdir(join(workspace, '.git'), { recursive: true });
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    t.after(() => rm(root, { recursive: true, force: true }));
  }
  const model = given.model ?? new ScriptedModel(replies);
  const updates: RuntimeUpdate[] = [];
  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model,
    cutGoals: given.cutGoals,
    emit: (update) => updates.push(update),
  });
  t.after(() => controller.close());
  /** The conversation on screen as the window has it: from the last publication, not asked for. */
  const shown = (): Session => {
    const { sessions, activeSessionId } = updates.at(-1)!.snapshot;
    return sessions.find((row) => row.id === activeSessionId)!;
  };
  const call = (
    name: RuntimeCommandName,
    payload: Record<string, unknown> = {},
  ) =>
    controller.dispatch({
      id: randomUUID(),
      name,
      payload,
      sessionId: shown()?.id ?? controller.snapshot().activeSessionId,
    });
  const goal = async (args: string, more: Record<string, unknown> = {}) => {
    const reply = await call('session-automation', {
      name: 'goal',
      args,
      ...more,
    });
    return reply.ok ? undefined : reply.error;
  };
  const when = async (check: () => boolean, what: string) => {
    const end = Date.now() + patience(8000);
    while (!check()) {
      if (Date.now() > end)
        throw Error(
          `timed out: ${what} · ${JSON.stringify(shown().goal)} · ${model.requests.length} requests`,
        );
      await delay(5);
    }
  };
  controller.publish();
  return {
    root,
    home,
    workspace,
    model,
    updates,
    controller,
    shown,
    call,
    goal,
    when,
  };
}

test('set, paused, resumed, edited and cleared: the window has each at once, with a clock that needs no word', async (t) => {
  const f = await world(t, [hangs, hangs]);
  assert.equal(f.shown().goal, undefined);
  const from = Date.now();
  assert.equal(await f.goal('--budget 5000 port the parser'), undefined);
  const set = f.shown().goal!;
  assert.deepEqual(
    { ...set, id: '', since: 0, ms: 0 },
    {
      id: '',
      objective: 'port the parser',
      title: 'port the parser',
      status: 'active',
      budget: 5000,
      since: 0,
      ms: 0,
    },
    'and nothing more than the card needs: no tokens, no turns',
  );
  assert.ok(set.since! >= from && set.since! <= Date.now());
  await f.when(() => f.model.requests.length === 1, 'the goal is at work');
  await f.when(() => f.shown().state === 'waiting', 'the turn shows');
  // The model is silent, and so is the runtime: the window counts the seconds by itself
  const published = f.updates.length;
  await delay(1_300);
  assert.equal(f.updates.length, published);
  assert.ok(Math.abs(f.shown().goal!.since! - set.since!) < 50);

  assert.equal(await f.goal('pause'), undefined);
  const paused = f.shown().goal!;
  assert.equal(paused.status, 'paused');
  assert.deepEqual(paused.pause, { by: 'user', reason: 'you paused it' });
  assert.ok(paused.ms! >= 1_300 && paused.since === undefined);
  await f.when(() => f.shown().state === 'idle', 'its turn stops with it');
  assert.equal(
    await f.goal('edit --budget 9000 -- --port the printer'),
    undefined,
  );
  assert.equal(f.shown().goal!.objective, '--port the printer');
  assert.equal(f.shown().goal!.budget, 9000);
  assert.equal(f.shown().goal!.status, 'paused');
  assert.equal(await f.goal('resume'), undefined);
  const resumed = f.shown().goal!;
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.pause, undefined);
  assert.ok(Date.now() - resumed.since! >= 1_300, 'the time goes on');
  await f.when(() => f.model.requests.length === 2, 'it goes on');
  assert.match(
    f.model.requests[1]!.messages.at(-1)!.content,
    /^Work toward this goal: --port the printer/,
  );
  assert.equal(await f.goal('clear'), undefined);
  assert.equal(f.shown().goal, undefined);
  await f.when(() => f.shown().state === 'idle', 'its turn stops with it');
  assert.equal(f.model.requests.length, 2);
});

test('text pasted after /goal and files beside the box go to the model with the goal, and stay in the box where they cannot', async (t) => {
  const f = await world(t, [say('first part'), verdict('continue'), hangs]);
  const window = new LiveRuntime(
    {
      onRuntime: () => () => {},
      runtimeState: async () => f.updates.at(-1)!,
      runtimeCommand: (command: RuntimeCommand) =>
        f.controller.dispatch(command),
    } as unknown as DesktopBridge,
    f.updates.at(-1)!,
  );
  const id = f.shown().id;
  const box = () => {
    const { draft, attachments } = window
      .getSnapshot()
      .sessions.find((row) => row.id === id)!;
    return { draft, attachments };
  };
  const steps = ['run them in turn:', '1. A', '2. B', '3. both'].join('\n');
  const mark = '[pasted text 1 · 4 lines]';
  const paste = { id: 'p', name: mark, kind: 'paste' as const, content: steps };
  const file = {
    id: 'f',
    name: 'plan.md',
    kind: 'file' as const,
    content: 'the plan',
  };
  const picture = {
    id: 'i',
    name: 'rack.png',
    kind: 'image' as const,
    mime: 'image/png',
    content:
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  };
  // A loop has no first turn to give them with
  const loop = { draft: `/loop 5m ${mark}`, attachments: [paste, file] };
  window.updateSessionView(id, loop);
  assert.match((await window.send()).notice!, /plan\.md/);
  assert.deepEqual(box(), loop);

  window.updateSessionView(id, {
    draft: `/goal ${mark}`,
    attachments: [paste, file, picture],
  });
  await window.send();
  assert.deepEqual(box(), { draft: '', attachments: [] });
  await f.when(() => f.model.requests.length === 3, 'the second turn');
  assert.equal(f.shown().goal!.objective, steps);
  const given = f.model.requests[2]!.messages.filter(
    ({ internal }) => internal === 'goal',
  );
  assert.deepEqual(
    given.map(({ content, attachments = [] }) => [
      content.includes(steps),
      content.includes('the plan'),
      attachments.length,
    ]),
    [
      [true, true, 1],
      [true, false, 0],
    ],
    'the files once',
  );
});

test('a goal is paused during its review, and what a card sends for another goal is refused', async (t) => {
  const f = await world(t, [
    say('did some'),
    hangs,
    say('done'),
    verdict('complete'),
  ]);
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 2, 'the review runs');
  assert.equal(f.shown().state, 'idle', 'between its turns');
  const { id, objective } = f.shown().goal!;
  for (const other of [
    { id: 'other', objective },
    { id, objective: 'another text' },
    { id, objective, budget: 1 },
  ])
    assert.equal(
      await f.goal('clear', { goal: other }),
      'the goal has changed meanwhile',
    );
  assert.equal(f.shown().goal!.status, 'active');
  assert.equal(await f.goal('pause', { goal: { id, objective } }), undefined);
  assert.equal(f.shown().goal!.status, 'paused');
  await delay(50);
  assert.equal(f.model.requests.length, 2, 'nothing goes on with it');
  assert.equal(
    await f.goal('edit -- port the printer', { goal: { id, objective } }),
    undefined,
  );
  assert.equal(
    await f.goal('edit -- over it', { goal: { id, objective } }),
    'the goal has changed meanwhile',
  );
  assert.equal(f.shown().goal!.objective, 'port the printer');
  await f.goal('resume');
  // It ends by itself: no card any more
  await f.when(() => f.shown().goal === undefined, 'the goal ends');
  assert.equal(f.model.requests.length, 4);
});

test('a failed request, a spent budget and esc pause it with their reasons', async (t) => {
  const f = await world(t, [
    async () => {
      throw Error('400 this model does not exist');
    },
    say('a long answer', undefined, 80),
    verdict('continue'),
    say('last words'),
    hangs,
  ]);
  await f.goal('port the parser');
  await f.when(() => f.shown().goal?.status === 'paused', 'the failure');
  assert.equal(f.shown().goal!.pause!.by, 'error');
  assert.match(f.shown().goal!.pause!.reason, /this model does not exist/);
  await f.goal('edit --budget 50');
  await f.goal('resume');
  await f.when(
    () => f.shown().goal?.pause?.by === 'budget',
    'the budget is spent',
  );
  assert.equal(f.shown().goal!.outOfBudget, true);
  assert.match((await f.goal('resume'))!, /out of budget/);
  await f.when(() => f.shown().state === 'idle', 'the last request is over');
  await f.goal('edit --budget 5000');
  assert.equal(f.shown().goal!.outOfBudget, undefined);
  assert.equal(f.shown().goal!.budget, 5000);
  const before = f.model.requests.length;
  await f.goal('resume');
  await f.when(() => f.model.requests.length > before, 'it goes on');
  await f.call('abort');
  await f.when(() => f.shown().goal?.status === 'paused', 'esc');
  assert.deepEqual(f.shown().goal!.pause, {
    by: 'interrupt',
    reason: 'you stopped it',
  });
});

test('what waits in the queue when a turn is stopped is sent next, one turn each, and the goal stays paused', async (t) => {
  const f = await world(t, [
    hangs,
    say('noted'),
    say('that too'),
    verdict('continue'),
    hangs,
  ]);
  await f.goal('run every part');
  await f.when(() => f.model.requests.length === 1, 'the turn');
  for (const text of ['skip device B', 'and device C'])
    assert.equal((await f.call('prompt', { text })).ok, true);
  await f.when(() => f.shown().queue.length === 2, 'both wait');
  assert.equal((await f.call('abort')).ok, true);
  await f.when(
    () => f.model.requests.length === 3 && f.shown().state === 'idle',
    'both are answered',
  );
  assert.deepEqual(
    f.model.requests
      .slice(1)
      .map(({ messages }) =>
        messages.findLast(({ role, internal }) => role === 'user' && !internal),
      )
      .map((message) => message!.content),
    ['skip device B', 'and device C'],
  );
  assert.equal(f.shown().queue.length, 0);
  assert.equal(f.shown().goal?.status, 'paused');
});

test('the model pauses, changes and resumes it at a request, and the window follows', async (t) => {
  const f = await world(t, [
    hangs,
    byModel({ action: 'edit', objective: 'port the printer' }),
    byModel({ action: 'resume' }),
    byModel({ action: 'pause' }),
    say('it waits now'),
  ]);
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 1, 'the goal is at work');
  await f.goal('pause');
  await f.when(() => f.shown().state === 'idle', 'the turn stops');
  await f.call('prompt', { text: 'make it the printer, go on, and wait' });
  await f.when(() => f.model.requests.length === 5, 'the model acted');
  await f.when(() => f.shown().state === 'idle', 'the turn ends');
  const seen = f.updates
    .map(({ snapshot }) => snapshot.sessions[0]!.goal)
    .filter((goal) => goal !== undefined)
    .map((goal) => `${goal.status} · ${goal.objective}`)
    .filter((line, index, all) => line !== all[index - 1]);
  assert.deepEqual(seen, [
    'active · port the parser',
    'paused · port the parser',
    'paused · port the printer',
    'active · port the printer',
    'paused · port the printer',
  ]);
  assert.equal(f.shown().goal!.pause!.by, 'model');
});

test('the few words for a long goal come later, and the window gets them', async (t) => {
  const text =
    'Move the parser to the new API: list every caller of the old one first, then replace them one by one and keep the messages';
  const asked: ((title: string) => void)[] = [];
  let title: string | undefined;
  class Named extends ScriptedModel {
    sideRequests = true;
    override async complete(request: ModelRequest) {
      // The one request that asks for a title gives no tools
      if (request.tools.length) return super.complete(request);
      return say(
        title ?? (await new Promise<string>((done) => asked.push(done))),
      );
    }
  }
  const f = await world(t, [], { model: new Named([hangs]) });
  await f.goal(text);
  assert.equal(f.shown().goal!.title, '');
  assert.equal(f.shown().goal!.objective, text);
  await f.when(() => f.model.requests.length === 1, 'the goal is at work');
  await f.when(() => asked.length > 0, 'the title is asked for');
  title = 'Port the parser';
  for (const name of asked) name(title);
  await f.when(() => f.shown().goal!.title !== '', 'the title');
  assert.equal(f.shown().goal!.title, 'Port the parser');
  assert.equal(f.shown().goal!.status, 'active');
});

test('another conversation has its own, /new takes it away, and a new runtime finds it paused', async (t) => {
  const f = await world(t, [say('hello'), hangs, hangs]);
  await f.call('prompt', { text: 'hi there' });
  await f.when(
    () => f.model.requests.length === 1 && f.shown().state === 'idle',
    'the answer',
  );
  const first = f.shown().id;
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 2, 'the goal is at work');
  await f.call('new-session');
  assert.notEqual(f.shown().id, first);
  assert.equal(f.shown().goal, undefined);
  await f.call('select-session', { id: first });
  assert.equal(f.shown().goal!.status, 'active', 'it went on meanwhile');
  await f.call('new-session', { leaves: first });
  assert.equal(f.shown().goal, undefined);
  await f.call('select-session', { id: first });
  assert.equal(f.shown().goal, undefined, '/new took it away');
  await f.goal('port the printer');
  await f.when(() => f.model.requests.length === 3, 'the next goal is at work');
  // The runtime dies: nothing was said to the store
  const store = new CheckpointStore(f.home);
  const active = store.goal(first)!;
  assert.equal(active.status, 'active');
  await delay(50);
  f.controller.publish();
  const stopped = afterRuntime(f.shown(), 'crashed').goal;
  await f.controller.close();
  store.setGoal(first, active);
  store.close();
  const again = await world(t, [], { root: f.root });
  assert.equal(again.shown().id, first);
  assert.equal(again.shown().goal!.status, 'paused');
  assert.equal(again.shown().goal!.pause!.by, 'crashed');
  assert.equal(again.shown().goal!.objective, 'port the printer');
  assert.deepEqual(
    stopped,
    again.shown().goal,
    'and until then the window showed the same, its time too',
  );
});

test('a goal goes on by itself, once, where the desktop started the stopped runtime again, and the conversation says so', async (t) => {
  const f = await world(t, [say('hello'), hangs]);
  await f.call('prompt', { text: 'hi there' });
  await f.when(
    () => f.model.requests.length === 1 && f.shown().state === 'idle',
    'the first turn is over',
  );
  const id = f.shown().id;
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 2, 'the goal is at work');
  const store = new CheckpointStore(f.home);
  const active = store.goal(id)!;
  await f.controller.close();
  const said = (one: typeof f) =>
    one
      .shown()
      .messages.filter((row) => row.automationNotice)
      .map((row) => row.text);
  const opens = async (cutGoals: string[] | undefined, killed = true) => {
    if (killed) store.setGoal(id, active);
    const model = new ScriptedModel([hangs]);
    const one = await world(t, [], { root: f.root, model, cutGoals });
    await one.controller.initialize();
    return one;
  };
  // Started by the person: it stays paused
  const mine = await opens(undefined);
  assert.equal(mine.shown().goal!.pause!.by, 'crashed');
  assert.deepEqual(said(mine), []);
  await mine.controller.close();
  // Another conversation's goal was cut
  const other = await opens(['another']);
  assert.equal(other.shown().goal!.status, 'paused');
  await other.controller.close();
  const again = await opens([id]);
  await again.when(() => again.model.requests.length === 1, 'it goes on');
  assert.equal(again.shown().goal!.status, 'active');
  assert.deepEqual(said(again), [
    'Circle ended unexpectedly and started again · the goal goes on',
  ]);
  // Once: what pauses it from here on holds
  await again.goal('pause');
  await again.call('new-session');
  await again.call('select-session', { id });
  assert.equal(again.shown().goal!.pause!.by, 'user');
  await again.controller.close();
  // One that the person had paused, or that ended with the application, is not among them
  const closed = await opens([id], false);
  assert.equal(closed.shown().goal!.pause!.by, 'user');
  assert.equal(closed.model.requests.length, 0);
  await closed.controller.close();
  store.close();
});

test('goals at work in conversations that are not on screen go on as well after a crash, each with its line', async (t) => {
  const f = await world(t, [hangs, hangs, say('hello')]);
  const first = f.shown().id;
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 1, 'the first is at work');
  await f.call('new-session');
  const second = f.shown().id;
  await f.goal('port the printer');
  await f.when(() => f.model.requests.length === 2, 'the second too');
  await f.call('new-session');
  const third = f.shown().id;
  await f.call('prompt', { text: 'hi there' });
  await f.when(
    () => f.model.requests.length === 3 && f.shown().state === 'idle',
    'and one without a goal is on screen',
  );
  // What the application has when the runtime is gone
  const { goalsAtWork } = f.updates.at(-1)!.snapshot;
  assert.deepEqual([...goalsAtWork!].sort(), [first, second].sort());
  const store = new CheckpointStore(f.home);
  t.after(() => store.close());
  const active = [first, second].map((id) => [id, store.goal(id)!] as const);
  await f.controller.close();
  for (const [id, goal] of active) store.setGoal(id, goal);

  const model = new ScriptedModel([hangs, hangs]);
  const again = await world(t, [], {
    root: f.root,
    model,
    cutGoals: goalsAtWork,
  });
  assert.equal(again.controller.snapshot().working, true, 'they are about to');
  await again.controller.initialize();
  await again.when(() => model.requests.length === 2, 'both go on');
  assert.equal(again.shown().id, third, 'the one on screen stays there');
  for (const [id, { objective }] of active) {
    await again.call('select-session', { id });
    assert.equal(again.shown().goal!.status, 'active');
    assert.equal(again.shown().goal!.objective, objective);
    assert.deepEqual(
      again
        .shown()
        .messages.filter((row) => row.automationNotice)
        .map((row) => row.text),
      ['Circle ended unexpectedly and started again · the goal goes on'],
    );
  }
  assert.equal(model.requests.length, 2, 'once');
});

test('a conversation that opens where the one on screen was deleted has its paused goal, and keeps it once it was resumed', async (t) => {
  const f = await world(t, [say('hello'), hangs, say('hello again'), hangs]);
  await f.call('prompt', { text: 'hi there' });
  await f.when(
    () => f.model.requests.length === 1 && f.shown().state === 'idle',
    'the answer',
  );
  const first = f.shown().id;
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 2, 'the goal is at work');
  await f.goal('pause');
  await f.when(() => f.shown().state === 'idle', 'its turn has stopped');
  await f.call('new-session');
  const second = f.shown().id;
  await f.call('prompt', { text: 'hi here' });
  await f.when(
    () => f.model.requests.length === 3 && f.shown().state === 'idle',
    'the other answer',
  );
  await f.call('delete-session', { id: second });
  await f.when(() => f.shown().id === first, 'the first one opens');
  await f.when(() => f.shown().goal?.status === 'paused', 'its goal is there');
  await f.goal('resume');
  await f.when(() => f.model.requests.length === 4, 'the goal goes on');
  await f.goal('pause');
  await f.when(
    () => f.shown().state === 'idle' && f.shown().goal?.status === 'paused',
    'the goal is still there',
  );
});

test('a conversation that another Circle drives shows no goal, and shows it paused once that one is gone', async (t) => {
  const f = await world(t, []);
  const other = new AgentRuntime({
    home: f.home,
    workspace: f.workspace,
    settings: defaultSettings(),
    model: new ScriptedModel([say('hello'), hangs]),
    headless: true,
  });
  let open = true;
  t.after(() => (open ? other.close() : undefined));
  await other.harness.run('hi there');
  other.sessionAutomation('goal', 'set in the terminal');
  await f.call('select-session', { id: other.session.id });
  assert.equal(f.shown().id, other.session.id);
  assert.equal(f.shown().occupied, true);
  assert.equal(f.shown().goal, undefined, 'the record says nothing about now');
  await other.close();
  open = false;
  f.controller.publish();
  assert.equal(f.shown().goal!.status, 'paused');
  assert.equal(f.shown().goal!.objective, 'set in the terminal');
  assert.equal(await f.goal('edit -- and changed here'), undefined);
  assert.equal(f.shown().goal!.objective, 'and changed here');
});

test('a goal that was paused before its first message keeps its conversation in view, and no other work is put into it', async (t) => {
  const f = await world(t, [hangs]);
  const slow = t.mock.method(
    AgentRuntime.prototype,
    'initialize',
    () => new Promise(() => {}),
  );
  await f.goal('port the parser');
  await f.goal('pause');
  const { id } = f.shown();
  slow.mock.restore();
  await f.call('new-session');
  assert.notEqual(f.shown().id, id);
  const kept = f.updates.at(-1)!.snapshot.sessions.find((row) => row.id === id);
  assert.equal(kept?.title, 'port the parser');
});
test('once a goal is cleared or left with /new the end of its job starts no turn', async (t) => {
  for (const how of ['clear', '/new']) {
    const f = await world(t, [
      say('', [
        {
          id: 'c1',
          name: 'execute',
          args: {
            command: `"${process.execPath}" -e "setTimeout(() => console.log('built'), 600)"`,
            background: true,
          },
        },
      ]),
      say('it runs'),
      say('{"status":"wait","reason":"the build runs"}'),
      say('the next part starts'),
    ]);
    await f.call('set-auto', { enabled: true });
    await f.goal('build the parts one after another');
    await f.when(() => !!f.shown().goal?.waits, 'it waits for the job');
    const { id } = f.shown();
    if (how === 'clear') await f.goal('clear');
    else await f.call('new-session', { leaves: id });
    await delay(2600);
    assert.equal(f.model.requests.length, 3, how);
    const rows = f.updates
      .at(-1)!
      .snapshot.sessions.find((row) => row.id === id)!.messages;
    const text = JSON.stringify(rows);
    // What is typed there is answered to the window itself
    if (how === '/new') {
      assert.match(text, /goal cleared · build the parts/);
      // Its text can be found again in the new one as well
      assert.match(
        JSON.stringify(f.shown().messages),
        /goal cleared · build the parts one after another/,
      );
    }
    assert.match(text, /waits for your message/, how);
    await f.controller.close();
  }
});
test('a conversation on screen that another Circle gives up is the window’s again by itself, with its goal', async (t) => {
  const f = await world(t, [hangs]);
  const own = f.shown().id;
  const other = new AgentRuntime({
    home: f.home,
    workspace: f.workspace,
    settings: defaultSettings(),
    model: new ScriptedModel([say('hello'), hangs]),
    headless: true,
  });
  let open = true;
  t.after(() => (open ? other.close() : undefined));
  await other.harness.run('hi there');
  other.sessionAutomation('goal', 'set in the terminal');
  await f.call('select-session', { id: other.session.id });
  const count = f.updates.length;
  await delay(2500);
  assert.equal(f.shown().occupied, true, 'while it is there it keeps it');
  assert.equal(f.updates.length, count, 'and nothing is sent for the look');
  await other.close();
  open = false;
  await f.when(() => !f.shown().occupied && !!f.shown().goal, 'it is free');
  assert.equal(f.shown().id, other.session.id);
  assert.notEqual(f.shown().id, own);
  assert.equal(f.shown().goal!.status, 'paused');
  assert.equal(f.shown().goal!.objective, 'set in the terminal');
  assert.equal(await f.goal('resume'), undefined);
  await f.when(() => f.model.requests.length === 1, 'and it works for it');
});
test('a conversation that another Circle took over keeps what is typed, and goes on with its goal once that one is gone', async (t) => {
  const f = await world(t, [hangs, hangs]);
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 1, 'the goal is at work');
  const { id } = f.shown();
  const lock = join(
    f.home,
    'session-locks',
    createHash('sha256').update(id).digest('hex'),
  );
  await rm(lock + '.lock', { recursive: true });
  await mkdir(lock + '.lock');
  await writeFile(lock + '.owner', '{"mark":"another","pid":1}');
  // Noticed at the next renewal of the lock, at most 5 seconds later
  await f.when(() => !!f.shown().occupied, 'the window says so');
  assert.ok(
    f
      .shown()
      .messages.some(({ text }) => /^✖ another Circle took this/.test(text)),
  );
  const sent = await f.call('prompt', { text: 'are you there?' });
  assert.equal(sent.ok, false);
  await rm(lock + '.owner');
  await rm(lock + '.lock', { recursive: true });
  await f.when(() => f.model.requests.length === 2, 'the goal goes on');
  assert.equal(f.shown().id, id);
  assert.equal(f.shown().occupied, false);
  assert.equal(f.shown().goal!.status, 'active');
});
test('while the runtime of the window may only read the conversation, no goal is offered that a press could not act on', async (t) => {
  const f = await world(t, [hangs, hangs]);
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 1, 'the goal is at work');
  await f.goal('pause');
  await f.when(() => f.shown().state === 'idle', 'its turn stops');
  const { id: first, goal } = f.shown();
  const { id, objective } = goal!;
  await f.call('new-session');
  const other = new AgentRuntime({
    home: f.home,
    workspace: f.workspace,
    settings: defaultSettings(),
    model: new ScriptedModel([hangs]),
    headless: true,
    sessionId: first,
  });
  let open = true;
  t.after(() => (open ? other.close() : undefined));
  assert.equal(other.viewOnly, false);
  other.sessionAutomation('goal', 'set in the terminal');
  await f.call('select-session', { id: first });
  assert.equal(f.shown().goal, undefined);
  assert.equal(f.shown().occupied, true, 'and the window says why');
  const refused = /open in another/;
  assert.match((await f.goal('pause'))!, refused);
  assert.match(
    (await f.goal('pause', { goal: { id, objective } }))!,
    refused,
    'and not that the goal has changed',
  );
  // A message is refused as well, so that the box keeps it, and it is still not the window's
  const sent = await f.call('prompt', { text: 'are you there?' });
  assert.equal(sent.ok, false);
  assert.match(sent.error ?? '', refused);
  assert.equal(f.shown().occupied, true);
  assert.equal(f.shown().id, first);
  // What belongs to the application needs no conversation
  const settings = { theme: 'dark', workflowAgents: 24 };
  assert.equal((await f.call('save-settings', { settings })).ok, true);
  assert.equal(f.shown().occupied, true);
  await other.close();
  open = false;
  f.controller.publish();
  assert.equal(f.shown().occupied, false);
  // With the other one gone the next command takes it back
  assert.equal(await f.goal('edit -- set in the window'), undefined);
  assert.equal(await f.goal('edit -- set in the terminal'), undefined);
  const now = f.shown().goal!;
  assert.equal(now.objective, 'set in the terminal');
  assert.equal(now.status, 'paused');
  assert.equal(
    await f.goal('resume', { goal: { id: now.id, objective: now.objective } }),
    undefined,
  );
  assert.equal(f.shown().goal!.status, 'active');
});

test('in a folder that is not trusted any more a press is refused as the typed command is, and what the window shows is so', async (t) => {
  const f = await world(t, [say('did some'), hangs]);
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 2, 'the review runs');
  const { id, objective } = f.shown().goal!;
  const { workspaceId } = f.shown();
  const reply = await f.call('trust', { enabled: false, workspaceId });
  assert.equal(reply.ok, true, reply.error);
  const refused = 'trust the workspace before running Circle';
  assert.equal(await f.goal('pause'), refused);
  assert.equal(
    await f.goal('pause', { goal: { id, objective } }),
    refused,
    'as the typed command',
  );
  assert.equal(f.shown().goal!.status, 'active');
});

test('while a goal waits for a background job the window has its name and the time of the next look at it', async (t) => {
  const f = await world(t, [
    say('', [
      {
        id: randomUUID(),
        name: 'execute',
        args: {
          command: 'sleep 60',
          description: 'the long check',
          background: true,
        },
      },
    ]),
    say('it runs'),
    verdict('wait'),
  ]);
  await f.call('set-mode', { mode: 'auto' });
  const before = Date.now();
  await f.goal('see the long check through');
  await f.when(() => !!f.shown().goal?.waits, 'it waits');
  const { jobs, next } = f.shown().goal!.waits!;
  assert.deepEqual(jobs, ['j1 the long check']);
  assert.ok(next! >= before + 30 * 60_000 && next! <= Date.now() + 30 * 60_000);
  assert.equal(afterRuntime(f.shown(), 'closed').goal!.waits, undefined);
  // A stop that comes once the turn it meant has ended does not stop the goal
  await f.call('abort');
  assert.equal(f.shown().goal!.status, 'active');
  assert.ok(f.shown().goal!.waits, 'it still waits');
  await f.goal('pause');
  assert.equal(f.shown().goal!.status, 'paused');
  assert.equal(f.shown().goal!.waits, undefined);
});

test('the window knows while a restart would cut something, also in a conversation that is not on screen', async (t) => {
  let end = () => {};
  const f = await world(t, [
    say('', [
      {
        id: randomUUID(),
        name: 'execute',
        args: {
          command: 'while [ ! -e done ]; do sleep 0.05; done',
          description: 'the long check',
          background: true,
        },
      },
    ]),
    say('it runs'),
    () =>
      new Promise((resolve) => {
        end = () => resolve(say('it has ended'));
      }),
    hangs,
  ]);
  const working = () => f.updates.at(-1)!.snapshot.working;
  assert.equal(working(), undefined);
  await f.call('set-mode', { mode: 'auto' });
  await f.call('prompt', { text: 'start the long check' });
  await f.when(
    () => f.model.requests.length === 2 && f.shown().state === 'idle',
    'the job runs beside no turn',
  );
  assert.equal(working(), true, 'a background job');
  await f.call('new-session');
  assert.equal(working(), true, 'of another conversation');
  // Its end, the moment until a turn reads it, and that turn: then it is over, and the window is told
  const from = f.updates.length;
  await writeFile(join(f.workspace, 'done'), '');
  await f.when(() => f.model.requests.length === 3, 'the turn that reads it');
  end();
  await f.when(() => working() === undefined, 'nothing is left');
  assert.deepEqual(
    f.updates
      .slice(from)
      .map(({ snapshot }) => snapshot.working)
      .filter((now, at, all) => now !== all[at - 1]),
    [true, undefined],
    'without a moment in between that says so',
  );
  await f.goal('port the parser');
  await f.when(() => f.model.requests.length === 4, 'the goal is at work');
  assert.equal(working(), true);
  await f.goal('pause');
  await f.when(() => working() === undefined, 'it is paused');
});

test('loops come with their prompts and the time of the next run, beside a goal or alone', async (t) => {
  const f = await world(t, [say('checked'), say('looked'), hangs]);
  await f.call('session-automation', { name: 'loop', args: '5m check it' });
  await f.when(() => f.model.requests.length === 1, 'the first run');
  await f.when(() => f.shown().state === 'idle', 'it ends');
  const [loop] = f.shown().loops!;
  assert.deepEqual(Object.keys(loop!).sort(), ['id', 'next', 'prompt']);
  assert.equal(loop!.prompt, 'check it');
  const left = loop!.next - Date.now();
  assert.ok(left > 200_000 && left <= 300_000, String(left));
  assert.equal(f.shown().goal, undefined);
  await f.call('session-automation', {
    name: 'loop',
    args: 'stop ' + loop!.id,
  });
  assert.equal(f.shown().loops, undefined);
});

test('outside the window a goal is announced once: when it is met, or when it pauses by itself', async (t) => {
  const f = await world(t, [
    say('a first part'),
    verdict('continue'),
    say('the rest'),
    verdict('complete'),
    say('an answer'),
    async () => {
      throw Error('400 this model does not exist');
    },
  ]);
  const seen = new Set<string>();
  const announced = () =>
    f.updates
      .splice(0, f.updates.length - 1)
      .flatMap((update) => attention(update, seen, (text) => text).notices)
      .map(({ title, body }) => [title, body]);
  await f.goal('port the parser');
  await f.when(
    () => f.model.requests.length === 4 && !f.shown().goal,
    'the goal is met',
  );
  f.controller.publish();
  assert.deepEqual(announced(), [
    ['Goal complete', 'port the parser · as shown'],
  ]);
  // A turn of the person's own is announced as ever
  await f.call('prompt', { text: 'hi there' });
  await f.when(
    () => f.model.requests.length === 5 && f.shown().state === 'idle',
    'the answer',
  );
  f.controller.publish();
  assert.deepEqual(
    announced().map(([title]) => title),
    ['Circle finished'],
  );
  await f.goal('port the printer');
  await f.when(() => f.shown().goal?.status === 'paused', 'the failure');
  await f.when(() => f.shown().state === 'idle', 'the turn is over');
  f.controller.publish();
  const [failed, ...others] = announced();
  assert.equal(failed![0], 'Goal paused');
  assert.match(failed![1]!, /^port the printer · .*this model does not exist/);
  assert.deepEqual(others, [], 'and not as a turn that failed as well');
});

test('once the runtime has stopped the goal no longer runs and the loops are gone', () => {
  const goal = {
    id: 'g1',
    objective: 'port the parser',
    title: 'port the parser',
    status: 'active' as const,
    since: 1_000,
    ms: 60_000,
  };
  assert.deepEqual(
    afterRuntime(
      { goal, loops: [{ id: 'a', prompt: 'b', next: 9 }] },
      'closed',
    ),
    {
      goal: {
        id: 'g1',
        objective: 'port the parser',
        title: 'port the parser',
        status: 'paused',
        pause: { by: 'closed', reason: 'Circle was closed' },
        ms: 60_000,
      },
      loops: undefined,
    },
  );
  const paused = {
    ...goal,
    status: 'paused' as const,
    since: undefined,
    ms: 5,
    pause: { by: 'user' as const, reason: 'you paused it' },
  };
  assert.deepEqual(afterRuntime({ goal: paused }, 'crashed').goal, paused);
  assert.deepEqual(afterRuntime({ goal }, 'crashed').goal!.pause, {
    by: 'crashed',
    reason: 'Circle ended unexpectedly',
  });
});

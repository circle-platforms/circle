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
import { AgentRuntime } from '../src/runtime.js';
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
test('a goal that is typed without a space after its command, as Chinese is written, is one, and a short one keeps the file it names', async (t) => {
  const s = await terminal(t, [hangs]);
  s.enter('/goal把 @plan.md 里的三项都做完');
  await s.when(() => s.model.requests.length === 1);
  assert.equal(s.goal()?.objective, '把 @plan.md 里的三项都做完');
  assert.equal(
    s.app.runtime!.automationView().goal?.title,
    '把 @plan.md 里的三项都做完',
  );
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

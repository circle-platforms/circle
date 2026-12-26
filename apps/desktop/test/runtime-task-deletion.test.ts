import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { CheckpointStore } from '../../../src/checkpoint_store';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings';
import { ScriptedModel } from '../../../src/testing';
import type { Message } from '../../../src/types';
import { cleanup, scratch, until } from '../../../tests/helpers';
import { RuntimeController } from '../src/runtime-controller';
import type {
  RuntimeCommandName,
  RuntimeUpdate,
} from '../src/runtime-protocol';
import {
  CONSOLE_RECORDS_FOLDER,
  ConsoleRecords,
} from '../../../src/terminal/console_records';
import { OperationLedger } from '../src/workspace/operation-ledger';
import { TaskStore, type TaskRecord } from '../src/workspace/task-store';
import type { TerminalSnapshot } from '../src/workspace/terminal';

/** Conversations and the tasks of one of them, as an earlier run of the application left them. */
function setup(t: TestContext) {
  const root = realpathSync.native(scratch(t));
  const folder = (...names: string[]) => {
    const path = join(root, ...names);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const [home, data, workspace] = ['home', 'data', 'project'].map((name) =>
    folder(name),
  ) as [string, string, string];
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const tasks = folder(
    'data',
    'collaboration',
    createHash('sha256').update(workspace).digest('hex').slice(0, 24),
  );
  const store = new CheckpointStore(home);
  const ledger = new TaskStore(join(tasks, 'collaboration.sqlite'));
  const say = (
    session: string,
    content: string,
    fields: Partial<Message> = {},
  ) =>
    store.append(session, [
      { id: randomUUID(), role: 'user', content, ...fields },
    ]);
  const conversation = (title: string, path = workspace) =>
    store.create(path, 'm', title).id;
  const starter = conversation('starter');
  say(starter, 'Do this');
  const opening = (id: string, attempt = 1) =>
    `Task ${id}, attempt ${attempt}.\n\nDo it`;
  /** An attempt at a task, with a conversation of its own and one of who reviewed it. */
  const attempt = (
    id: string,
    {
      number = 1,
      own = [opening(id, number)],
      from = starter,
      waitsFor = [] as string[],
    } = {},
  ) => {
    const worktree = folder(
      join(tasks, 'worktrees', `${id}-${number}`).slice(root.length + 1),
    );
    const [worker, reviewer] = [
      `${id} ${number}`,
      `review of ${id} ${number}`,
    ].map((title) => conversation(title, worktree)) as [string, string];
    for (const words of own) say(worker, words);
    say(reviewer, 'Independently review this candidate. You may inspect files');
    const baseline = 'a'.repeat(40);
    const record: TaskRecord = {
      spec: {
        id,
        workspace,
        sessionId: from,
        baseline,
        dependencies: waitsFor,
        access: 'write',
        prompt: 'Do it',
        acceptanceCriteria: ['done'],
      },
      state: 'succeeded',
      runtimeState: 'succeeded',
      attempt: number,
      worktree,
      runtimeSessionId: worker,
      reviewers: [
        {
          sessionId: reviewer,
          workspace: worktree,
          baseline,
          head: baseline,
          patchSha256: '',
          state: 'succeeded',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    };
    ledger.put(record);
    return { worker, reviewer, record };
  };
  /** What the window has done in a conversation. */
  const done = async (sessionId: string, service: string, method: string) => {
    const operations = await OperationLedger.open({
      directory: join(data, 'workspace-operations'),
      redactError: String,
    });
    const id = randomUUID();
    const paramsHash = createHash('sha256').update(id).digest('hex');
    await operations.run(
      { id, sessionId, service, method, paramsHash },
      async () => ({}),
    );
    await operations.close();
  };
  /** The application starts. */
  const start = (beforeDelete?: (id: string) => Promise<void>) => {
    store.close();
    ledger.close();
    const updates: RuntimeUpdate[] = [];
    const controller = new RuntimeController({
      home,
      dataFolder: data,
      workspace,
      userHome: home,
      model: new ScriptedModel([]),
      emit: (update) => updates.push(update),
      ...(beforeDelete ? { beforeDelete } : {}),
    });
    cleanup(t, () => controller.close());
    const call = async (
      name: RuntimeCommandName,
      payload: Record<string, unknown>,
    ) => {
      const sessionId = controller.snapshot().activeSessionId;
      const id = randomUUID();
      const reply = await controller.dispatch({ id, name, payload, sessionId });
      assert.equal(reply.ok, true, reply.error);
    };
    /** Of the conversations that were made here, those that are left. */
    const left = () =>
      controller
        .snapshot()
        .sessions.map(({ title }) => title)
        .filter((title) => title !== 'new session')
        .sort();
    const remove = (id: string) =>
      call('delete-session', { id, confirmed: true });
    return { controller, updates, call, left, remove };
  };
  return {
    home,
    data,
    done,
    workspace,
    store,
    starter,
    say,
    conversation,
    attempt,
    opening,
    start,
  };
}

test('the conversations of its tasks go with a conversation, but none in which a person had a part, and none that is no task’s', async (t) => {
  const f = setup(t);
  const { worker: seen } = f.attempt('plain');
  f.attempt('plain', { number: 2 });
  f.attempt('spoken', { own: [f.opening('spoken'), 'And the licence?'] });
  // The task's text, taken up again with the arrow key and changed
  const again = f.opening('again');
  f.attempt('again', { own: [again, `${again}, in Rust`] });
  // A hook held back what the scheduler sent, or the task was stopped before that
  const stopped = f.attempt('stopped', { own: [] });
  f.say(stopped.worker, 'held back', { internal: 'hook_notice' });
  f.say(stopped.worker, 'Then do this instead');
  const command = f.attempt('command');
  f.say(command.worker, 'I ran this command myself', {
    shell: { command: 'ls', output: '', exit_code: 0 },
  });
  f.say(f.attempt('goal').worker, 'Work toward this', { internal: 'goal' });
  // What leaves no message: a command only the person sees, and a terminal of theirs
  await f.done(f.attempt('quiet').worker, 'shell', 'run');
  await f.done(f.attempt('terminal').worker, 'terminal', 'create');
  await f.done(f.attempt('looked at').worker, 'documents', 'save');
  // A device the person connected to there, and one that only the task's model did
  const consoles = new ConsoleRecords(join(f.home, CONSOLE_RECORDS_FOLDER));
  for (const [id, person] of [
    ['device', true],
    ['its device', false],
  ] as const)
    consoles.write(f.attempt(id).worker, {
      count: 1,
      open: [],
      ended: [],
      person,
    });
  // Taken back with /undo, and sent while the task worked but not taken before it failed
  const undone = f.attempt('undone');
  const { head } = f.store.get(undone.worker)!;
  f.say(undone.worker, 'No, like this');
  f.store.select(undone.worker, head);
  f.store.inputs.enqueue(f.attempt('unsent').worker, 'epoch', 'followUp', {
    text: 'Also the licence',
    display: 'Also the licence',
  });
  // A record that names a conversation of the person
  const mine = f.conversation('mine');
  f.say(mine, f.opening('wrong'));
  const { record, worker } = f.attempt('wrong');
  f.store.delete(worker);
  const ledger = new TaskStore(
    join(record.worktree!, '..', '..', 'collaboration.sqlite'),
  );
  ledger.put({ ...record, runtimeSessionId: mine });
  ledger.close();
  const { left, remove, call, controller } = f.start();
  await call('select-session', { id: seen });
  await call('select-session', { id: f.starter });
  assert.equal(controller.snapshot().previousSessionId, seen);
  await remove(f.starter);
  assert.equal(controller.snapshot().previousSessionId, null);
  assert.deepEqual(left(), [
    'again 1',
    'command 1',
    'device 1',
    'goal 1',
    'mine',
    'quiet 1',
    'spoken 1',
    'stopped 1',
    'terminal 1',
    'undone 1',
    'unsent 1',
  ]);
});

test('the window always has a conversation to show while one goes with its tasks, also the last one and with one of theirs open', async (t) => {
  const f = setup(t);
  const { worker } = f.attempt('one');
  f.attempt('two');
  const { controller, updates, call, left, remove } = f.start();
  // Also while other things are cleaned up after it
  Object.assign(controller, {
    externalFiles: {
      revokeSession: async () => controller.publish(),
      close: async () => {},
    },
  });
  await call('select-session', { id: worker });
  assert.equal(controller.snapshot().activeSessionId, worker);
  updates.length = 0;
  await remove(f.starter);
  assert.deepEqual(left(), []);
  const seen = updates.map(({ snapshot: { sessions, activeSessionId } }) => {
    assert.ok(sessions.some(({ id }) => id === activeSessionId));
    return sessions.map(({ lifecycle }) => lifecycle);
  });
  // They are shown as being deleted, and go together
  const all = Array(5).fill('deleting');
  assert.ok(
    seen.some((states) => isDeepStrictEqual(states, all)),
    JSON.stringify(seen),
  );
  assert.deepEqual(
    seen.filter((states) => ![5, 1].includes(states.length)),
    [],
  );
  const { sessions, activeSessionId } = controller.snapshot();
  const shown = sessions.find(({ id }) => id === activeSessionId)!;
  assert.equal(shown.executionPath, f.workspace);
});

test('no conversation begins in the worktree of a task whose own is deleted while it is open', async (t) => {
  const f = setup(t);
  const { worker, reviewer } = f.attempt('one');
  const { controller, call, left, remove } = f.start();
  await remove(reviewer);
  await call('select-session', { id: worker });
  await remove(worker);
  assert.deepEqual(left(), ['starter']);
  const { sessions, activeSessionId } = controller.snapshot();
  assert.equal(
    sessions.find(({ id }) => id === activeSessionId)!.executionPath,
    f.workspace,
  );
});

test('the conversations of tasks that a copy has used go with the last of the two, and not with one that has not used them', async (t) => {
  const f = setup(t);
  const { record } = f.attempt('used');
  // Of a conversation that is gone, as when an older version deleted it
  f.attempt('older', { from: 'gone before' });
  const answer: Message[] = [
    {
      id: 'ask',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call', name: 'native_tasks_enqueue', args: {} }],
    },
    {
      id: 'answer',
      role: 'tool',
      tool_call_id: 'call',
      name: 'native_tasks_enqueue',
      content: JSON.stringify({ tasks: [record] }),
    },
  ];
  f.store.append(f.starter, answer);
  const copy = f.store.fork(f.starter, f.workspace);
  f.store.rename(copy.id, 'copy');
  f.attempt('later');
  // Its tasks were refused: there are none
  const refused = f.conversation('refused');
  f.store.append(refused, [
    {
      id: 'asked',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'no', name: 'native_tasks_enqueue', args: {} }],
    },
    {
      id: 'refused',
      role: 'tool',
      tool_call_id: 'no',
      name: 'native_tasks_enqueue',
      content: 'The user rejected this tool call.',
      status: 'error',
    },
  ]);
  const { left, remove, controller } = f.start();
  const usedTasks = () =>
    controller
      .snapshot()
      .sessions.filter((session) => session.usedTasks)
      .map(({ title }) => title);
  assert.deepEqual(usedTasks().sort(), ['copy', 'starter']);
  await remove(f.starter);
  assert.deepEqual(usedTasks(), ['copy']);
  const older = ['older 1', 'review of older 1'];
  assert.deepEqual(
    left(),
    ['copy', 'refused', 'review of used 1', 'used 1', ...older].sort(),
  );
  await remove(refused);
  await remove(copy.id);
  assert.deepEqual(left(), older);
});

test('a conversation goes although one of its tasks is open in another Circle, and that one stays', async (t) => {
  const f = setup(t);
  const [never, before] = ['never', 'before'].map((id) => f.attempt(id));
  f.attempt('idle');
  const { left, remove, call } = f.start();
  // It was open in this one before
  await call('select-session', { id: before!.worker });
  await call('select-session', { id: f.starter });
  const other = new CheckpointStore(f.home);
  for (const { worker } of [never!, before!]) other.claimSession(worker);
  cleanup(t, () => other.close());
  await remove(f.starter);
  assert.deepEqual(left(), ['before 1', 'never 1']);
});

test('tasks that waited for those of another conversation keep them until both conversations are gone', async (t) => {
  const f = setup(t);
  const second = f.conversation('second');
  f.attempt('first');
  f.attempt('waiting', { from: second, waitsFor: ['first'] });
  const { left, remove } = f.start();
  await remove(f.starter);
  assert.deepEqual(left(), [
    'first 1',
    'review of first 1',
    'review of waiting 1',
    'second',
    'waiting 1',
  ]);
  await remove(second);
  assert.deepEqual(left(), []);
});

test('a record of tasks that cannot be read keeps nothing of the others', async (t) => {
  const f = setup(t);
  f.attempt('one');
  for (const [folder, content] of [
    ['0'.repeat(24), ''],
    ['f'.repeat(24), 'not a database'.repeat(100)],
  ] as const) {
    const path = join(f.data, 'collaboration', folder);
    mkdirSync(path);
    writeFileSync(join(path, 'collaboration.sqlite'), content);
  }
  const { left, remove } = f.start();
  const said = t.mock.method(console, 'error', () => {});
  await remove(f.starter);
  assert.deepEqual(left(), []);
  assert.ok(said.mock.callCount() >= 2);
});

test('a conversation, its copy and another one of the folder can be deleted at once', async (t) => {
  const f = setup(t);
  const { record } = f.attempt('used');
  f.store.append(f.starter, [
    {
      id: 'ask',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call', name: 'native_tasks_enqueue', args: {} }],
    },
    {
      id: 'answer',
      role: 'tool',
      tool_call_id: 'call',
      name: 'native_tasks_enqueue',
      content: JSON.stringify({ tasks: [record] }),
    },
  ]);
  f.say(f.conversation('stays'), 'hello');
  const copy = f.store.fork(f.starter, f.workspace).id;
  const other = f.conversation('other');
  f.say(other, 'hello');
  const all = [f.starter, copy, other];
  const held = new Map<string, () => void>();
  const { controller, call, left, remove } = f.start((id) =>
    all.includes(id)
      ? new Promise((resolve) => held.set(id, resolve))
      : Promise.resolve(),
  );
  const release = () => held.forEach((resolve) => resolve());
  cleanup(t, release);
  const shown = () => {
    const { sessions, activeSessionId } = controller.snapshot();
    return sessions.find(({ id }) => id === activeSessionId)?.title;
  };
  await call('select-session', { id: f.starter });
  const [first, ...others] = all.map(remove);
  await until(() => held.size === all.length);
  held.get(f.starter)!();
  await first;
  // The later ones of the folder are there still, and going
  assert.equal(shown(), 'stays');
  release();
  await Promise.all(others);
  assert.deepEqual(left(), ['stays']);
  assert.equal(shown(), 'stays');
});

test('quitting while a conversation is deleted with its tasks waits for the deletion', async (t) => {
  const f = setup(t);
  const [closed, open] = ['closed', 'open'].map((id) => f.attempt(id));
  let begun = () => {};
  const first = new Promise<void>((resolve) => (begun = resolve));
  const { controller, call, remove } = f.start(async (id) => {
    if (id === closed!.worker) begun();
  });
  await call('select-session', { id: open!.worker });
  const deletion = remove(f.starter);
  await first;
  await controller.close();
  await deletion;
  const store = new CheckpointStore(f.home);
  cleanup(t, () => store.close());
  assert.deepEqual(
    store.list(undefined, true).filter(({ title }) => title !== 'new session'),
    [],
  );
});

test(
  'a terminal that a person has open in the conversation of a task goes on when the one that started the task is deleted',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = setup(t);
    const { worker } = f.attempt('used');
    f.attempt('other');
    const { controller, call, left, remove } = f.start();
    const { workspaceId } = controller
      .snapshot()
      .sessions.find(({ id }) => id === worker)!;
    await call('trust', { workspaceId, enabled: true });
    const service = async (
      sessionId: string,
      service: string,
      method: string,
      params = {},
    ) => {
      const reply = await controller.dispatch({
        id: randomUUID(),
        name: 'workspace-service',
        payload: { service, method, params },
        sessionId,
      });
      assert.equal(reply.ok, true, reply.error);
      return reply.data;
    };
    // As in the run of the application that ran the tasks
    await service(f.starter, 'tasks', 'list');
    await service(worker, 'terminal', 'create', { shell: '/bin/sh' });
    await remove(f.starter);
    assert.deepEqual(left(), ['used 1']);
    const tabs = (await service(
      worker,
      'terminal',
      'list',
    )) as TerminalSnapshot[];
    assert.deepEqual(
      tabs.map(({ status }) => status),
      ['running'],
    );
  },
);

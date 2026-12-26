import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WorkspaceEventStream } from '../src/workspace/event-stream.ts';
import { CommandLogs, LOG_KEPT_MS } from '../src/workspace/log-cleanup.ts';
import type { OperationLedger } from '../src/workspace/operation-ledger.ts';
import type { TaskService } from '../src/workspace/task-service.ts';
import {
  TaskStore,
  taskArtifactDirectory,
  type DeletedConversations,
} from '../src/workspace/task-store.ts';
import type { TerminalSnapshot } from '../src/workspace/terminal.ts';
import { WorkspaceServices } from '../src/workspace/workspace-services.ts';

const DAY = 24 * 60 * 60 * 1000;
const RUN = 'this-run';
// Permissions that keep a file from being read or removed
const permissions = {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
};
const command = {
  executionId: 'execution',
  ownership: 'pty-group',
  completion: {
    kind: 'pty-group',
    descendantCoverage: { state: 'unknown', observedAt: 0 },
  },
} as const;

/** A folder Circle worked in, its service closed, and the terminals an application left there. */
async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'circle-log-cleanup-'));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  const projects = join(root, 'projects');
  const conversations = new Set(['kept']);
  const open: WorkspaceServices[] = [];
  const tasks = {
    directory: join(root, 'collaboration'),
    services: [] as TaskService[],
    open: () => tasks.services,
    /** What a conversation has used that is left, and which it was asked about. */
    copied: new Set<string>(),
    asked: [] as [string, string][],
    used: async (started: ReadonlyMap<string, string>) => {
      tasks.asked.push(...started);
      return tasks.copied;
    },
  };
  const failures: unknown[] = [];
  /** Called before each part of a folder is cleaned, with how many were before it. */
  const during: { part?: (before: number) => void } = {};
  let parts = 0;
  /** What the record of operations was told, and whose operations it has. */
  const operations = {
    of: ['kept'],
    told: [] as unknown[],
    drop: async () => {},
  };
  const ledger = {
    sessions: () => operations.of,
    forget: async (ids: Iterable<string>) => {
      operations.told.push(['forget', ...ids]);
    },
    dropCommandOutput: async (time: number) => {
      operations.told.push(['drop', Math.round((Date.now() - time) / DAY)]);
      await operations.drop();
    },
  } as OperationLedger;
  await mkdir(workspace);
  const service = (run = RUN) =>
    new WorkspaceServices({
      workspaceRoot: workspace,
      dataDir,
      runtimeExecutable: process.execPath,
      ghPath: 'unused',
      eventStreamOptions: { run },
      emit: () => {},
    });
  const start = async () => {
    const services = service();
    open.push(services);
    await services.replay();
    return services;
  };
  const stop = async () => {
    for (const services of open.splice(0)) await services.dispose();
  };
  t.after(async () => {
    await stop();
    await rm(root, { recursive: true, force: true });
  });
  const { directory } = await start();
  await stop();
  const terminals = join(directory, 'terminals');
  /** What an ended terminal leaves, `days` after it ended and was last written to. */
  const leave = async (
    days: number,
    record: Partial<TerminalSnapshot> | null = {},
  ) => {
    const id = randomUUID();
    const folder = join(terminals, id);
    const at = new Date(Date.now() - days * DAY);
    await mkdir(folder);
    const log = join(folder, 'events.jsonl');
    await writeFile(
      log,
      JSON.stringify({ terminalId: id, sequence: 1, kind: 'data', data: id }) +
        '\n',
    );
    if (record)
      await writeFile(
        join(folder, 'metadata.json'),
        JSON.stringify({
          id,
          owner: 'kept',
          sessionId: 'kept',
          epoch: 'epoch',
          cwd: workspace,
          shell: '/bin/sh',
          args: [],
          label: 'sh',
          cols: 80,
          rows: 24,
          status: 'exited',
          startedAt: new Date(at.getTime() - 1000).toISOString(),
          exitedAt: at.toISOString(),
          lastSequence: 1,
          kind: 'shell',
          ...record,
        }),
      );
    await utimes(log, at, at);
    await utimes(folder, at, at);
    return id;
  };
  /** The clean-up of an application that starts. */
  const cleanUp = () =>
    new CommandLogs({
      dataDir,
      run: RUN,
      open: () => {
        during.part?.(parts++);
        return open;
      },
      conversation: (id) => conversations.has(id),
      projects,
      ledger: () => Promise.resolve(ledger),
      tasks,
      failed: (error) => failures.push(error),
    });
  const missing = join(dataDir, 'missing-conversations.json');
  return {
    root,
    directory,
    terminals,
    projects,
    tasks,
    conversations,
    operations,
    failures,
    during,
    logs: cleanUp(),
    cleanUp,
    leave,
    service,
    start,
    stop,
    left: async () => (await readdir(terminals)).sort(),
    /** The terminals that have a log. */
    logged: async () => {
      const ids = await readdir(terminals);
      return ids.filter((id) =>
        existsSync(join(terminals, id, 'events.jsonl')),
      );
    },
    /** Old commands in three parts of a closed folder. */
    leaveMany: () =>
      Promise.all(
        Array.from({ length: 120 }, () =>
          leave(8, { managedCommand: command }),
        ),
      ),
    /** Conversations that were deleted when the application ended, before their logs were gone. */
    cutShort: (...ids: string[]) =>
      writeFile(
        missing,
        JSON.stringify(Object.fromEntries(ids.map((id) => [id, 0]))),
      ),
    noted: async () => JSON.parse(await readFile(missing, 'utf8')),
  };
}

for (const opened of [false, true])
  test(`a command's log goes from ${opened ? 'an open' : 'a closed'} folder a week after its end, and a tab with its conversation`, async (t) => {
    const f = await setup(t);
    // Closed by the person: nothing shows it again. In a closed folder the record stays until
    // that opens, as a tab that replaced such a terminal can still need it.
    const hidden = [
      await f.leave(8, { hidden: true }),
      await f.leave(8, { hidden: true, kind: 'service' }),
    ];
    // An earlier version left a second copy of what they printed
    for (const id of hidden)
      await writeFile(join(f.terminals, id, 'output.log'), 'printed');
    const gone = [
      await f.leave(8, { managedCommand: command }),
      await f.leave(8, { managedCommand: command, hidden: true }),
      // The conversation is no more: its deletion was cut short
      await f.leave(8, { owner: 'deleted' }),
      await f.leave(8, { owner: 'deleted', hidden: true }),
      await f.leave(0, { owner: 'deleted' }),
      await f.leave(0, { owner: 'deleted', managedCommand: command }),
    ];
    const kept = [
      await f.leave(6, { managedCommand: command }),
      await f.leave(6, { hidden: true }),
      // Tabs that are still in the row
      await f.leave(400),
      await f.leave(400, { kind: 'service' }),
      await f.leave(400, { status: 'running', exitedAt: undefined }),
    ];
    // A creation that did not finish has no record: an open service does not know it
    const unfinished = await f.leave(8, null);
    if (opened) kept.push(unfinished);
    kept.sort();
    await f.cutShort('deleted');
    const services = opened ? await f.start() : undefined;
    await f.logs.sweep();
    assert.deepEqual(f.failures, []);
    assert.deepEqual((await f.logged()).sort(), kept);
    assert.deepEqual(
      await f.left(),
      opened ? kept : [...kept, ...hidden].sort(),
    );
    if (!opened)
      for (const id of hidden)
        assert.deepEqual(await readdir(join(f.terminals, id)), [
          'metadata.json',
        ]);
    if (!services) return;
    const listed = (await services.terminals.list('kept')).map(({ id }) => id);
    assert.equal(
      gone.some((id) => listed.includes(id)),
      false,
    );
    await assert.rejects(
      services.terminals.replay('kept', gone[0]!),
      /not found/,
    );
  });

for (const opened of [false, true])
  test(`the week of a command that ran when the application died begins when it is found dead in ${opened ? 'an open' : 'a closed'} folder`, async (t) => {
    const f = await setup(t);
    // Quiet for longer than a week before that
    const id = await f.leave(30, {
      managedCommand: command,
      status: 'running',
      exitedAt: undefined,
    });
    if (opened) await f.start();
    await f.logs.sweep();
    assert.deepEqual(await f.left(), [id]);
    const { exitedAt } = JSON.parse(
      await readFile(join(f.terminals, id, 'metadata.json'), 'utf8'),
    );
    assert.ok(Date.now() - Date.parse(exitedAt) < 60_000, exitedAt);
    await f.stop();
    if (opened) await f.start();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * DAY });
    await f.logs.sweep();
    assert.deepEqual(await f.left(), [id]);
    t.mock.timers.setTime(Date.now() + 2 * DAY);
    await f.logs.sweep();
    assert.deepEqual(await f.left(), []);
    assert.deepEqual(f.failures, []);
  });

test(
  'a terminal that runs is kept, however long, by the sweep and by the deletion of its conversation',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await setup(t);
    const services = await f.start();
    const running = await services.terminals.create({
      owner: 'kept',
      sessionId: 'kept',
      shell: '/bin/sh',
    });
    await services.terminals.hide('kept', running.id);
    f.conversations.clear();
    await services.discardTerminals(() => true);
    await f.logs.sweep();
    assert.deepEqual(await f.left(), [running.id]);
    await services.terminals.close('kept', running.id);
    await f.logs.forget(['kept']);
    assert.deepEqual(await f.left(), []);
    assert.deepEqual(f.failures, []);
  },
);

test('what the commands of a deleted conversation left goes at once, whatever its age, and that of others stays', async (t) => {
  const f = await setup(t);
  for (const record of [
    { managedCommand: command },
    { hidden: true },
    {},
  ] as const) {
    await f.leave(0, { ...record, owner: 'deleted' });
    await f.leave(0, { ...record, owner: 'its subagent' });
  }
  const others = [
    await f.leave(0, { managedCommand: command }),
    await f.leave(0),
    await f.leave(0, null),
  ].sort();
  await f.logs.forget(['deleted', 'its subagent']);
  assert.deepEqual(await f.left(), others);
  assert.deepEqual(f.operations.told, [['forget', 'deleted', 'its subagent']]);
  assert.deepEqual(f.failures, []);
});

test('the sweep makes up for a deletion that was cut short, in the output for the model and in the operations too', async (t) => {
  const f = await setup(t);
  const run = async (project: string, name: string) => {
    const output = join(f.projects, project, 'background_jobs', name);
    await mkdir(output, { recursive: true });
    await writeFile(join(output, 'owners'), '1 deleted\n2 kept\n3 kept\n');
    for (const n of [1, 2, 3])
      await writeFile(join(output, `run-${n}.log`), '');
    return output;
  };
  const recent = await run('a', `2147483646-${Date.now()}-aa`);
  const old = new Date(Date.now() - LOG_KEPT_MS - 60_000);
  await utimes(join(recent, 'run-3.log'), old, old);
  // A run whose process ended goes whole, a day after it began, in every project
  await run('a', '2147483646-1-bb');
  await run('b', '2147483646-1-cc');
  f.operations.of = ['kept', 'deleted'];
  await f.cutShort('deleted');
  await f.logs.sweep();
  assert.deepEqual((await readdir(recent)).sort(), ['owners', 'run-2.log']);
  for (const project of ['a', 'b'])
    assert.equal(
      (await readdir(join(f.projects, project, 'background_jobs'))).length,
      project === 'a' ? 1 : 0,
    );
  assert.deepEqual(f.operations.told, [
    ['forget', 'deleted'],
    ['drop', 7],
  ]);
  assert.deepEqual(f.failures, []);
});

test('the records of tasks go with the conversation that started them, from every folder, also when the application ended before', async (t) => {
  const f = await setup(t);
  const closed = join(f.tasks.directory, 'closed');
  const store = new TaskStore(join(closed, 'collaboration.sqlite'));
  for (const id of ['deleted', 'copied', 'missing', 'kept']) {
    store.put({
      spec: {
        id: `${id} task`,
        sessionId: id === 'copied' ? 'deleted' : id,
        workspace: f.root,
        baseline: '',
        dependencies: [],
        access: 'readonly',
        prompt: id,
        acceptanceCriteria: [id],
      },
      state: 'succeeded',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    await mkdir(taskArtifactDirectory(closed, `${id} task`, 1), {
      recursive: true,
    });
  }
  store.close();
  const left = async () => {
    const store = new TaskStore(join(closed, 'collaboration.sqlite'));
    const ids = store.list().map((task) => task.spec.id);
    store.close();
    const folders = await readdir(join(closed, 'artifacts'));
    assert.equal(folders.length, ids.length);
    return ids;
  };
  // The tasks of this folder are open: they are left to their own service
  const told: unknown[] = [];
  f.tasks.services.push({
    directory: join(f.tasks.directory, 'open'),
    forget: async ({ gone, stopped }: DeletedConversations) => {
      told.push(['deleted', 'missing', 'kept'].filter(gone), stopped());
    },
  } as unknown as TaskService);
  await mkdir(join(f.tasks.directory, 'open'));
  f.tasks.copied.add('copied task');
  await f.logs.forget(['deleted']);
  assert.deepEqual(await left(), ['copied task', 'missing task', 'kept task']);
  assert.deepEqual(f.tasks.asked, [
    ['deleted task', 'deleted'],
    ['copied task', 'deleted'],
  ]);
  assert.deepEqual(told, [['deleted'], false]);
  // The copy is gone too, and one that was deleted before the application ended
  f.tasks.copied.clear();
  await f.cutShort('deleted', 'missing');
  await f.cleanUp().sweep();
  assert.deepEqual(await left(), ['kept task']);
  assert.deepEqual(told.at(-2), ['deleted', 'missing']);
  assert.deepEqual(f.failures, []);
});

test('a deletion while a sweep is at work is made up for at the next start when the application ends then', async (t) => {
  const f = await setup(t);
  await f.leaveMany();
  const log = await f.leave(0, { owner: 'deleted' });
  let closing: Promise<void> | undefined;
  f.during.part = () => {
    if (closing) return;
    void f.logs.forget(['deleted']);
    closing = f.logs.close();
  };
  await f.logs.sweep();
  await closing;
  assert.ok((await f.left()).includes(log));
  f.during.part = undefined;
  await f.cleanUp().sweep();
  assert.deepEqual(await f.left(), []);
  assert.deepEqual(f.failures, []);
});

test('a sweep does not lose the note of what is deleted while it is at work', async (t) => {
  const f = await setup(t);
  await f.leave(0, { owner: 'missing' });
  let forgetting: Promise<void> | undefined;
  f.during.part = () => {
    forgetting ??= f.logs.forget(['deleted', 'its subagent']);
  };
  await f.logs.sweep();
  const { missing, ...others } = await f.noted();
  assert.ok(missing > 0);
  assert.deepEqual(others, { deleted: 0, 'its subagent': 0 });
  await forgetting;
  assert.deepEqual(f.failures, []);
});

test('the logs of a conversation that is only missing go once it was so for half a day, and stay if it is back by then', async (t) => {
  const f = await setup(t);
  const logs = [
    await f.leave(0, { owner: 'one' }),
    await f.leave(0, { owner: 'one', managedCommand: command }),
  ].sort();
  f.operations.of = ['one'];
  // A task's record is not one that goes by itself after a week, as a log does
  let tasksGo: boolean | undefined;
  const directory = join(f.tasks.directory, 'open');
  await mkdir(directory, { recursive: true });
  f.tasks.services.push({
    directory,
    forget: async ({ gone }: DeletedConversations) => {
      tasksGo = gone('one');
    },
  } as unknown as TaskService);
  const half = DAY / 2;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const sweepAfter = async (time: number) => {
    t.mock.timers.tick(time);
    f.operations.told = [];
    await f.logs.sweep();
    return f.operations.told[0];
  };
  // As when the database was set aside for one start
  assert.deepEqual(await sweepAfter(0), ['forget']);
  f.conversations.add('one');
  assert.deepEqual(await sweepAfter(half), ['forget']);
  f.conversations.delete('one');
  assert.deepEqual(await sweepAfter(half), ['forget']);
  assert.deepEqual(await sweepAfter(half - 1000), ['forget']);
  assert.deepEqual(await f.left(), logs);
  assert.deepEqual(await sweepAfter(1000), ['forget', 'one']);
  assert.deepEqual(await f.left(), []);
  assert.equal(tasksGo, false);
  await sweepAfter(LOG_KEPT_MS);
  assert.equal(tasksGo, true);
  assert.deepEqual(f.failures, []);
});

for (const opened of [false, true])
  test(`a removal that ended between the log and the record of a terminal is finished in ${opened ? 'an open' : 'a closed'} folder`, async (t) => {
    const f = await setup(t);
    const half = await f.leave(8, { managedCommand: command });
    const tab = await f.leave(0, { owner: 'deleted' });
    for (const id of [half, tab])
      await rm(join(f.terminals, id, 'events.jsonl'));
    if (opened) {
      const services = await f.start();
      const [listed] = await services.terminals.list('deleted');
      assert.equal(listed?.hidden, true, 'it is no tab');
    }
    await f.logs.sweep();
    assert.deepEqual(await f.left(), [tab]);
    await f.logs.forget(['deleted']);
    assert.deepEqual(await f.left(), []);
    assert.deepEqual(f.failures, []);
  });

for (const opened of [false, true])
  test(`a tab that an earlier version restarted knows its first shell, also when ${opened ? 'an open' : 'a closed'} folder is swept first`, async (t) => {
    const f = await setup(t);
    const first = await f.leave(10, { hidden: true });
    const second = await f.leave(9, { hidden: true, restartOf: first });
    const tab = await f.leave(8, { restartOf: second });
    const { startedAt } = JSON.parse(
      await readFile(join(f.terminals, first, 'metadata.json'), 'utf8'),
    );
    const known = async () => {
      const services = await f.start();
      const tabs = await services.terminals.list('kept');
      return tabs.find(({ id }) => id === tab)?.first;
    };
    if (!opened) {
      await f.logs.sweep();
      assert.deepEqual(await f.logged(), [tab]);
    }
    assert.deepEqual(await known(), { id: first, startedAt });
    await f.logs.sweep();
    assert.deepEqual(await f.left(), [tab]);
    await f.stop();
    assert.deepEqual(await known(), { id: first, startedAt });
    assert.deepEqual(f.failures, []);
  });

test('the journal an earlier run left in a closed folder is emptied, and the one of this run stays', async (t) => {
  const f = await setup(t);
  const journal = join(f.directory, 'events.jsonl');
  const event = {
    workspaceId: 'w',
    sessionId: 's',
    service: 'terminal' as const,
    resourceId: 'r',
    data: { data: 'PRINTED_BY_A_COMMAND' },
  };
  const own = await WorkspaceEventStream.open(journal, { run: RUN });
  await own.append(event);
  await own.close();
  const saved = await readFile(journal, 'utf8');
  await f.logs.sweep();
  assert.equal(await readFile(journal, 'utf8'), saved);
  await rm(journal);
  const earlier = await WorkspaceEventStream.open(journal);
  await earlier.append(event);
  // Another application has the folder open: nothing of it is touched.
  const old = await f.leave(8, { managedCommand: command });
  await f.logs.sweep();
  assert.match(await readFile(journal, 'utf8'), /PRINTED_BY_A_COMMAND/);
  assert.deepEqual(await f.left(), [old]);
  const second = f.service('another-run');
  await assert.rejects(
    second.discardTerminals(() => true),
    /active writer/,
  );
  await second.dispose();
  assert.deepEqual(await f.left(), [old]);
  await earlier.close();
  await f.logs.sweep();
  assert.equal(await readFile(journal, 'utf8'), '');
  assert.deepEqual(await f.left(), []);
  // Also where no terminal is left
  await writeFile(journal, saved.replaceAll(RUN, 'another-run'));
  await f.logs.sweep();
  assert.equal(await readFile(journal, 'utf8'), '');
  assert.deepEqual(f.failures, []);
});

test('a folder that opens while it is swept finds its lease free, and is swept to the end', async (t) => {
  const f = await setup(t);
  await f.leaveMany();
  const kept = await f.leave(1, { managedCommand: command });
  let opening: Promise<WorkspaceServices> | undefined;
  f.during.part = (before) => {
    if (before === 1) opening = f.start();
  };
  await f.logs.sweep();
  const services = await opening!;
  assert.deepEqual(await f.left(), [kept]);
  assert.equal(services.eventHealth.error, undefined);
  assert.deepEqual(
    (await services.terminals.list('kept')).map(({ id }) => id),
    [kept],
  );
  assert.deepEqual(f.failures, []);
});

for (const opened of [false, true])
  test(
    `a log that cannot be removed from ${opened ? 'an open' : 'a closed'} folder is told of, keeps no other back and goes the next time`,
    permissions,
    async (t) => {
      const f = await setup(t);
      const stuck = await f.leave(0, { owner: 'deleted' });
      for (let i = 0; i < 3; i++) await f.leave(0, { owner: 'deleted' });
      const folder = join(f.terminals, stuck);
      await chmod(folder, 0o500);
      if (opened) await f.start();
      await f.logs.forget(['deleted']);
      assert.deepEqual(await f.left(), [stuck]);
      assert.equal(f.failures.length, 1);
      // Nor does it keep back what comes after the terminals
      assert.deepEqual(f.operations.told, [['forget', 'deleted']]);
      await chmod(folder, 0o700);
      await f.logs.sweep();
      assert.deepEqual(await f.left(), []);
      assert.equal(f.failures.length, 1);
    },
  );

test(
  'an ended run that cannot be removed keeps no other of its project back',
  permissions,
  async (t) => {
    const f = await setup(t);
    const runs = join(f.projects, 'a', 'background_jobs');
    const [stuck, other] = ['2147483646-1-aa', '2147483646-1-bb'];
    for (const name of [stuck, other]) {
      await mkdir(join(runs, name), { recursive: true });
      await writeFile(join(runs, name, 'run-1.log'), '');
    }
    await chmod(join(runs, stuck), 0o500);
    await f.logs.sweep();
    assert.deepEqual(await readdir(runs), [stuck]);
    await chmod(join(runs, stuck), 0o700);
    await f.logs.sweep();
    assert.deepEqual(await readdir(runs), []);
  },
);

test('a step of the sweep that fails keeps none of the others back', async (t) => {
  const f = await setup(t);
  // No folder of projects, but a file of that name
  await writeFile(f.projects, '');
  const old = await f.leave(8, { managedCommand: command });
  await f.logs.sweep();
  assert.ok(f.failures.length);
  assert.equal((await f.left()).includes(old), false);
  assert.deepEqual(f.operations.told, [['forget'], ['drop', 7]]);
});

test(
  'a tab whose record cannot be read just now keeps it and its log',
  permissions,
  async (t) => {
    const f = await setup(t);
    const tab = await f.leave(8);
    const record = join(f.terminals, tab, 'metadata.json');
    await chmod(record, 0);
    await f.logs.sweep();
    assert.equal(f.failures.length, 1);
    await chmod(record, 0o600);
    assert.deepEqual(await f.left(), [tab]);
    const [listed] = await (await f.start()).terminals.list('kept');
    assert.equal(listed?.id, tab);
  },
);

for (const opened of [false, true])
  test(`closing stops the sweep of ${opened ? 'an open' : 'a closed'} folder on the way, and nothing is removed after it`, async (t) => {
    const f = await setup(t);
    await f.leaveMany();
    let closing: Promise<void> | undefined;
    if (opened) {
      const services = await f.start();
      const { discard } = services.terminals;
      services.terminals.discard = (unwanted) => {
        let asked = 0;
        return discard.call(services.terminals, (...terminal) => {
          if (++asked === 10) closing = f.logs.close();
          return unwanted(...terminal);
        });
      };
    } else
      f.during.part = (before) => {
        if (before === 1) closing = f.logs.close();
      };
    await f.logs.sweep();
    await closing;
    const left = await f.left();
    assert.ok(left.length > 0 && left.length < 120, String(left.length));
    // Nor is the record of operations touched
    assert.deepEqual(f.operations.told, []);
    await f.logs.sweep();
    await f.logs.forget(['kept']);
    assert.deepEqual(await f.left(), left);
  });

test('the parts of a closed folder leave other work its turn', async (t) => {
  const f = await setup(t);
  await f.leaveMany();
  let turn = 0;
  let count = setImmediate(function next() {
    turn++;
    count = setImmediate(next);
  });
  t.after(() => clearImmediate(count));
  const turns: number[] = [];
  f.during.part = () => turns.push(turn);
  await f.logs.sweep();
  assert.equal(turns.length, 3);
  assert.equal(new Set(turns).size, 3, turns.join());
});

test('closing does not wait for what takes long to go', async (t) => {
  const f = await setup(t);
  let started!: () => void;
  const begun = new Promise<void>((resolve) => (started = resolve));
  const long = new AbortController();
  t.after(() => long.abort());
  f.operations.drop = () => {
    started();
    return delay(60_000, undefined, { signal: long.signal }).catch(() => {});
  };
  void f.logs.sweep();
  await begun;
  const before = performance.now();
  await f.logs.close();
  assert.ok(performance.now() - before < 30_000);
});

test('a clock that was wrong at the start and is put right does not stop the daily sweep', async (t) => {
  const f = await setup(t);
  let sweeps = 0;
  f.logs.sweep = async () => {
    sweeps++;
  };
  const hour = 60 * 60 * 1000;
  const right = Date.now();
  let now = right + 30 * DAY;
  t.mock.method(Date, 'now', () => now);
  // A real timer does not go by the clock, as the mocked one does
  let hourly!: () => void;
  t.mock.method(globalThis, 'setInterval', (action: () => void) => {
    hourly = action;
    return { unref() {} };
  });
  f.logs.start();
  assert.equal(sweeps, 1);
  now = right;
  hourly();
  assert.equal(sweeps, 2);
  now += 23 * hour;
  hourly();
  assert.equal(sweeps, 2);
  now += hour;
  hourly();
  assert.equal(sweeps, 3);
});

test('it sweeps at the start and once a day, by the clock, until it is closed', async (t) => {
  const f = await setup(t);
  let sweeps = 0;
  f.logs.sweep = async () => {
    sweeps++;
  };
  const hour = 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  f.logs.start();
  assert.equal(sweeps, 1);
  t.mock.timers.tick(23 * hour);
  assert.equal(sweeps, 1);
  t.mock.timers.tick(hour);
  assert.equal(sweeps, 2);
  // The computer slept for two days: the timer saw an hour of it
  t.mock.timers.setTime(Date.now() + 47 * hour);
  sweeps = 0;
  t.mock.timers.tick(hour);
  assert.equal(sweeps, 1);
  await f.logs.close();
  t.mock.timers.tick(48 * hour);
  assert.equal(sweeps, 1);
});

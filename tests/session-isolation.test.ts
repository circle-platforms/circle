import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  readdirSync,
  statSync,
  utimesSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentRuntime } from '../src/runtime.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { SessionRuntimeManager } from '../src/session_manager.js';
import { SessionOccupiedError, sessionOccupied } from '../src/session_lock.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../src/types.js';
import {
  cleanup,
  instructionCeilingFor,
  isolatedRuntimeOptions,
  isolatedUserHome,
  processEnded,
  scratch,
  until,
  writtenPids,
} from './helpers.js';

function gate() {
  let entered!: () => void;
  let finish!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return {
    ready,
    finish,
    reply: async (request: ModelRequest): Promise<ModelResponse> => {
      entered();
      await Promise.race([
        released,
        new Promise<never>((_, reject) => {
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true },
          );
        }),
      ]);
      request.signal.throwIfAborted();
      return {
        message: {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: 'done',
        },
        usage: emptyUsage(),
      };
    },
  };
}
function child(script: string, home: string, workspace: string): ChildProcess {
  return spawn(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CIRCLE_HOME: home,
        TEST_HOME: home,
        TEST_WORKSPACE: workspace,
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    },
  );
}
async function message(process: ChildProcess): Promise<any> {
  const result = await Promise.race([
    once(process, 'message'),
    once(process, 'exit').then(([code]) => {
      throw new Error(`child exited ${code} before replying`);
    }),
  ]);
  return result[0];
}
const moduleUrl = (name: string) =>
  JSON.stringify(pathToFileURL(join(process.cwd(), 'src', name + '.ts')).href);

test('session manager runs same-directory sessions concurrently with separate requests and stored histories', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const a = gate(),
    b = gate();
  const modelA = new ScriptedModel([a.reply]),
    modelB = new ScriptedModel([b.reply]);
  const models = [modelA, modelB];
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: models.shift(),
          headless: true,
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const first = manager.create(workspace);
  const runningA = first.harness.run('only A');
  await a.ready;
  await assert.rejects(first.newSession(), /a turn is running/);
  const second = manager.create(workspace);
  const runningB = second.harness.run('only B');
  await b.ready;
  assert.equal(manager.open(workspace, first.session.id), first);
  assert.equal(first.busy, true);
  assert.equal(second.busy, true);
  assert.deepEqual(
    modelA.requests[0]!.messages.filter((item) => item.role === 'user').map(
      (item) => item.content,
    ),
    ['only A'],
  );
  assert.deepEqual(
    modelB.requests[0]!.messages.filter((item) => item.role === 'user').map(
      (item) => item.content,
    ),
    ['only B'],
  );
  b.finish();
  await runningB;
  assert.equal(first.busy, true);
  a.finish();
  await runningA;
  assert.deepEqual(
    first.store
      .messages(first.session.id)
      .filter((item) => item.role === 'user')
      .map((item) => item.content),
    ['only A'],
  );
  assert.deepEqual(
    second.store
      .messages(second.session.id)
      .filter((item) => item.role === 'user')
      .map((item) => item.content),
    ['only B'],
  );
});

test('deletion blocks new work, cancels only the target and keeps its lease until history is deleted', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const a = gate(),
    b = gate();
  const models = [new ScriptedModel([a.reply]), new ScriptedModel([b.reply])];
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: models.shift(),
          headless: true,
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const first = manager.create(workspace),
    second = manager.create(workspace);
  const runningA = first.harness.run('A').catch(() => {});
  const runningB = second.harness.run('B');
  await Promise.all([a.ready, b.ready]);
  await assert.rejects(manager.delete(first.session.id), /confirm stopping/);
  const deletion = manager.delete(first.session.id, { confirmed: true });
  assert.equal(manager.lifecycle(first.session.id), 'deleting');
  assert.throws(() => manager.open(workspace, first.session.id), /deleting/);
  assert.equal(sessionOccupied(home, first.session.id), true);
  await deletion;
  await runningA;
  assert.equal(manager.lifecycle(first.session.id), 'deleted');
  assert.equal(sessionOccupied(home, first.session.id), false);
  const reader = new CheckpointStore(home);
  cleanup(t, () => reader.close());
  assert.equal(reader.get(first.session.id), undefined);
  assert.equal(second.busy, true);
  await assert.rejects(first.harness.run('late prompt'), /closing/);
  await assert.rejects(first.userShells.run('echo late'), /Busy/);
  await assert.rejects(first.compact(), /closing/);
  await assert.rejects(first.initialize(), /closing/);
  await assert.rejects(first.reloadIntegrations(), /closing/);
  b.finish();
  await runningB;
  assert.equal(reader.messages(second.session.id).at(-1)?.content, 'done');
});

test('failed deletion preserves history and ownership and can retry cleanup', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: new ScriptedModel(),
          headless: true,
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const runtime = manager.create(workspace),
    id = runtime.session.id;
  const original = runtime.jobs.close.bind(runtime.jobs);
  runtime.jobs.close = async () => {
    throw new Error('cleanup failed');
  };
  await assert.rejects(manager.delete(id), /cleanup failed/);
  assert.ok(runtime.store.get(id));
  assert.equal(sessionOccupied(home, id), true);
  assert.equal(manager.lifecycle(id), 'deleting');
  runtime.jobs.close = original;
  await manager.delete(id);
  assert.equal(manager.lifecycle(id), 'deleted');
  assert.equal(sessionOccupied(home, id), false);
});

test('external deletion cleanup runs before history removal and lease release, and failure is retryable', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  let fail = true;
  let runtime!: AgentRuntime;
  const deleted: string[][] = [];
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: new ScriptedModel(),
          headless: true,
          beforeDelete: async () => {
            assert.ok(runtime.store.get(runtime.session.id));
            assert.equal(sessionOccupied(home, runtime.session.id), true);
            assert.equal(runtime.busy, false);
            if (fail) throw new Error('external browser cleanup failed');
          },
          afterDelete: (ids) => {
            for (const id of ids)
              assert.equal(runtime.store.get(id), undefined);
            deleted.push(ids);
          },
        }),
      ),
  );
  cleanup(t, () => manager.close());
  runtime = manager.create(workspace);
  const id = runtime.session.id;
  const subagent = runtime.store.create(workspace, 'm', 'one', undefined, id);
  await runtime.userShells.run('echo printed');
  const { folder } = runtime.jobs;
  assert.ok(existsSync(join(folder, 'run-1.log')));
  await assert.rejects(manager.delete(id), /external browser cleanup failed/);
  assert.ok(runtime.store.get(id));
  assert.equal(sessionOccupied(home, id), true);
  // Nothing kept by its id is let go while the conversation is there
  assert.deepEqual(deleted, []);
  assert.ok(existsSync(join(folder, 'run-1.log')));
  fail = false;
  await manager.delete(id);
  assert.equal(manager.lifecycle(id), 'deleted');
  assert.equal(sessionOccupied(home, id), false);
  assert.deepEqual(deleted, [[id, subagent.id]]);
  await until(() => !existsSync(folder));
});

test('conversations that go with a deleted one are closed, cannot be opened, and go in one step or not at all', async (t) => {
  const [home, workspace] = [scratch(t), scratch(t)];
  let deleting: AgentRuntime | undefined;
  let others: string[] = [];
  const gone: string[][] = [];
  const manager = new SessionRuntimeManager(
    (folder, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace: folder,
          home,
          session,
          settings: defaultSettings(),
          model: new ScriptedModel(),
          headless: true,
          beforeDelete: async () => {
            for (const other of others) {
              await manager.join(deleting!.session.id, other);
              assert.throws(
                () => manager.open(workspace, other),
                /deleting or deleted/,
              );
            }
            return others;
          },
          afterDelete: (ids) => gone.push(ids),
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const store = new CheckpointStore(home);
  cleanup(t, () => store.close());
  const said = (content: string) => [
    { id: content, role: 'user' as const, content },
  ];
  // One is open here, one is not; one has a subagent. Nobody names the last
  const open = manager.create(workspace);
  open.store.append(open.session.id, said('one'));
  open.yieldLease();
  const closed = store.create(workspace, 'm', 'two').id;
  const subagent = store.create(workspace, 'm', 'its', undefined, closed).id;
  const stays = store.create(workspace, 'm', 'three').id;
  others = [open.session.id, closed];
  deleting = manager.create(workspace);
  deleting.store.append(deleting.session.id, said('two'));
  const all = [deleting.session.id, open.session.id, closed, subagent];
  const left = () => all.filter((id) => store.get(id));
  // Another Circle has one of them
  const elsewhere = new CheckpointStore(home);
  cleanup(t, () => elsewhere.close());
  elsewhere.claimSession(closed);
  await assert.rejects(manager.delete(deleting.session.id), (error) => {
    assert.ok(error instanceof SessionOccupiedError);
    return true;
  });
  const allStay = () => {
    assert.deepEqual(left(), all);
    assert.deepEqual(gone, []);
    assert.deepEqual(
      all.map((id) => manager.lifecycle(id)),
      ['deleting', 'open', 'open', 'open'],
    );
  };
  allStay();
  assert.equal(open.isClosing, true);
  assert.equal(manager.get(open.session.id), undefined);
  manager.open(workspace, open.session.id).yieldLease();
  elsewhere.releaseSession(closed);
  // The database refuses the last of them, when the others are out of it already
  const db = new DatabaseSync(join(home, 'circle.sqlite'));
  cleanup(t, () => db.close());
  db.exec(
    `CREATE TRIGGER refuse BEFORE DELETE ON sessions WHEN OLD.id = '${subagent}' BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
  );
  await assert.rejects(manager.delete(deleting.session.id), /disk is full/);
  allStay();
  db.exec('DROP TRIGGER refuse');
  await manager.delete(deleting.session.id);
  assert.deepEqual(left(), []);
  assert.deepEqual(gone, [all]);
  assert.deepEqual(
    all.map((id) => manager.lifecycle(id)),
    all.map(() => 'deleted'),
  );
  assert.ok(store.get(stays));
  assert.deepEqual([...manager.values()], []);
});

test('a deletion is over when the conversation is gone, and quitting waits for its files only for a moment', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const picture = (runtime: AgentRuntime) => {
    const folder = join(runtime.sandbox.offloadRoot!, 'pasted_images');
    const path = join(folder, `${randomBytes(8).toString('hex')}.png`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, 'a picture');
    runtime.store.append(runtime.session.id, [
      { id: path, role: 'user', content: `@${path}` },
    ]);
    return path;
  };
  for (const [long, during] of [
    [false, false],
    [true, false],
    [true, true],
  ]) {
    const manager = new SessionRuntimeManager(
      (folder, session) =>
        new AgentRuntime(
          isolatedRuntimeOptions(t, {
            workspace: folder,
            home,
            session,
            settings: defaultSettings(),
            model: new ScriptedModel(),
            headless: true,
          }),
        ),
    );
    const runtime = manager.create(workspace);
    const { id } = runtime.session;
    const path = picture(runtime);
    const { store } = runtime;
    const search = store.namedFiles.bind(store);
    let searched = 0;
    // A history that takes long to read, or one that has been read soon after
    store.namedFiles = async (files) => {
      for (; long || searched < 3; searched++) {
        await nextTurn();
        await search(files);
      }
      return search(files);
    };
    const deletion = manager.delete(id);
    if (!during) await deletion;
    assert.equal(manager.lifecycle(id), during ? 'deleting' : 'deleted');
    assert.ok(existsSync(path));
    await manager.close();
    await deletion;
    assert.equal(manager.lifecycle(id), 'deleted');
    assert.equal(existsSync(path), long);
    assert.ok(searched >= 3);
  }
});

test('deleting a conversation removes its output also from the folder it moved away from', async (t) => {
  const home = scratch(t);
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: new ScriptedModel([]),
          headless: true,
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const runtime = manager.create(scratch(t));
  const { id, workspace } = runtime.session;
  await runtime.userShells.run('echo printed');
  const target = scratch(t);
  const moved = await manager.replace(
    id,
    target,
    () => {
      const store = new CheckpointStore(home);
      store.bindExecution(id, workspace, target, target);
      store.close();
    },
    () => assert.fail('it can move'),
  );
  await moved.userShells.run('echo printed');
  const output = [runtime, moved].map(({ jobs }) =>
    join(jobs.folder, 'run-1.log'),
  );
  assert.notEqual(output[0], output[1]);
  assert.deepEqual(output.map(existsSync), [true, true]);
  await manager.delete(id);
  await until(() => !output.some(existsSync));
});

test('shutdown cannot race a deletion into reporting deleted while history remains', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: new ScriptedModel(),
          headless: true,
        }),
      ),
  );
  const runtime = manager.create(workspace),
    id = runtime.session.id;
  const closing = manager.close();
  await assert.rejects(manager.delete(id), /manager is closing/);
  await assert.rejects(runtime.deleteSession(), /already closing/);
  await closing;
  const reader = new CheckpointStore(home);
  cleanup(t, () => reader.close());
  assert.ok(reader.get(id));
});

test('deleting a session removes only its own and its descendants approval records', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const manager = new SessionRuntimeManager(
    (workspace, session) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session,
          settings: defaultSettings(),
          model: new ScriptedModel(),
          headless: true,
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const first = manager.create(workspace),
    second = manager.create(workspace);
  const childSession = first.store.create(
    workspace,
    'scripted',
    'child',
    undefined,
    first.session.id,
  );
  for (const id of [first.session.id, childSession.id, second.session.id])
    first.policy.store.record(id, 'always', 'execute', 'echo *', 'test');
  await manager.delete(first.session.id);
  assert.deepEqual(second.policy.store.rules(first.session.id), []);
  assert.deepEqual(second.policy.store.log(first.session.id), []);
  assert.deepEqual(second.policy.store.rules(childSession.id), []);
  assert.equal(second.policy.store.rules(second.session.id).length, 1);
});

for (const leaseOwner of ['root', 'child'] as const) {
  test(`a compromised ${leaseOwner} heartbeat stops owned processes and extensions without affecting other sessions or readable history`, async (t) => {
    const home = scratch(t),
      workspace = scratch(t),
      pending = gate();
    const model = new ScriptedModel([pending.reply]);
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace,
        home,
        settings: defaultSettings(),
        model,
        headless: true,
      }),
    );
    cleanup(t, () => runtime.close());
    const leaseId =
      leaseOwner === 'root'
        ? runtime.session.id
        : runtime.store.create(
            workspace,
            'scripted',
            '',
            undefined,
            runtime.session.id,
          ).id;
    const otherPending = gate();
    const other = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace,
        home,
        settings: defaultSettings(),
        model: new ScriptedModel([otherPending.reply]),
        headless: true,
      }),
    );
    cleanup(t, () => other.close());
    const otherRunning = other.harness.run('other session stays in flight');
    await otherPending.ready;
    const script = join(workspace, 'background.cjs');
    writeFileSync(
      script,
      `const fs = require('node:fs');
    fs.writeFileSync('background.pid.tmp', String(process.pid) + '\\n');
    fs.renameSync('background.pid.tmp', 'background.pid');
    setInterval(() => { if (fs.existsSync('trigger')) fs.writeFileSync('forbidden', 'late write'); }, 10);`,
    );
    const job = await runtime.jobs.startShell(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
      { sessionId: runtime.session.id, startedBy: 'model' },
    );
    const pidPath = join(workspace, 'background.pid');
    await until(() => (writtenPids(pidPath)?.[0] ?? 0) > 0, {
      label: 'background process started',
    });
    const pid = writtenPids(pidPath)![0]!;
    assert.ok(Number.isInteger(pid) && pid > 0);
    let extensionsAborted = false;
    let closingExtensions!: () => void;
    const extensionCleanup = new Promise<void>((resolve) => {
      closingExtensions = resolve;
    });
    const originalExtensionClose = runtime.extensions.close.bind(
      runtime.extensions,
    );
    runtime.extensions.close = async (...args) => {
      extensionsAborted = true;
      closingExtensions();
      await originalExtensionClose(...args);
    };
    const lost = new Promise<void>((resolve) =>
      runtime.bus.subscribe((event) => {
        if (event.payload.session_ownership_lost) resolve();
      }),
    );
    const running = runtime.harness
      .run('blocked until cancellation')
      .catch(() => {});
    await pending.ready;
    const lock = join(
      home,
      'session-locks',
      createHash('sha256').update(leaseId).digest('hex') + '.lock',
    );
    // Another Circle has taken it: a lock that is only gone is taken again
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    writeFileSync(
      lock.replace(/lock$/, 'owner'),
      JSON.stringify({ mark: 'another', pid: process.ppid, host: hostname() }),
    );
    await Promise.race([
      lost,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error('ownership compromise was not detected')),
          10000,
        );
        timer.unref();
      }),
    ]);
    await running;
    // Observe the next cleanup stage rather than racing native process exit
    // against a five-second host-speed limit. The actual PID check stays below.
    await extensionCleanup;
    assert.equal(extensionsAborted, true);
    assert.notEqual(runtime.jobs.get(job.id)?.status, 'running');
    // Signal 0 still finds a killed process the system has not reaped yet: on Linux the
    // shell forked the command, so Circle is not its parent. Ask whether it still runs.
    await until(() => processEnded(pid), {
      label: `the background process ${pid} to end`,
    });
    writeFileSync(join(workspace, 'trigger'), '');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(join(workspace, 'forbidden')), false);
    assert.equal(other.busy, true);
    assert.ok(runtime.store.get(runtime.session.id));
    assert.ok(runtime.store.messages(runtime.session.id).length > 0);
    await assert.rejects(
      () =>
        runtime.jobs.startShell('echo late', { sessionId: runtime.session.id }),
      /closed/,
    );
    await assert.rejects(runtime.harness.run('must not send another request'));
    await assert.rejects(runtime.compact());
    await assert.rejects(runtime.initialize());
    await assert.rejects(runtime.reloadIntegrations());
    await assert.rejects(runtime.userShells.run('echo must-not-run'), /Busy/);
    assert.equal(model.requests.length, 1);
    otherPending.finish();
    await otherRunning;
  });
}

test('deletion holds the parent lease while collecting and deleting descendants', (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const store = new CheckpointStore(home),
    other = new CheckpointStore(home);
  cleanup(t, () => store.close());
  cleanup(t, () => other.close());
  const parent = store.create(workspace, 'scripted');
  const childSession = store.create(
    workspace,
    'scripted',
    '',
    undefined,
    parent.id,
  );
  store.delete(parent.id, (ids) => {
    assert.deepEqual(new Set(ids), new Set([parent.id, childSession.id]));
    assert.throws(
      () => other.create(workspace, 'scripted', '', 'late-child', parent.id),
      SessionOccupiedError,
    );
  });
  assert.equal(other.get(parent.id), undefined);
  assert.equal(other.get(childSession.id), undefined);
  assert.equal(other.get('late-child'), undefined);
});

test('resuming a session deleted after discovery fails before constructing runtime resources and releases ownership', (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const store = new CheckpointStore(home),
    session = store.create(workspace, 'scripted');
  cleanup(t, () => store.close());
  const original = CheckpointStore.prototype.claimSession;
  CheckpointStore.prototype.claimSession = function (id, compromised) {
    if (id === session.id) store.delete(id);
    original.call(this, id, compromised);
  };
  try {
    assert.throws(
      () =>
        new AgentRuntime(
          isolatedRuntimeOptions(t, {
            workspace,
            home,
            session: session.id,
            settings: defaultSettings(),
            model: new ScriptedModel(),
            headless: true,
          }),
        ),
      /unknown session/,
    );
  } finally {
    CheckpointStore.prototype.claimSession = original;
  }
  assert.equal(sessionOccupied(home, session.id), false);
});

test('a live child process owns its session; other sessions and history readers remain independent', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const worker = child(
    `
    import { AgentRuntime } from ${moduleUrl('runtime')};
    import { defaultSettings } from ${moduleUrl('settings')};
    import { ScriptedModel } from ${moduleUrl('testing')};
    const runtime = new AgentRuntime({ workspace:process.env.TEST_WORKSPACE, home:process.env.TEST_HOME, userHome:${JSON.stringify(isolatedUserHome(t))}, instructionCeiling:${JSON.stringify(instructionCeilingFor(workspace))}, settings:defaultSettings(), model:new ScriptedModel(), headless:true });
    process.send({ id:runtime.session.id });
    process.on('message', async () => { await runtime.close(); process.send({ closed:true }); process.disconnect(); });
  `,
    home,
    workspace,
  );
  cleanup(t, async () => {
    if (worker.exitCode === null && worker.signalCode === null) {
      const exited = once(worker, 'exit');
      worker.kill('SIGKILL');
      await exited;
    }
  });
  const { id } = await message(worker);
  const reader = new CheckpointStore(home);
  cleanup(t, () => reader.close());
  assert.ok(reader.get(id));
  assert.throws(
    () =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace,
          home,
          session: id,
          settings: defaultSettings(),
          model: new ScriptedModel(),
          headless: true,
        }),
      ),
    SessionOccupiedError,
  );
  assert.throws(
    () =>
      reader.append(id, [
        { id: 'foreign', role: 'user', content: 'wrong writer' },
      ]),
    SessionOccupiedError,
  );
  assert.throws(() => reader.select(id, null), SessionOccupiedError);
  assert.throws(() => reader.delete(id), SessionOccupiedError);
  assert.throws(
    () => reader.create(workspace, 'scripted', '', id),
    SessionOccupiedError,
  );
  assert.throws(
    () => reader.create(workspace, 'scripted', '', 'foreign-child', id),
    SessionOccupiedError,
  );
  const independent = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([
        { message: { id: 'ok', role: 'assistant', content: 'independent' } },
      ]),
      headless: true,
    }),
  );
  await independent.harness.run('other terminal');
  await independent.close();
  assert.equal(sessionOccupied(home, id), true);
  const closed = message(worker);
  worker.send('close');
  assert.deepEqual(await closed, { closed: true });
  const resumed = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      session: id,
      settings: defaultSettings(),
      model: new ScriptedModel(),
      headless: true,
    }),
  );
  await resumed.close();
});

test('a killed owner can be recovered after the heartbeat lease becomes stale', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const worker = child(
    `
    import { acquireSessionLease } from ${moduleUrl('session_lock')};
    acquireSessionLease(process.env.TEST_HOME, 'crashed');
    process.send({ ready:true });
    setInterval(() => {}, 1000);
  `,
    home,
    workspace,
  );
  cleanup(t, () => {
    worker.kill('SIGKILL');
  });
  await message(worker);
  const lock = join(
    home,
    'session-locks',
    readdirSync(join(home, 'session-locks'))[0]!,
  );
  const initial = statSync(lock).mtimeMs;
  // The owner refreshes its lease every 5 seconds (session_lock.ts).
  await until(() => statSync(lock).mtimeMs > initial, {
    timeout: 15000,
    label: 'the live owner to refresh its heartbeat',
  });
  const exited = once(worker, 'exit');
  worker.kill('SIGKILL');
  await exited;
  assert.equal(sessionOccupied(home, 'crashed'), true);
  // Advance only this synthetic dead owner's lease age; no live lease is forced away.
  const stale = new Date(Date.now() - 60000);
  utimesSync(lock, stale, stale);
  assert.equal(sessionOccupied(home, 'crashed'), false);
  const { acquireSessionLease } = await import('../src/session_lock.js');
  const lease = acquireSessionLease(home, 'crashed');
  lease.assertActive();
  lease.release();
});

test('settings changes from real concurrent processes retain every read-modify-write update', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  saveSettings(defaultSettings(), home);
  const workers = ['A', 'B'].map((name) =>
    child(
      `
    import { saveSettingsChange } from ${moduleUrl('settings')};
    process.send({ ready:true });
    process.on('message', () => {
      for (let i=0; i<15; i++) saveSettingsChange(process.env.TEST_HOME, saved => {
        saved.variables[${JSON.stringify(name)}] = String(Number(saved.variables[${JSON.stringify(name)}] || 0) + 1);
        saved.counter = Number(saved.counter || 0) + 1;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2);
      });
      process.send({ done:true }); process.disconnect();
    });
  `,
      home,
      workspace,
    ),
  );
  cleanup(t, () => {
    for (const worker of workers) worker.kill('SIGKILL');
  });
  await Promise.all(workers.map(message));
  const completed = workers.map(message);
  for (const worker of workers) worker.send('start');
  await Promise.all(completed);
  const saved = loadSettings(home);
  assert.equal(saved.counter, 30);
  assert.deepEqual(saved.variables, { A: '15', B: '15' });
});

test('an occupied session opens view-only and a turn names how to fork it', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const owner = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([
        { message: { id: 'ok', role: 'assistant', content: 'stored reply' } },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => owner.close());
  await owner.harness.run('hello from the owner');
  const viewer = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      session: owner.session.id,
      settings: defaultSettings(),
      model: new ScriptedModel(),
      headless: true,
      inspect: true,
    }),
  );
  cleanup(t, () => viewer.close());
  assert.equal(viewer.viewOnly, true);
  assert.match(
    viewer.harness.messages.map((message) => message.content).join('\n'),
    /hello from the owner/,
  );
  assert.match(
    viewer.harness.messages.map((message) => message.content).join('\n'),
    /stored reply/,
  );
  await assert.rejects(
    () => viewer.harness.run('continue here'),
    /circle --fork/,
  );
  assert.equal(sessionOccupied(home, owner.session.id), true);
  await viewer.close();
  assert.equal(sessionOccupied(home, owner.session.id), true);
});

test('a background turn and its queue release the lock after the session leaves the screen', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const first = gate();
  const queued = gate();
  const owner = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([first.reply, queued.reply]),
      headless: true,
    }),
  );
  cleanup(t, () => owner.close());
  const running = owner.harness.run('hello from the owner');
  await first.ready;
  owner.harness.queue('and then', 'followUp');
  owner.yieldLease();
  assert.equal(sessionOccupied(home, owner.session.id), true);
  first.finish();
  await queued.ready;
  assert.equal(sessionOccupied(home, owner.session.id), true);
  queued.finish();
  await running;
  assert.equal(sessionOccupied(home, owner.session.id), false);
  const next = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      session: owner.session.id,
      settings: defaultSettings(),
      model: new ScriptedModel([
        { message: { id: 'next', role: 'assistant', content: 'taken over' } },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => next.close());
  assert.equal(next.viewOnly, false);
  assert.equal(sessionOccupied(home, owner.session.id), true);
});

test('coming back before a background turn finishes keeps the lock', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const held = gate();
  const owner = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([held.reply]),
      headless: true,
    }),
  );
  cleanup(t, () => owner.close());
  const running = owner.harness.run('hello from the owner');
  await held.ready;
  owner.yieldLease();
  assert.equal(owner.resumeLease(), true);
  held.finish();
  await running;
  assert.equal(sessionOccupied(home, owner.session.id), true);
});

test('leaving an idle session releases it for another terminal', async (t) => {
  const home = scratch(t),
    workspace = scratch(t);
  const owner = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([
        { message: { id: 'ok', role: 'assistant', content: 'stored reply' } },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => owner.close());
  await owner.harness.run('hello from the owner');
  assert.equal(sessionOccupied(home, owner.session.id), true);
  owner.yieldLease();
  assert.equal(sessionOccupied(home, owner.session.id), false);
  const next = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      session: owner.session.id,
      settings: defaultSettings(),
      model: new ScriptedModel([
        { message: { id: 'next', role: 'assistant', content: 'taken over' } },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => next.close());
  assert.equal(next.viewOnly, false);
  await next.harness.run('continue here');
  assert.equal(owner.resumeLease(), false);
  assert.equal(owner.viewOnly, true);
  await next.close();
  assert.equal(owner.resumeLease(), true);
  assert.equal(owner.viewOnly, false);
});

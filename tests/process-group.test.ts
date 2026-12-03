import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  groupHasLiveMember,
  killProcessTree,
  signalProcessGroup,
  stopProcessTree,
  taskkillTree,
} from '../src/process_group.js';

const posix = process.platform !== 'win32';

test('a live group is signalled and stops', { skip: !posix }, async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  await once(child, 'spawn');
  assert.equal(await groupHasLiveMember(child.pid!), true);
  const exited = once(child, 'exit');
  assert.equal(await signalProcessGroup(child.pid!, 'SIGTERM'), true);
  await exited;
  // Gone and reaped: nothing has the id any more.
  assert.equal(await signalProcessGroup(child.pid!, 'SIGTERM'), false);
});

test(
  'macOS refusing a group of only exited members is a stopped group, not an error',
  { skip: !posix },
  async (t) => {
    const child = spawn(process.execPath, ['-e', ''], {
      detached: true,
      stdio: 'ignore',
    });
    await once(child, 'exit');
    const refuse = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    t.mock.method(process, 'kill', () => {
      throw refuse;
    });
    assert.equal(await signalProcessGroup(child.pid!, 'SIGTERM'), false);
  },
);

test(
  'a refusal while a live member remains still fails',
  { skip: !posix },
  async (t) => {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    await once(child, 'spawn');
    t.after(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* already stopped */
      }
    });
    const kill = process.kill.bind(process);
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals) => {
      if (pid === -child.pid!)
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return kill(pid, signal);
    });
    await assert.rejects(signalProcessGroup(child.pid!, 'SIGTERM'), /EPERM/);
    t.mock.restoreAll();
  },
);

/** A process as Node describes one it started: running until it has an exit code or a signal. */
const started = (
  state: Partial<Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>> = {},
): ChildProcess =>
  ({ pid: 4321, exitCode: null, signalCode: null, ...state }) as ChildProcess;
/** A taskkill that only records what it was asked. */
const recorded = () => {
  const calls: string[][] = [];
  return {
    calls,
    run: (file: string, args: string[], done: () => void) => {
      calls.push([file, ...args]);
      done();
    },
  };
};

test('taskkill is given a running process by its PID, with all it started, by force', async () => {
  const taskkill = recorded();
  await taskkillTree(started(), taskkill.run);
  assert.deepEqual(taskkill.calls, [['taskkill', '/PID', '4321', '/T', '/F']]);
});

test("taskkill is not given a process that has ended: its PID may be another program's by now", async () => {
  for (const state of [
    { exitCode: 0 },
    { exitCode: 1 },
    { signalCode: 'SIGTERM' as const },
  ]) {
    const taskkill = recorded();
    await taskkillTree(started(state), taskkill.run);
    assert.deepEqual(taskkill.calls, [], JSON.stringify(state));
  }
});

test('a process that never started has no tree for taskkill', async () => {
  const taskkill = recorded();
  await taskkillTree(started({ pid: undefined }), taskkill.run);
  assert.deepEqual(taskkill.calls, []);
});

test('on Windows a tree is ended by taskkill, forced or not, and elsewhere never', async () => {
  for (const force of [false, true]) {
    const taskkill = recorded();
    await killProcessTree(started(), force, 'win32', taskkill.run);
    assert.deepEqual(taskkill.calls, [
      ['taskkill', '/PID', '4321', '/T', '/F'],
    ]);
  }
  const taskkill = recorded();
  // No process has this id: the signal finds nothing, which is no error
  await killProcessTree(
    started({ pid: 2 ** 22 + 4321 }),
    true,
    'linux',
    taskkill.run,
  );
  assert.deepEqual(taskkill.calls, []);
});

test('stopping a tree on Windows asks taskkill once when the process ends in time, and twice when it does not', async () => {
  const ending = started();
  const once_ = recorded();
  stopProcessTree(ending, 20, 'win32', (file, args, done) => {
    once_.run(file, args, done);
    // The first taskkill ended it, as Node reports a process taskkill has ended
    (ending as { exitCode: number | null }).exitCode = 1;
  });
  const lasting = started();
  const twice = recorded();
  stopProcessTree(lasting, 20, 'win32', twice.run);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(once_.calls.length, 1);
  assert.equal(twice.calls.length, 2);
});

test('a stop that is cancelled sends no second kill', async () => {
  const taskkill = recorded();
  const cancel = stopProcessTree(started(), 20, 'win32', taskkill.run);
  cancel();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(taskkill.calls.length, 1);
});

test(
  'on Windows, taskkill ends a real tree once and is not started again for the ended process',
  { skip: posix },
  async () => {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        stdio: 'ignore',
      },
    );
    await once(child, 'spawn');
    const exited = once(child, 'exit');
    await taskkillTree(child);
    await exited;
    const taskkill = recorded();
    await taskkillTree(child, taskkill.run);
    await killProcessTree(child, true, 'win32', taskkill.run);
    assert.deepEqual(taskkill.calls, []);
  },
);

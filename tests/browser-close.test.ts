import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { ChromeBrowser } from '../src/browser/chrome.js';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { AgentRuntime } from '../src/runtime.js';
import { SessionRuntimeManager } from '../src/session_manager.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import {
  cancellationFixture,
  cleanup,
  scratch,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';

function browserWithChild(child: ChildProcess) {
  const browser = new ChromeBrowser({
    executable: process.execPath,
    closeTimeout: 40,
  });
  const state = browser as any;
  state.child = child;
  state.cdp = { send: async () => {}, close: () => {} };
  return browser;
}

test('browser close waits for its actual owned descendant to exit before returning', async (t) => {
  const root = scratch(t);
  const fixture = await cancellationFixture(t, root);
  if (process.platform !== 'win32')
    writeFileSync(
      join(root, 'grandchild.cjs'),
      readFileSync(join(root, 'grandchild.cjs'), 'utf8') +
        "\nprocess.on('SIGTERM',()=>{});\n",
    );
  const child = spawn(process.execPath, [join(root, 'parent.cjs')], {
    cwd: root,
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  const browser = browserWithChild(child);
  cleanup(t, () => browser.close());
  await fixture.ready();
  const closing = browser.close();
  assert.equal(
    browser.close(),
    closing,
    'simultaneous closes share one cleanup',
  );
  await closing;
  assert(child.exitCode !== null || child.signalCode !== null);
  assert.equal(await fixture.release(), 'closed');
});

test(
  'browser close verifies actual descendants when a process group existence probe is refused',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = scratch(t);
    const fixture = await cancellationFixture(t, root);
    writeFileSync(
      join(root, 'grandchild.cjs'),
      readFileSync(join(root, 'grandchild.cjs'), 'utf8') +
        "\nprocess.on('SIGTERM',()=>{});\n",
    );
    const child = spawn(process.execPath, [join(root, 'parent.cjs')], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
    });
    const browser = browserWithChild(child);
    cleanup(t, () => browser.close());
    await fixture.ready();
    const kill = process.kill.bind(process);
    const probe = t.mock.method(
      process,
      'kill',
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -child.pid! && signal === 0)
          throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
        return kill(pid, signal);
      },
    );
    try {
      await browser.close();
    } finally {
      probe.mock.restore();
    }
    assert(child.exitCode !== null || child.signalCode !== null);
    assert.equal(await fixture.release(), 'closed');
    assert.equal(existsSync(join(root, 'late')), false);
  },
);

test(
  'refused descendant termination keeps browser cleanup retryable until the actual process exits',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = scratch(t);
    const fixture = await cancellationFixture(t, root);
    writeFileSync(
      join(root, 'grandchild.cjs'),
      readFileSync(join(root, 'grandchild.cjs'), 'utf8') +
        "\nprocess.on('SIGTERM',()=>{});\n",
    );
    const child = spawn(process.execPath, [join(root, 'parent.cjs')], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
    });
    const browser = browserWithChild(child);
    const state = browser as any;
    let closed = false;
    state.cdp.close = () => {
      closed = true;
    };
    cleanup(t, () => browser.close());
    const { pid: descendant } = await fixture.ready();
    const kill = process.kill.bind(process);
    const denied = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    const stop = t.mock.method(
      process,
      'kill',
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -child.pid! && signal === 'SIGKILL') throw denied;
        return kill(pid, signal);
      },
    );
    try {
      await assert.rejects(browser.close(), denied);
      assert.equal(closed, false);
      assert.equal(
        kill(descendant, 0),
        true,
        'the owned descendant is still alive',
      );
    } finally {
      stop.mock.restore();
    }
    await browser.close();
    assert.equal(closed, true);
    assert.equal(await fixture.release(), 'closed');
    assert.equal(existsSync(join(root, 'late')), false);
  },
);

test(
  'browser close escalates an ignored graceful signal and awaits the actual exit',
  { skip: process.platform === 'win32' },
  async (t) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)",
      ],
      {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    cleanup(t, () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const browser = browserWithChild(child);
    // The kill step hands back only once the killed process's exit has arrived: how long a busy machine takes to
    // deliver it is then no part of this check. That close itself waits for that exit is checked deterministically
    // below, with a stand-in.
    const state = browser as any;
    const stop = state.stopProcess.bind(browser);
    const steps: boolean[] = [];
    state.stopProcess = async (target: ChildProcess, force: boolean) => {
      steps.push(force);
      const exit = force ? once(target, 'exit') : undefined;
      await stop(target, force);
      await exit;
    };
    await browser.close();
    assert.deepEqual(steps, [false, true]);
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(child.exitCode, null);
  },
);

test(
  'a browser that exits just as it is force-stopped has stopped, though macOS refuses to signal it',
  { skip: process.platform === 'win32' },
  async (t) => {
    // Its own process group, as launch gives the browser; it exits at once
    const child = spawn(process.execPath, ['-e', ''], {
      detached: true,
      stdio: 'ignore',
    });
    cleanup(t, () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    });
    // Node reaps it only once this turn of the event loop ends. Until then its group holds
    // only an exited process, which macOS refuses to signal (EPERM), as when the browser
    // exits at the end of its grace period, before Node has seen the exit
    const state = () =>
      spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], {
        encoding: 'utf8',
      }).stdout.trim();
    const end = Date.now() + 10_000;
    while (!state().startsWith('Z'))
      if (Date.now() > end) throw Error(`the child did not exit: ${state()}`);
    const browser = browserWithChild(child);
    await (browser as any).stopProcess(child, true);
    await browser.close();
    assert.equal(child.exitCode, 0);
  },
);

test(
  'a browser group whose last member is still exiting has stopped, though macOS refuses to signal it (#416)',
  { skip: process.platform === 'win32' },
  async (t) => {
    // What macOS showed: ps lists a member running, the kill of the group is refused
    // (EPERM), and ps then lists the member as exiting, "?E", a state that runs no code
    // The listing as the process inspector gives it, in-process: no program to start, so no time bound to miss
    const group = 1_073_741_824;
    let listings = 0;
    let listing = (): string =>
      ++listings <= 1 ? `${group} Ss` : `${group} ?E\n${group} Z`;
    const signals: [number, NodeJS.Signals | number | undefined][] = [];
    const kill = process.kill.bind(process);
    t.mock.method(
      process,
      'kill',
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid !== -group) return kill(pid, signal);
        signals.push([pid, signal]);
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      },
    );
    let closed = false;
    const owning = () => {
      const browser = new ChromeBrowser({
        executable: process.execPath,
        closeTimeout: 1000,
        processLister: async () => listing(),
      });
      const owned = browser as any;
      owned.cdp = {
        close: () => {
          closed = true;
        },
      };
      owned.processGroups.add(group);
      return { browser, groups: owned.processGroups as Set<number> };
    };
    const exiting = owning();
    await exiting.browser.close();
    assert.deepEqual(signals, [[-group, 'SIGKILL']]);
    assert.equal(exiting.groups.has(group), false);
    assert.equal(closed, true);
    // A member that still runs after the refusal is no stop: close keeps the group
    listing = () => `${group} Ss`;
    closed = false;
    const running = owning();
    await assert.rejects(running.browser.close(), /kill EPERM/);
    assert.equal(running.groups.has(group), true);
    assert.equal(closed, false);
  },
);

test('browser cleanup failure rejects and remains retryable instead of confirming deletion', async () => {
  const child = Object.assign(new EventEmitter(), {
    pid: 1_073_741_824,
    exitCode: null as number | null,
    signalCode: null,
    kill: () => false,
  }) as unknown as ChildProcess;
  const browser = browserWithChild(child);
  await assert.rejects(
    browser.close(),
    /browser process did not stop|taskkill/i,
  );
  (child as unknown as { exitCode: number | null }).exitCode = 0;
  child.emit('exit', 0, null);
  await browser.close();
});

function liveChild(): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid: 1_073_741_824,
    exitCode: null as number | null,
    signalCode: null,
  }) as unknown as ChildProcess;
}

test('an exit the OS has confirmed is waited for when its event comes turns after the deadline (#277)', async () => {
  // No process has this PID: the OS says it is gone, as Windows does before Node is told
  const child = liveChild();
  const browser = browserWithChild(child);
  const waiting: Promise<boolean> = (browser as any).waitForExit(child, 10);
  setTimeout(() => {
    (child as unknown as { exitCode: number | null }).exitCode = 0;
    child.emit('exit', 0, null);
  }, 80);
  assert.equal(await waiting, true);
  assert.equal(child.exitCode, 0);
});

test('a process the OS has let go of whose exit is never told is not confirmed', async () => {
  const child = liveChild();
  const browser = browserWithChild(child);
  const started = Date.now();
  assert.equal(await (browser as any).waitForExit(child, 10), false);
  assert.ok(
    Date.now() - started < 5000,
    'the wait for the exit event was not bounded',
  );
});

test('a child process error without exit does not confirm browser cleanup', async () => {
  const child = liveChild();
  const browser = browserWithChild(child);
  const waiting: Promise<boolean> = (browser as any).waitForExit(child, 40);
  child.emit('error', new Error('termination refused'));
  assert.equal(await waiting, false);
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
});

test('browser close escalates a refused graceful termination instead of rejecting before force', async () => {
  const child = liveChild();
  const browser = browserWithChild(child);
  const state = browser as any;
  const attempts: boolean[] = [];
  let closed = false;
  state.cdp.close = () => {
    closed = true;
  };
  state.stopProcess = async (_child: ChildProcess, force: boolean) => {
    attempts.push(force);
    if (!force)
      throw new Error(
        'the process can only be terminated forcefully (with /F)',
      );
    (child as unknown as { exitCode: number | null }).exitCode = 1;
    child.emit('exit', 1, null);
  };
  await browser.close();
  assert.deepEqual(attempts, [false, true]);
  assert.notEqual(child.exitCode, null);
  assert.equal(closed, true);
});

/** A Windows root whose termination is accepted, ending `endsAfter` ms later, or never. */
function terminatingChild(endsAfter?: number) {
  const child = liveChild() as ChildProcess & { kills: string[] };
  child.kills = [];
  (child as any).kill = (signal: string) => {
    child.kills.push(signal);
    if (endsAfter === undefined) return false;
    setTimeout(() => {
      (child as unknown as { exitCode: number | null }).exitCode = 1;
      child.emit('exit', 1, null);
    }, endsAfter);
    return true;
  };
  return child;
}

async function asWindows<T>(run: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}

test('on Windows, close waits for a root whose termination was accepted to actually end (#108)', async () => {
  // As on a busy Windows runner: taskkill succeeds, the root's own handle is terminated,
  // and the process ends well after the exit wait close gives a browser that may refuse
  const child = terminatingChild(400);
  const browser = browserWithChild(child);
  const state = browser as any;
  const stops: boolean[] = [];
  state.stopProcess = async (_child: ChildProcess, force: boolean) => {
    stops.push(force);
  };
  await asWindows(() => browser.close());
  assert.deepEqual(stops, [false, true]);
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.equal(child.exitCode, 1);
});

for (const code of [undefined, 'EPERM', 'ESRCH'])
  test(`on Windows, an already-ending creation handle (${code ?? 'silent ESRCH'}) waits for its exit (#196)`, async () => {
    for (const taskkillCode of [0, 128]) {
      const child = terminatingChild();
      child.kill = ((signal: string) => {
        child.kills.push(signal);
        if (code)
          child.emit('error', Object.assign(new Error('ending'), { code }));
        setTimeout(() => {
          (child as any).exitCode = 1;
          child.emit('exit', 1, null);
        }, 150);
        return false;
      }) as typeof child.kill;
      const browser = browserWithChild(child);
      const state = browser as any;
      state.taskkill = async (pid: number) => {
        if (taskkillCode) throw notFound(pid);
      };
      const waits: number[] = [];
      const wait = state.waitForExit.bind(browser);
      state.waitForExit = (root: ChildProcess, timeout: number) => {
        waits.push(timeout);
        return wait(root, timeout);
      };
      const listeners = child.listenerCount('error');
      await asWindows(() => browser.close());
      assert.equal(waits.at(-1), 20_000);
      assert.equal(child.exitCode, 1);
      assert.deepEqual(child.kills, ['SIGKILL']);
      assert.equal(child.listenerCount('error'), listeners);
    }
  });

test('on Windows, an unexpected creation-handle error keeps the short exit bound', async () => {
  const child = terminatingChild();
  child.kill = (() => {
    child.emit(
      'error',
      Object.assign(new Error('unexpected'), { code: 'EIO' }),
    );
    return false;
  }) as typeof child.kill;
  const browser = browserWithChild(child);
  (browser as any).stopProcess = async () => {};
  const waits: number[] = [];
  (browser as any).waitForExit = async (
    _child: ChildProcess,
    timeout: number,
  ) => {
    waits.push(timeout);
    return false;
  };
  await assert.rejects(
    asWindows(() => browser.close()),
    /the browser process did not stop/,
  );
  assert.equal(waits.at(-1), 40);
  assert.equal(child.exitCode, null);
});

/** taskkill's error for a process that is not running: exit 128. */
function notFound(pid: number) {
  return Object.assign(
    new Error(
      `Command failed: taskkill /PID ${pid} /T /F\nERROR: The process "${pid}" not found.`,
    ),
    { code: 128 },
  );
}

test('on Windows, taskkill exit 128 for a root that already ended waits for its exit instead of failing close', async () => {
  // The root ended between the exit check and taskkill; its exit event arrives just after
  // taskkill reports it not found, and Windows no longer terminates its handle.
  const child = liveChild() as ChildProcess & { kills: string[] };
  child.kills = [];
  (child as any).kill = (signal: string) => {
    child.kills.push(signal);
    return false;
  };
  const browser = browserWithChild(child);
  const calls: boolean[] = [];
  (browser as any).taskkill = async (pid: number, force: boolean) => {
    calls.push(force);
    if (!force) throw Object.assign(new Error('graceful refused'), { code: 1 });
    setTimeout(() => {
      (child as unknown as { exitCode: number | null }).exitCode = 1;
      child.emit('exit', 1, null);
    }, 10);
    throw notFound(pid);
  };
  await asWindows(() => browser.close());
  assert.deepEqual(calls, [false, true]);
  assert.equal(child.exitCode, 1);
});

test('on Windows, taskkill exit 128 for a root seen exited resolves without stopping it again', async () => {
  const child = terminatingChild(0);
  const browser = browserWithChild(child);
  (browser as any).taskkill = async (pid: number, force: boolean) => {
    if (!force) throw Object.assign(new Error('graceful refused'), { code: 1 });
    (child as unknown as { exitCode: number | null }).exitCode = 1;
    child.emit('exit', 1, null);
    throw notFound(pid);
  };
  await asWindows(() => browser.close());
  assert.deepEqual(child.kills, []);
  assert.equal(child.exitCode, 1);
});

test('on Windows, taskkill exit 128 for a root still running stops its own handle and confirms its exit', async () => {
  // taskkill /T reported members it could not find; the root itself still runs.
  const child = terminatingChild(50);
  const browser = browserWithChild(child);
  (browser as any).taskkill = async (pid: number, force: boolean) => {
    if (!force) throw Object.assign(new Error('graceful refused'), { code: 1 });
    throw notFound(pid);
  };
  await asWindows(() => browser.close());
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.equal(child.exitCode, 1);
});

test('on Windows, a timed-out taskkill helper still stops the owned root handle and confirms its exit', async () => {
  const child = terminatingChild(50);
  const browser = browserWithChild(child);
  (browser as any).taskkill = async (pid: number, force: boolean) => {
    if (!force) throw Object.assign(new Error('graceful refused'), { code: 1 });
    throw Object.assign(
      new Error(`Command failed: taskkill /PID ${pid} /T /F`),
      { code: null, killed: true, signal: 'SIGKILL' },
    );
  };
  await asWindows(() => browser.close());
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.equal(child.exitCode, 1);
});

test('on Windows, taskkill exit 128 is not taken as a stop: a root that never exits still fails close', async () => {
  const child = terminatingChild();
  const browser = browserWithChild(child);
  (browser as any).taskkill = async (pid: number) => {
    throw notFound(pid);
  };
  const waits: number[] = [];
  (browser as any).waitForExit = async (
    _child: ChildProcess,
    timeout: number,
  ) => {
    waits.push(timeout);
    return false;
  };
  await assert.rejects(
    asWindows(() => browser.close()),
    /the browser process did not stop/,
  );
  assert.deepEqual(child.kills, ['SIGKILL']);
  assert.equal(child.exitCode, null);
  assert.equal(waits.at(-1), 20_000);
  assert.ok((browser as any).ownedRoots.has(child));
});

test('on Windows, another taskkill failure is still kept with the live root, which is not stopped another way', async () => {
  const child = terminatingChild(30);
  const browser = browserWithChild(child);
  const denied = Object.assign(new Error('Access is denied.'), { code: 1 });
  (browser as any).taskkill = async () => {
    throw denied;
  };
  await assert.rejects(
    asWindows(() => browser.close()),
    denied,
  );
  assert.deepEqual(child.kills, []);
  assert.equal(child.exitCode, null);
});

test('on Windows, observed taskkill exit 255 for access denied retains the live root regardless of output language', async () => {
  // Real taskkill /T /F against an owned Node with PROCESS_TERMINATE denied
  // returned 255 on Windows 11. It must never be classified as process-not-found.
  for (const message of ['Access is denied.', '拒绝访问。']) {
    const child = terminatingChild(30);
    const browser = browserWithChild(child);
    const denied = Object.assign(new Error(message), { code: 255 });
    (browser as any).taskkill = async () => {
      throw denied;
    };
    await assert.rejects(
      asWindows(() => browser.close()),
      denied,
    );
    assert.deepEqual(child.kills, []);
    assert.equal(child.exitCode, null);
    assert.ok((browser as any).ownedRoots.has(child));
  }
});

test('refused forced browser termination retains session history until a successful deletion retry', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const child = liveChild();
  const browser = browserWithChild(child);
  const state = browser as any;
  const forcedError = new Error('forced termination refused');
  const attempts: boolean[] = [];
  let refuseForce = true;
  let closed = false;
  state.cdp.close = () => {
    closed = true;
  };
  state.stopProcess = async (_child: ChildProcess, force: boolean) => {
    attempts.push(force);
    if (!force) throw new Error('graceful termination refused');
    if (refuseForce) throw forcedError;
    (child as unknown as { exitCode: number | null }).exitCode = 1;
    child.emit('exit', 1, null);
  };
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings: defaultSettings(),
      model: new ScriptedModel([
        {
          message: { id: 'answer', role: 'assistant', content: 'saved answer' },
        },
      ]),
      headless: true,
      beforeDelete: () => browser.close(),
    }),
  );
  const sessions = new SessionRuntimeManager(() => {
    throw new Error('unexpected runtime creation');
  });
  sessions.register(runtime);
  cleanup(t, () => sessions.close());
  await runtime.harness.run('keep this history until the browser stops');
  const id = runtime.session.id;
  const messages = runtime.store.messages(id);
  await assert.rejects(sessions.delete(id, { confirmed: true }), forcedError);
  assert.deepEqual(attempts, [false, true]);
  assert.equal(closed, false);
  assert.equal(child.exitCode, null);
  assert.equal(sessions.lifecycle(id), 'deleting');
  assert(runtime.store.get(id));
  assert.deepEqual(runtime.store.messages(id), messages);
  refuseForce = false;
  await sessions.delete(id, { confirmed: true });
  assert.deepEqual(attempts, [false, true, false, true]);
  assert.equal(closed, true);
  assert.equal(sessions.lifecycle(id), 'deleted');
  const store = new CheckpointStore(home);
  cleanup(t, () => store.close());
  assert.equal(store.get(id), undefined);
});

test(
  'permission-denied group probes still verify actual owned processes and exit',
  { skip: process.platform === 'win32' },
  async (t) => {
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
      {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    cleanup(t, () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const kill = process.kill.bind(process);
    t.mock.method(
      process,
      'kill',
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -child.pid! && signal === 0)
          throw Object.assign(new Error('probe denied'), { code: 'EPERM' });
        return kill(pid, signal);
      },
    );
    const browser = browserWithChild(child);
    assert.equal(
      await (browser as any).groupRunning(child.pid),
      true,
      'EPERM must not mean exited',
    );
    await browser.close();
    assert.notEqual(child.signalCode, null);
    assert.equal(
      await (browser as any).groupRunning(child.pid),
      false,
      'ps confirms no runnable member after actual exit',
    );
  },
);

test(
  'permission-denied termination retains owned groups for retry',
  { skip: process.platform === 'win32' },
  async (t) => {
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    cleanup(t, () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const kill = process.kill.bind(process);
    t.mock.method(
      process,
      'kill',
      (pid: number, signal?: NodeJS.Signals | number) => {
        if (pid === -child.pid!)
          throw Object.assign(new Error('termination denied'), {
            code: 'EPERM',
          });
        return kill(pid, signal);
      },
    );
    const browser = new ChromeBrowser({
      executable: process.execPath,
      closeTimeout: 40,
    });
    const state = browser as any;
    state.cdp = {
      close: () => {
        throw new Error('must not confirm cleanup');
      },
    };
    state.processGroups.add(child.pid);
    await assert.rejects(browser.close(), /termination denied/);
    assert.equal(state.processGroups.has(child.pid), true);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  },
);

test(
  'a denied probe with unavailable process inspection cannot confirm exit',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = scratch(t);
    t.mock.method(process, 'kill', () => {
      throw Object.assign(new Error('probe denied'), { code: 'EPERM' });
    });
    const browser = new ChromeBrowser({
      executable: process.execPath,
      processInspector: join(root, 'ps'),
    });
    await assert.rejects((browser as any).groupRunning(1_073_741_824), {
      code: 'ENOENT',
    });
  },
);

test(
  'process inspection has its own bounded budget when the browser exit grace period is shorter than ps startup',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = scratch(t);
    const marker = join(root, 'inspection-started');
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(
      join(root, 'ps'),
      `#!/bin/sh\nif [ "$1" = --warm ]; then exec /bin/ps -A -o pgid=,stat=; fi\nprintf '%s' "$$" > ${quote(marker)}\n/bin/sleep 0.12\nexec /bin/ps "$@"\n`,
      { mode: 0o755 },
    );
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    assert.equal(spawnSync(join(root, 'ps'), ['--warm']).status, 0);
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => resolve()),
    );
    const browser = new ChromeBrowser({
      executable: process.execPath,
      closeTimeout: 40,
      processInspectionTimeout: 1000,
      processInspector: join(root, 'ps'),
    });
    const owned = browser as any;
    owned.processGroups.add(child.pid);
    owned.cdp = { close: () => {} };
    try {
      // The kernel says the child is there. This failing means something ended it (#452);
      // whether ps lists it is not what this checks, and closing no longer depends on that.
      assert.doesNotThrow(
        () => process.kill(-child.pid!, 0),
        `child exit ${child.exitCode}, signal ${child.signalCode}`,
      );
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      const started = Date.now();
      // A budget as short as closeTimeout would fail this: the delayed ps takes longer.
      await browser.close();
      assert.ok(Date.now() - started >= 100, 'the actual delayed ps ran');
      assert.ok(existsSync(marker), 'the inspection process really started');
      await exited;
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(owned.processGroups.has(child.pid), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exited;
    }
  },
);

test(
  'a live browser group the process listing leaves out is still stopped',
  { skip: process.platform === 'win32' },
  async (t) => {
    // It answers and lists nothing: the answer that once let a live group go unstopped.
    // The empty listing is injected in-process: starting a synthetic `ps`
    // executable inside the inspection deadline is what made this check
    // unreliable (#505).
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    cleanup(t, () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    const browser = new ChromeBrowser({
      executable: process.execPath,
      closeTimeout: 1000,
      processLister: async () => '',
    });
    const owned = browser as any;
    owned.processGroups.add(child.pid);
    owned.cdp = { close: () => {} };
    await browser.close();
    await until(() => child.signalCode !== null, {
      label: 'the listed-out group to stop',
    });
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(owned.processGroups.has(child.pid), false);
  },
);

test(
  'a never-ending process inspector fails within its bound and retains the real browser group for a successful close retry',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = join(scratch(t), 'inspection fixture with spaces');
    mkdirSync(root);
    const inspectorPid = join(root, 'inspector.pid');
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    // Record the actual inspector PID before blocking on its open stdin pipe.
    // Ignore TERM so a timeout that only sends TERM still fails this regression.
    writeFileSync(
      join(root, 'ps'),
      `#!/bin/sh\nif [ "$1" = --warm ]; then exec /bin/cat /dev/null; fi\ntrap '' TERM\nprintf '%s' "$$" > ${quote(inspectorPid)}\nexec /bin/cat\n`,
      { mode: 0o755 },
    );
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    assert.equal(spawnSync(join(root, 'ps'), ['--warm']).status, 0);
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => resolve()),
    );
    const options: ConstructorParameters<typeof ChromeBrowser>[0] = {
      executable: process.execPath,
      closeTimeout: 1000,
      processInspectionTimeout: 1000,
      processInspector: join(root, 'ps'),
    };
    const browser = new ChromeBrowser(options);
    const owned = browser as any;
    let closed = false;
    owned.processGroups.add(child.pid);
    owned.cdp = {
      close: () => {
        closed = true;
      },
    };
    let closing: Promise<void> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      closing = browser.close();
      const outcome = await Promise.race([
        closing.then(
          () => ({ status: 'closed' as const }),
          (error: any) => ({ status: 'failed' as const, error }),
        ),
        new Promise<{ status: 'blocked' }>((resolve) => {
          watchdog = setTimeout(() => resolve({ status: 'blocked' }), 2000);
        }),
      ]);
      assert.equal(
        outcome.status,
        'failed',
        'a stuck ps must fail instead of hanging or confirming exit',
      );
      if (outcome.status !== 'failed') return;
      assert.equal(outcome.error.killed, true);
      assert.equal(outcome.error.signal, 'SIGKILL');
      assert.equal(closed, false);
      assert.equal(owned.processGroups.has(child.pid), true);
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      assert.ok(
        existsSync(inspectorPid),
        'the real inspector fixture started and never exited by itself',
      );
      const pid = Number(readFileSync(inspectorPid, 'utf8'));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      // The one-second injection belongs only to the hanging inspector. Real
      // process inspection on the success retry uses the production default.
      delete options.processInspectionTimeout;
      delete options.processInspector;
      await browser.close();
      await exited;
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(owned.processGroups.has(child.pid), false);
      assert.equal(closed, true);
    } finally {
      clearTimeout(watchdog);
      if (existsSync(inspectorPid)) {
        try {
          process.kill(Number(readFileSync(inspectorPid, 'utf8')), 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await closing?.catch(() => {});
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exited;
    }
  },
);

test(
  'restoring the normal inspector budget permits a real slow process inspection without weakening the injected deadline',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = join(scratch(t), 'slow real inspector');
    mkdirSync(root);
    // Execute the actual platform process listing after a controlled delay. The
    // same command must fail with the injected second and pass with the default.
    writeFileSync(
      join(root, 'ps'),
      '#!/bin/sh\nif [ "$1" = --warm ]; then exec /bin/ps -A -o pgid=,stat=; fi\n/bin/sleep 1.1\nexec /bin/ps "$@"\n',
      { mode: 0o755 },
    );
    const child = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');setInterval(()=>{},1000)"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });
    assert.equal(spawnSync(join(root, 'ps'), ['--warm']).status, 0);
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => resolve()),
    );
    const options: ConstructorParameters<typeof ChromeBrowser>[0] = {
      executable: process.execPath,
      closeTimeout: 1000,
      processInspectionTimeout: 1000,
      processInspector: join(root, 'ps'),
    };
    const browser = new ChromeBrowser(options);
    const owned = browser as any;
    owned.processGroups.add(child.pid);
    let closed = false;
    owned.cdp = {
      close: () => {
        closed = true;
      },
    };
    try {
      await assert.rejects(browser.close(), (error: any) => {
        assert.equal(error.killed, true);
        assert.equal(error.signal, 'SIGKILL');
        return true;
      });
      assert.equal(owned.processGroups.has(child.pid), true);
      assert.equal(child.signalCode, null);
      assert.equal(closed, false);
      delete options.processInspectionTimeout;
      await browser.close();
      await exited;
      assert.equal(child.signalCode, 'SIGKILL');
      assert.equal(owned.processGroups.has(child.pid), false);
      assert.equal(closed, true);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exited;
    }
  },
);

test(
  'browser close returns only once the exit of the browser it killed has arrived',
  { skip: process.platform === 'win32' },
  async () => {
    // A stand-in that ignores the stop, and whose exit arrives on a later turn of the event loop than the kill, as a
    // real one's does. Anything close's own wait schedules after the kill runs after that exit, however busy the
    // machine. Its process id is one that exists, as a killed browser's does until it is reaped, so only the exit
    // event tells close that it has gone; nothing here may signal it.
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: () => true,
    }) as unknown as ChildProcess;
    const browser = browserWithChild(child);
    const state = browser as any;
    const steps: boolean[] = [];
    state.stopProcess = async (target: ChildProcess, force: boolean) => {
      steps.push(force);
      if (force)
        setImmediate(() => {
          (target as any).signalCode = 'SIGKILL';
          target.emit('exit', null, 'SIGKILL');
        });
    };
    state.groupRunning = async () => false;
    state.groupAnswers = () => false;
    state.signalGroup = async () => assert.fail('nothing signals the stand-in');
    await browser.close();
    assert.deepEqual(steps, [false, true]);
    assert.equal(child.signalCode, 'SIGKILL');
  },
);
